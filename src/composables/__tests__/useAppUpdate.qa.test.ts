/**
 * useAppUpdate 独立 QA 验证补充用例（第 1 轮 BugFix 验收）。
 *
 * 不修改业务源码，只在工程师用例之外补三类硬断言：
 * 1. 毒丸依赖：isLoggedIn / fetchReleases 一旦被检测链路调用立即抛错 ——
 *    比 `not.toHaveBeenCalled()` 更硬的回归锁（旧实现会直接把用例打红）；
 * 2. 边界与结构：多段预发布版本、结果字段形状（三处入口 + 启动 toast 都消费它）、
 *    installUpdate 两道闸门、浏览器 dev 三语降级；
 * 3. 自动检测三守卫仍在，且没有登录守卫。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  isLoggedInMock,
  fetchReleasesMock,
  checkMock,
  sendAppSystemNotificationMock,
  pushAppNoticeMock,
} = vi.hoisted(() => ({
  isLoggedInMock: vi.fn(),
  fetchReleasesMock: vi.fn(),
  checkMock: vi.fn(),
  sendAppSystemNotificationMock: vi.fn((...args: unknown[]) => {
    void args.length
    return Promise.resolve(true)
  }),
  pushAppNoticeMock: vi.fn(),
}))

vi.mock('../useCnbAuth', () => ({ isLoggedIn: () => isLoggedInMock() }))
vi.mock('../useCnbReleases', () => ({ fetchReleases: (...args: unknown[]) => fetchReleasesMock(...args) }))
vi.mock('@tauri-apps/plugin-updater', () => ({ check: (...args: unknown[]) => checkMock(...args) }))
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn() }))
vi.mock('../useCnbBuildWatch', () => ({
  sendAppSystemNotification: (...args: unknown[]) => sendAppSystemNotificationMock(...args),
}))
vi.mock('../useAppNotices', () => ({ pushAppNotice: (...args: unknown[]) => pushAppNoticeMock(...args) }))

import en from '../../locales/en'
import zhCN from '../../locales/zh-CN'
import zhTW from '../../locales/zh-TW'
import { i18n } from '../../i18n'
import {
  checkForUpdate,
  installUpdate,
  isVersionAllowedInChannel,
  maybeAutoCheckOnStartup,
  resetUpdateAutoCheckStateForTest,
  resetUpdateCheckStateForTest,
  resetUpdateInstallStateForTest,
  resetUpdateNotifyStateForTest,
  setAutoCheckEnabled,
  setUpdateChannel,
  useAppUpdate,
} from '../useAppUpdate'

type UpdateCheckResult = Awaited<ReturnType<typeof checkForUpdate>>
const RESULT_KEYS = ['available', 'latestVersion', 'currentVersion', 'release', 'channel', 'error'].sort()

function fakeUpdate(version: string) {
  return { version, downloadAndInstall: () => Promise.resolve() }
}

beforeEach(() => {
  vi.unstubAllGlobals()
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })

  // 毒丸：检测链路若重新触碰登录态或 CNB Release API，立即抛错并把用例打红
  isLoggedInMock.mockReset()
  isLoggedInMock.mockImplementation(() => {
    throw new Error('QA-POISON: update check must not read login state')
  })
  fetchReleasesMock.mockReset()
  fetchReleasesMock.mockImplementation(() => {
    throw new Error('QA-POISON: update check must not call CNB Release API')
  })
  checkMock.mockReset()
  sendAppSystemNotificationMock.mockClear()
  pushAppNoticeMock.mockClear()

  resetUpdateCheckStateForTest()
  resetUpdateNotifyStateForTest()
  resetUpdateAutoCheckStateForTest()
  resetUpdateInstallStateForTest()
  setUpdateChannel('prerelease')
})

afterEach(() => {
  // 语言是全局单例，用例间必须还原，避免污染其它测试文件
  i18n.global.locale.value = 'en'
  vi.unstubAllGlobals()
})

describe('QA · 毒丸回归锁：检测链路完全不碰登录态与 CNB Release API', () => {
  it('手动检测在毒丸 mock 下仍成功（旧实现必然抛错）', async () => {
    checkMock.mockResolvedValue(fakeUpdate('0.1.0-rc.26'))

    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })

    expect(result.available).toBe(true)
    expect(result.latestVersion).toBe('0.1.0-rc.26')
    expect(result.error).toBe('')
    expect(checkMock).toHaveBeenCalledTimes(1)
    expect(isLoggedInMock).not.toHaveBeenCalled()
    expect(fetchReleasesMock).not.toHaveBeenCalled()
  })

  it('自动检测在毒丸 mock 下仍成功（未登录路径的核心回归）', async () => {
    checkMock.mockResolvedValue(fakeUpdate('0.1.0-rc.26'))

    const result = await maybeAutoCheckOnStartup({ currentVersion: '0.1.0-rc.25' })

    expect(result?.available).toBe(true)
    expect(result?.latestVersion).toBe('0.1.0-rc.26')
    expect(checkMock).toHaveBeenCalledTimes(1)
    expect(isLoggedInMock).not.toHaveBeenCalled()
    expect(fetchReleasesMock).not.toHaveBeenCalled()
  })
})

describe('QA · 通道边界：多段预发布 / 空串 / 带 v 正式版', () => {
  it('多段预发布标识 rc.1.2：release 拒绝、prerelease 放行', () => {
    expect(isVersionAllowedInChannel('0.1.0-rc.1.2', 'release')).toBe(false)
    expect(isVersionAllowedInChannel('0.1.0-rc.1.2', 'prerelease')).toBe(true)
  })

  it('正式版带前导 v 也按正式版处理（parseVersion 容忍 v）', () => {
    expect(isVersionAllowedInChannel('v0.1.0', 'release')).toBe(true)
    expect(isVersionAllowedInChannel('v0.1.0', 'prerelease')).toBe(true)
  })

  it('空串 / 非 semver / 残缺预发布标识 → 两通道都拒绝', () => {
    for (const bad of ['', 'nightly', '0.1.0-', '0.1']) {
      expect(isVersionAllowedInChannel(bad, 'release'), bad).toBe(false)
      expect(isVersionAllowedInChannel(bad, 'prerelease'), bad).toBe(false)
    }
  })

  it('多段预发布 manifest 在 release 通道整条链路判无更新且不可安装', async () => {
    setUpdateChannel('release')
    checkMock.mockResolvedValue(fakeUpdate('v0.1.0-rc.1.2'))

    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.55' })

    expect(result.available).toBe(false)
    expect(result.latestVersion).toBe('')
    expect(useAppUpdate().status.value).toBe('upToDate')
    expect(await installUpdate()).toBe('no-update')
  })
})

describe('QA · 结果字段形状：三处入口与启动 toast 的消费契约', () => {
  it('成功 / 无更新 / 失败三种结果都保留完整字段，release 恒 null', async () => {
    checkMock.mockResolvedValue(fakeUpdate('0.1.0-rc.26'))
    const available: UpdateCheckResult = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(Object.keys(available).sort()).toEqual(RESULT_KEYS)
    expect(available.release).toBeNull()
    expect(available.channel).toBe('prerelease')

    checkMock.mockResolvedValue(fakeUpdate('0.1.0-rc.25'))
    const upToDate: UpdateCheckResult = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(Object.keys(upToDate).sort()).toEqual(RESULT_KEYS)
    expect(upToDate.release).toBeNull()

    checkMock.mockRejectedValue(new Error('manifest unreachable'))
    const failed: UpdateCheckResult = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(Object.keys(failed).sort()).toEqual(RESULT_KEYS)
    expect(failed.release).toBeNull()
    expect(failed.error).toContain('manifest unreachable')
  })
})

describe('QA · installUpdate 两道闸门', () => {
  it('检查失败清空 latestVersion → installUpdate 直接 no-update，不发起二次 check()', async () => {
    checkMock.mockRejectedValueOnce(new Error('manifest unreachable'))
    await checkForUpdate({ currentVersion: '0.1.0-rc.25' })

    expect(useAppUpdate().latestVersion.value).toBe('')
    expect(await installUpdate()).toBe('no-update')
    expect(checkMock).toHaveBeenCalledTimes(1)
  })

  it('切通道清空 latestVersion → 旧通道的可装版本不能带进新通道', async () => {
    checkMock.mockResolvedValue(fakeUpdate('0.1.0-rc.35'))
    await checkForUpdate({ currentVersion: '0.1.0-rc.34' })
    expect(await installUpdate()).toBe('ready')

    setUpdateChannel('release')
    expect(useAppUpdate().latestVersion.value).toBe('')
    checkMock.mockClear()
    expect(await installUpdate()).toBe('no-update')
    expect(checkMock).not.toHaveBeenCalled()
  })

  it('检测后清单变化（rc.35 → rc.36）→ mismatch 拒装且不落失败态', async () => {
    checkMock.mockResolvedValue(fakeUpdate('0.1.0-rc.35'))
    await checkForUpdate({ currentVersion: '0.1.0-rc.34' })
    checkMock.mockResolvedValueOnce(fakeUpdate('0.1.0-rc.36'))

    expect(await installUpdate()).toBe('mismatch')
    expect(useAppUpdate().installStatus.value).toBe('idle')
    expect(useAppUpdate().installError.value).toBe('')
  })
})

describe('QA · 浏览器 dev 降级与三语文案', () => {
  it('三语都定义了 settings.about.checkUnsupported，且无裸 @ / | 字面量', () => {
    for (const [name, messages] of [['en', en], ['zh-CN', zhCN], ['zh-TW', zhTW]] as const) {
      const value = (messages as unknown as Record<string, Record<string, Record<string, string>>>)
        .settings.about.checkUnsupported
      expect(typeof value, name).toBe('string')
      expect(value.length, name).toBeGreaterThan(0)
      expect(value, name).not.toMatch(/[@|]/)
    }
  })

  it('无 Tauri 环境按当前语言返回明确错误，不调用插件、不抛异常', async () => {
    vi.unstubAllGlobals()
    for (const locale of ['en', 'zh-CN', 'zh-TW'] as const) {
      i18n.global.locale.value = locale as typeof i18n.global.locale.value
      checkMock.mockClear()

      const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })

      expect(result.available, locale).toBe(false)
      expect(result.error, locale).toBe(i18n.global.t('settings.about.checkUnsupported'))
      expect(result.latestVersion, locale).toBe('')
      expect(checkMock, locale).not.toHaveBeenCalled()
      expect(useAppUpdate().status.value, locale).toBe('error')
    }
  })
})

describe('QA · 自动检测三守卫仍在', () => {
  it('非 Tauri → null；开关关闭 → null；开关重开后到期可查', async () => {
    vi.unstubAllGlobals()
    expect(await maybeAutoCheckOnStartup()).toBeNull()
    expect(checkMock).not.toHaveBeenCalled()

    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
    setAutoCheckEnabled(false)
    expect(await maybeAutoCheckOnStartup()).toBeNull()
    expect(checkMock).not.toHaveBeenCalled()

    // 重开会 fire-and-forget 补查一次（从未检查 → 到期）
    checkMock.mockResolvedValue(fakeUpdate('0.1.0-rc.26'))
    setAutoCheckEnabled(true)
    await vi.waitFor(() => expect(checkMock).toHaveBeenCalledTimes(1))
    expect(isLoggedInMock).not.toHaveBeenCalled()
  })

  it('1h 节流：同小时内跳过，超过 1h 放行', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, String(value)) },
      removeItem: (key: string) => { store.delete(key) },
    })
    checkMock.mockResolvedValue(fakeUpdate('0.1.0-rc.26'))
    await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    const now = Date.now()

    expect(await maybeAutoCheckOnStartup({ currentVersion: '0.1.0-rc.25', now: now + 1000 })).toBeNull()
    expect(checkMock).toHaveBeenCalledTimes(1)

    const due = await maybeAutoCheckOnStartup({ currentVersion: '0.1.0-rc.25', now: now + 3600_000 + 1000 })
    expect(due?.available).toBe(true)
    expect(checkMock).toHaveBeenCalledTimes(2)
  })
})

// ---------------------------------------------------------------------------
// QA · 第 2 轮回归：检测侧句柄释放 / 安装侧不误伤
// 独立 spy，不依赖工程师 makeUpdate；typeof 防御不应掩盖"根本没 close"。
// ---------------------------------------------------------------------------

describe('QA · Update 句柄释放（独立 spy）', () => {
  function withClose(version: string, close = vi.fn(async () => {})) {
    return {
      close,
      update: {
        version,
        close,
        downloadAndInstall: () => Promise.resolve(),
      },
    }
  }

  it('成功检出 → close() 一次', async () => {
    const { update, close } = withClose('0.1.0-rc.26')
    checkMock.mockResolvedValue(update)

    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })

    expect(result.available).toBe(true)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('noUpdate（release 通道遇 rc）→ close() 一次', async () => {
    setUpdateChannel('release')
    const { update, close } = withClose('0.1.0-rc.56')
    checkMock.mockResolvedValue(update)

    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.55' })

    expect(result.available).toBe(false)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('切通道早退确实走早退分支（状态未被污染）且 close() 一次', async () => {
    const { update, close } = withClose('0.1.0-rc.99')
    // 延迟 resolve，确保切通道发生在 check() promise 仍在飞行时
    checkMock.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve(update), 10)
    }))
    const pending = checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    setUpdateChannel('release')
    const result = await pending

    // 早退分支证据：available=false、latestVersion 空、status 保持切通道时的 idle
    expect(result.available).toBe(false)
    expect(result.latestVersion).toBe('')
    expect(useAppUpdate().status.value).toBe('idle')
    expect(useAppUpdate().latestVersion.value).toBe('')
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('close() 自身抛错被吞，结论不变', async () => {
    const close = vi.fn(async () => {
      throw new Error('close boom')
    })
    const { update } = withClose('0.1.0-rc.26', close)
    checkMock.mockResolvedValue(update)

    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })

    expect(result.available).toBe(true)
    expect(result.error).toBe('')
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('check() 返回 null（无句柄）→ 正常 upToDate，不抛错', async () => {
    checkMock.mockResolvedValue(null)

    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })

    expect(result.available).toBe(false)
    expect(result.error).toBe('')
  })

  it('installUpdate 的第二次 check() 句柄不被 close（安装路径未误伤）', async () => {
    checkMock.mockResolvedValue(fakeUpdate('0.1.0-rc.35'))
    await checkForUpdate({ currentVersion: '0.1.0-rc.34' })

    const installClose = vi.fn(async () => {})
    checkMock.mockResolvedValueOnce({
      version: '0.1.0-rc.35',
      close: installClose,
      downloadAndInstall: () => Promise.resolve(),
    })

    expect(await installUpdate()).toBe('ready')
    expect(installClose).not.toHaveBeenCalled()
    expect(useAppUpdate().installStatus.value).toBe('ready')
  })
})
