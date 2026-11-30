/**
 * useCnbCliAuth 续期调度器单测（2026-12-01）。
 *
 * 覆盖三层防护：
 * 1. 并发去重 —— 多个请求同时 401 只打一次 token 端点（OAuth 刷新破坏性，
 *    refresh_token 消费轮换，重复刷新会把会话搞死）；
 * 2. 失败降级 —— 续期失败不清登录态，交给 401 拦截器统一处理；
 * 3. 定时巡检 —— 临期自动刷新、未临期零网络开销、连续失败才清登录态。
 *
 * 环境：node 无 localStorage（useStorage 退化为普通 ref），用 vi.hoisted
 * 注入 invoke 替身模拟 Tauri IPC；window.__TAURI_INTERNALS__ 伪装桌面环境。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))
vi.mock('@vueuse/core', () => ({
  useStorage: (_key: string, initial: unknown) => ref(initial),
}))
vi.mock('../i18n', () => ({
  i18n: { global: { t: (key: string) => key } },
}))

import { cnbToken, setTokenRefreshHandler } from '../useCnbAuth'
import {
  cnbAuthMethod,
  cnbTokenExpiresAt,
  cnbTokenScopes,
  refreshCliTokenSilently,
  startTokenAutoRefresh,
  stopTokenAutoRefresh,
} from '../useCnbCliAuth'

/** 构造 Rust 侧 cnb_cli_refresh_token 的成功响应 */
function refreshResult(accessToken: string, expiresAtSec: number) {
  return {
    accessToken,
    expiresAt: expiresAtSec,
    refreshed: true,
    scope: null,
  }
}

beforeEach(() => {
  ;(globalThis as unknown as { window: unknown }).window = {
    __TAURI_INTERNALS__: {},
  }
  invokeMock.mockReset()
  cnbAuthMethod.value = 'oauth'
  cnbToken.value = 'old-token'
  cnbTokenExpiresAt.value = Math.floor(Date.now() / 1000) + 8 * 3600
  cnbTokenScopes.value = ''
})

afterEach(() => {
  stopTokenAutoRefresh()
  setTokenRefreshHandler(null)
  delete (globalThis as unknown as { window?: unknown }).window
  vi.useRealTimers()
})

describe('refreshCliTokenSilently：401 静默续期', () => {
  it('并发调用只打一次 token 端点，所有等待者拿到同一份新令牌', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      expect(command).toBe('cnb_cli_refresh_token')
      await new Promise(resolve => setTimeout(resolve, 20))
      return refreshResult('refreshed-token', Math.floor(Date.now() / 1000) + 8 * 3600)
    })

    const results = await Promise.all([
      refreshCliTokenSilently(),
      refreshCliTokenSilently(),
      refreshCliTokenSilently(),
    ])

    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(results).toEqual([true, true, true])
    expect(cnbToken.value).toBe('refreshed-token')
  })

  it('失败 → 返回 false 但保留登录态（由 401 拦截器统一登出）', async () => {
    invokeMock.mockRejectedValue(new Error('network down'))

    const ok = await refreshCliTokenSilently()

    expect(ok).toBe(false)
    expect(cnbToken.value).toBe('old-token')
    expect(cnbAuthMethod.value).toBe('oauth')
  })

  it('PAT 登录 / 未登录 → 直接返回 false，不打 token 端点', async () => {
    cnbAuthMethod.value = 'pat'
    expect(await refreshCliTokenSilently()).toBe(false)
    expect(invokeMock).not.toHaveBeenCalled()

    cnbAuthMethod.value = 'oauth'
    cnbToken.value = ''
    expect(await refreshCliTokenSilently()).toBe(false)
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe('startTokenAutoRefresh：运行时定时巡检', () => {
  it('令牌临期时巡检触发刷新，成功后重排下一次', async () => {
    vi.useFakeTimers()
    // 距过期 5 分钟（< 10 分钟阈值）→ 巡检应真正刷新
    cnbTokenExpiresAt.value = Math.floor(Date.now() / 1000) + 5 * 60
    invokeMock.mockResolvedValue(
      refreshResult('auto-refreshed', Math.floor(Date.now() / 1000) + 8 * 3600),
    )

    startTokenAutoRefresh()
    // 首次巡检在 5 分钟后
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(cnbToken.value).toBe('auto-refreshed')
    expect(cnbTokenExpiresAt.value).toBeGreaterThan(Math.floor(Date.now() / 1000) + 7 * 3600)
  })

  it('未临期时巡检不打 token 端点（零网络开销）', async () => {
    vi.useFakeTimers()
    cnbTokenExpiresAt.value = Math.floor(Date.now() / 1000) + 8 * 3600
    startTokenAutoRefresh()

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('连续 3 次巡检失败才清登录态（网络抖动不误踢）', async () => {
    vi.useFakeTimers()
    cnbTokenExpiresAt.value = Math.floor(Date.now() / 1000) + 5 * 60
    invokeMock.mockRejectedValue(new Error('token endpoint down'))

    startTokenAutoRefresh()
    // 第 1 次：5 分钟后常规巡检，失败 → 退避 1 分钟
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(cnbToken.value).toBe('old-token')
    // 第 2 次：1 分钟后退避重试
    await vi.advanceTimersByTimeAsync(60 * 1000)
    expect(cnbToken.value).toBe('old-token')
    // 第 3 次：再 1 分钟，连续失败达上限 → 清登录态
    await vi.advanceTimersByTimeAsync(60 * 1000)
    expect(cnbToken.value).toBe('')
    expect(cnbAuthMethod.value).toBe('')
  })

  it('PAT 登录不排期', async () => {
    vi.useFakeTimers()
    cnbAuthMethod.value = 'pat'
    startTokenAutoRefresh()

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)

    expect(invokeMock).not.toHaveBeenCalled()
  })
})
