/**
 * useAppUpdate 单测（公开 updater manifest 版）。
 *
 * 依赖全部 mock：检测链路的 tauri-plugin-updater.check() 按用例注入 manifest
 * 结果，认证层 / CNB Releases 数据层只保留替身用于**反向断言** —— 检查更新
 * 绝不能再走 fetchReleases（401 会强制登出），也绝不读 isLoggedIn（未登录
 * 必须能检测到更新）。系统通知 / 应用通知同样 mock，通知编排可脱离 Tauri
 * 与网络验证。
 *
 * 重点锁定：
 * - 语义化版本比较的三个真实语义坑（正式版 > 同号预发布、rc.9 < rc.25
 *   数值比较、rc.1 < rc.1.1 逐段比较）；
 * - 未登录场景：isLoggedIn() 返回 false 时，checkForUpdate 仍拉到 manifest
 *   并给出 available（本次修复的核心回归用例）；
 * - 通道：manifest 是 rc 时 release 通道判定无更新、prerelease 通道提示；
 * - 版本比较：manifest ≤ 本地 → upToDate；manifest 解析失败不误报；
 * - 浏览器 dev：无 Tauri 环境返回明确 error，不抛异常；
 * - 自动检测：移除登录守卫，但保留 Tauri / 开关 / 1h 节流三守卫；
 * - installUpdate 仍用检测出的版本号校验通道（不匹配返回 'mismatch'）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

// vi.hoisted：mock 替身必须在 vi.mock 工厂执行前就绪（工厂会被提升到导入前）
const {
  isLoggedInMock,
  fetchReleasesMock,
  checkMock,
  relaunchMock,
  sendAppSystemNotificationMock,
  pushAppNoticeMock,
  sentNotifications,
} = vi.hoisted(() => {
  const sentNotifications: Array<{ title: string, body: string, payload: { kind: string } }> = []
  return {
    isLoggedInMock: vi.fn(() => true),
    fetchReleasesMock: vi.fn(),
    checkMock: vi.fn(),
    relaunchMock: vi.fn(),
    sendAppSystemNotificationMock: vi.fn((title: string, body: string, payload: { kind: string }) => {
      sentNotifications.push({ title, body, payload })
      return Promise.resolve(true)
    }),
    pushAppNoticeMock: vi.fn(),
    sentNotifications,
  }
})

// 认证层：isLoggedIn 按用例注入登录态；新实现下**不该被调用**
vi.mock('../useCnbAuth', () => ({
  isLoggedIn: () => isLoggedInMock(),
}))

// CNB Releases 数据层：仅用于断言检测链路不再触碰它（仓库 Releases 页仍用它）
vi.mock('../useCnbReleases', () => ({
  fetchReleases: (...args: unknown[]) => fetchReleasesMock(...args),
}))

// updater 插件：check() 返回带 downloadAndInstall 的替身对象
vi.mock('@tauri-apps/plugin-updater', () => ({
  check: (...args: unknown[]) => checkMock(...args),
}))
vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch: () => relaunchMock(),
}))

// 系统通知发送（useCnbBuildWatch 内部依赖 Tauri 运行时，node 下不存在）
vi.mock('../useCnbBuildWatch', () => ({
  sendAppSystemNotification: (title: string, body: string, payload: { kind: string }) =>
    sendAppSystemNotificationMock(title, body, payload),
}))

// 应用通知记录（记录本身的行为由 useAppNotices.test.ts 单独锁定）
vi.mock('../useAppNotices', () => ({
  pushAppNotice: (...args: unknown[]) => pushAppNoticeMock(...args),
}))

import {
  APP_RELEASES_PAGE_URL,
  APP_SOURCE_REPO,
  DEFAULT_UPDATE_CHANNEL,
  checkForUpdate,
  compareVersions,
  installUpdate,
  isAutoCheckDue,
  isNewerVersion,
  isVersionAllowedInChannel,
  maybeAutoCheckOnStartup,
  normalizeUpdateChannel,
  parseVersion,
  relaunchApp,
  resetUpdateAutoCheckStateForTest,
  resetUpdateCheckStateForTest,
  resetUpdateInstallStateForTest,
  resetUpdateNotifyStateForTest,
  setAutoCheckEnabled,
  setUpdateChannel,
  useAppUpdate,
} from '../useAppUpdate'
import { i18n } from '../../i18n'

beforeEach(() => {
  vi.unstubAllGlobals()
  // 默认造 Tauri 环境：checkForUpdate 的插件 IPC 守卫需要它；
  // 浏览器 dev / 非 Tauri 用例自行 unstubAllGlobals()
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })

  checkMock.mockReset()
  relaunchMock.mockReset()
  fetchReleasesMock.mockReset()
  isLoggedInMock.mockReturnValue(true)
  sendAppSystemNotificationMock.mockClear()
  pushAppNoticeMock.mockClear()
  sentNotifications.length = 0

  // 模块级单例逐个复位，用例之间互不串扰
  resetUpdateCheckStateForTest()
  resetUpdateNotifyStateForTest()
  resetUpdateAutoCheckStateForTest()
  resetUpdateInstallStateForTest()
  // 本文件多数用例以 prerelease 为基线（rc 中心数据）；
  // 默认值改为 release 的验证归 normalizeUpdateChannel 的专用用例
  setUpdateChannel('prerelease')
})

// ---------------------------------------------------------------------------
// parseVersion / compareVersions / isNewerVersion：版本比较纯函数
// ---------------------------------------------------------------------------

describe('parseVersion', () => {
  it('解析标准语义化版本与预发布标识', () => {
    expect(parseVersion('0.1.0')).toEqual({ major: 0, minor: 1, patch: 0, prerelease: [] })
    expect(parseVersion('0.1.0-rc.25')).toEqual({ major: 0, minor: 1, patch: 0, prerelease: ['rc', '25'] })
  })

  it('容忍前导 v 与首尾空白（manifest 版本形如 v0.1.0-rc.25）', () => {
    expect(parseVersion(' v0.1.0-rc.25 ')).toEqual({ major: 0, minor: 1, patch: 0, prerelease: ['rc', '25'] })
    expect(parseVersion('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] })
  })

  it('非语义化版本 / 空串 / 两段式 → null（无法比较，不得误报）', () => {
    expect(parseVersion('')).toBeNull()
    expect(parseVersion('0.1')).toBeNull()
    expect(parseVersion('abc')).toBeNull()
    expect(parseVersion('0.1.0-')).toBeNull()
  })
})

describe('compareVersions', () => {
  it('主版本号逐级比较', () => {
    expect(compareVersions('0.2.0', '0.1.0')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0', '0.9.9')).toBeGreaterThan(0)
    expect(compareVersions('0.1.1', '0.1.0')).toBeGreaterThan(0)
    expect(compareVersions('0.1.0', '0.1.0')).toBe(0)
  })

  it('正式版大于同号一切预发布（semver §11.4）', () => {
    expect(compareVersions('0.1.0', '0.1.0-rc.25')).toBeGreaterThan(0)
    expect(compareVersions('0.1.0-rc.25', '0.1.0')).toBeLessThan(0)
    // alpha < rc（字典序）
    expect(compareVersions('0.1.0-alpha.1', '0.1.0-rc.1')).toBeLessThan(0)
  })

  it('预发布数字段按数值比较：rc.9 < rc.25（字典序陷阱）', () => {
    expect(compareVersions('0.1.0-rc.25', '0.1.0-rc.9')).toBeGreaterThan(0)
    expect(compareVersions('0.1.0-rc.9', '0.1.0-rc.25')).toBeLessThan(0)
    expect(compareVersions('0.1.0-rc.25', '0.1.0-rc.25')).toBe(0)
    expect(compareVersions('0.1.0-rc.100', '0.1.0-rc.99')).toBeGreaterThan(0)
  })

  it('标识段逐段比较：先耗尽的一方更小（rc.1 < rc.1.1）', () => {
    expect(compareVersions('0.1.0-rc.1', '0.1.0-rc.1.1')).toBeLessThan(0)
    expect(compareVersions('0.1.0-rc.1.1', '0.1.0-rc.1')).toBeGreaterThan(0)
  })

  it('任一版本无法解析 → null（不是 0！调用方必须按不可比较处理）', () => {
    expect(compareVersions('0.1.0', 'bad')).toBeNull()
    expect(compareVersions('', '0.1.0')).toBeNull()
  })
})

describe('isNewerVersion', () => {
  it('候选 > 当前 → true；相等 / 更旧 → false', () => {
    expect(isNewerVersion('0.1.0-rc.26', '0.1.0-rc.25')).toBe(true)
    expect(isNewerVersion('0.1.0', '0.1.0-rc.25')).toBe(true)
    expect(isNewerVersion('0.1.0-rc.25', '0.1.0-rc.25')).toBe(false)
    expect(isNewerVersion('0.1.0-rc.24', '0.1.0-rc.25')).toBe(false)
  })

  it('本地版本比远端新（开发机跑未发布的 rc）→ false 不提示', () => {
    expect(isNewerVersion('0.1.0-rc.25', '0.1.0-rc.26')).toBe(false)
  })

  it('任一无法解析 → false（保守不提示，绝不误报）', () => {
    expect(isNewerVersion('bad', '0.1.0-rc.25')).toBe(false)
    expect(isNewerVersion('0.1.0-rc.26', '')).toBe(false)
  })

  it('容忍候选带前导 v（manifest 可能带 v）', () => {
    expect(isNewerVersion('v0.1.0-rc.26', '0.1.0-rc.25')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// isVersionAllowedInChannel：manifest 版本的通道过滤（替代旧 pickLatestRelease）
// ---------------------------------------------------------------------------

describe('isVersionAllowedInChannel', () => {
  it('release 通道只放行正式版，rc 一律拒绝（旧实现的既定语义）', () => {
    expect(isVersionAllowedInChannel('0.1.0', 'release')).toBe(true)
    expect(isVersionAllowedInChannel('0.1.0-rc.56', 'release')).toBe(false)
    expect(isVersionAllowedInChannel('1.2.3-beta.1', 'release')).toBe(false)
  })

  it('prerelease 通道 rc 与正式版都放行', () => {
    expect(isVersionAllowedInChannel('0.1.0-rc.56', 'prerelease')).toBe(true)
    expect(isVersionAllowedInChannel('0.1.0', 'prerelease')).toBe(true)
  })

  it('解析失败（nightly / 空串）→ 两个通道都拒绝，绝不推送脏数据', () => {
    expect(isVersionAllowedInChannel('nightly', 'release')).toBe(false)
    expect(isVersionAllowedInChannel('nightly', 'prerelease')).toBe(false)
    expect(isVersionAllowedInChannel('', 'prerelease')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 检查流程：check() manifest 全 mock
// ---------------------------------------------------------------------------
type DownloadEvent =
  | { event: 'Started', data: { contentLength?: number } }
  | { event: 'Progress', data: { chunkLength: number } }
  | { event: 'Finished', data: Record<string, never> }

/**
 * 构造一个按给定事件序列回调的 updater 更新对象。
 *
 * close 默认也是一个 spy：真实 check() 返回的是 Rust 资源句柄，检测侧必须在
 * finally 里释放；这里默认带上它，既能验证释放行为，也避免 omit 时运行时
 * 出现 undefined.close。
 */
function makeUpdate(version: string, events: DownloadEvent[], closeMock = vi.fn(async () => {})) {
  return {
    version,
    close: closeMock,
    downloadAndInstall: (onEvent: (e: DownloadEvent) => void) => {
      for (const e of events) {
        onEvent(e)
      }
      return Promise.resolve()
    },
  }
}

describe('checkForUpdate · 核心回归：不依赖登录态', () => {
  it('未登录（isLoggedIn=false）仍能拉公开 manifest 并返回 available', async () => {
    // 模拟未登录：认证层报告 false；旧实现在这里会被 isLoggedIn 守卫挡住，
    // 或走到 CNB API 401 被强制登出。新实现二者都不该发生
    isLoggedInMock.mockReturnValue(false)
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.26', []))

    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })

    expect(result.available).toBe(true)
    expect(result.latestVersion).toBe('0.1.0-rc.26')
    expect(result.currentVersion).toBe('0.1.0-rc.25')
    expect(result.error).toBe('')
    expect(result.release).toBeNull()
    expect(checkMock).toHaveBeenCalledTimes(1)
    // 反向断言：检测链路没有读登录态，也没有碰 CNB Release API
    expect(isLoggedInMock).not.toHaveBeenCalled()
    expect(fetchReleasesMock).not.toHaveBeenCalled()
    const state = useAppUpdate()
    expect(state.status.value).toBe('available')
    expect(state.latestVersion.value).toBe('0.1.0-rc.26')
  })
})

describe('checkForUpdate · 结果口径', () => {
  it('发现新版本 → available + 版本号去 v 前缀（UI 显示用 latestVersion）', async () => {
    checkMock.mockResolvedValue(makeUpdate('v0.1.0-rc.26', []))
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.available).toBe(true)
    expect(result.latestVersion).toBe('0.1.0-rc.26')
    expect(useAppUpdate().status.value).toBe('available')
    expect(fetchReleasesMock).not.toHaveBeenCalled()
  })

  it('manifest 版本 ≤ 本地版本 → upToDate，latestVersion 留空', async () => {
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.25', []))
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.available).toBe(false)
    expect(result.latestVersion).toBe('')
    expect(useAppUpdate().status.value).toBe('upToDate')
    // 更旧也不误报
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.24', []))
    const older = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(older.available).toBe(false)
  })

  it('check() 返回 null（清单无平台项 / 本地已最新）→ upToDate，不视为失败', async () => {
    checkMock.mockResolvedValue(null)
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.available).toBe(false)
    expect(result.error).toBe('')
    expect(result.latestVersion).toBe('')
    expect(useAppUpdate().status.value).toBe('upToDate')
  })

  it('manifest 版本解析失败 → 不误报（upToDate），且不可安装', async () => {
    checkMock.mockResolvedValue(makeUpdate('nightly', []))
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.available).toBe(false)
    expect(result.latestVersion).toBe('')
    expect(useAppUpdate().status.value).toBe('upToDate')
    // 没有可安装版本号 → installUpdate 直接 no-update，不会把脏版本装进去
    expect(await installUpdate()).toBe('no-update')
  })

  it('manifest 拉取失败 → error 状态 + 本地化网络提示，不抛异常、不暴露英文原文', async () => {
    checkMock.mockRejectedValue(new Error('failed to fetch update manifest'))
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.available).toBe(false)
    expect(result.error).toBe(i18n.global.t('settings.about.checkNetworkFailed'))
    expect(result.error).not.toContain('failed to fetch update manifest')
    const state = useAppUpdate()
    expect(state.status.value).toBe('error')
    expect(state.lastError.value).toBe(i18n.global.t('settings.about.checkNetworkFailed'))
    expect(state.latestVersion.value).toBe('')
  })

  it('清单缺当前平台 → 本地化中性提示，不暴露 fallback platforms 英文原文', async () => {
    checkMock.mockRejectedValue(new Error(
      'None of the fallback platforms `["darwin-aarch64-app", "darwin-aarch64"]` were found in the response `platforms` object',
    ))
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.available).toBe(false)
    expect(result.error).toBe(i18n.global.t('settings.about.checkPlatformMissing'))
    expect(result.error).not.toContain('fallback platforms')
    const state = useAppUpdate()
    expect(state.status.value).toBe('error')
    expect(state.lastError.value).toBe(i18n.global.t('settings.about.checkPlatformMissing'))
  })

  it('未知错误保留原文（归一化不能掩盖真实缺陷）', async () => {
    checkMock.mockRejectedValue(new Error('signature verification failed'))
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.error).toBe('signature verification failed')
  })

  it('浏览器 dev（无 Tauri IPC）→ 明确 error，不抛异常也不触发插件调用', async () => {
    vi.unstubAllGlobals()
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.available).toBe(false)
    expect(result.error).toContain('desktop app')
    expect(checkMock).not.toHaveBeenCalled()
    const state = useAppUpdate()
    expect(state.status.value).toBe('error')
    expect(state.lastError.value).toContain('desktop app')
  })

  it('本地版本号缺失但 manifest 更新 → 保守不提示（不误报）', async () => {
    checkMock.mockResolvedValue(makeUpdate('v9.9.9', []))
    const result = await checkForUpdate({ currentVersion: '' })
    expect(result.available).toBe(false)
    expect(useAppUpdate().status.value).toBe('upToDate')
  })

  it('并发防抖：检查进行中重复调用复用同一 Promise（只拉一次 manifest）', async () => {
    checkMock.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve(makeUpdate('0.1.0-rc.99', [])), 10)
    }))
    const p1 = checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    const p2 = checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(await p1).toBe(await p2)
    expect(checkMock).toHaveBeenCalledTimes(1)
  })

  it('检查成功后 checkedAt 落盘（自动检测节流依赖它）', async () => {
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.26', []))
    const before = Date.now()
    await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(useAppUpdate().checkedAt.value).toBeGreaterThanOrEqual(before)
    expect(APP_SOURCE_REPO).toBe('jackytse/wocnb')
    expect(APP_RELEASES_PAGE_URL).toContain(APP_SOURCE_REPO)
  })
})

// ---------------------------------------------------------------------------
// Update 资源释放：check() 拿到的是 Rust resources_table 句柄，
// JS 侧没有 GC finalizer，所有分支都必须在 finally 里 close() 一次。
// ---------------------------------------------------------------------------

describe('checkForUpdate · Update 资源释放', () => {
  it('成功检出 → close() 调用一次，结论不变', async () => {
    const close = vi.fn(async () => {})
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.26', [], close))
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.available).toBe(true)
    expect(result.error).toBe('')
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('无更新（manifest ≤ 本地 / release 通道遇 rc）→ 各 close() 一次', async () => {
    const closeSame = vi.fn(async () => {})
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.25', [], closeSame))
    const same = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(same.available).toBe(false)
    expect(closeSame).toHaveBeenCalledTimes(1)

    setUpdateChannel('release')
    const closeRc = vi.fn(async () => {})
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.56', [], closeRc))
    const rc = await checkForUpdate({ currentVersion: '0.1.0-rc.55' })
    expect(rc.available).toBe(false)
    expect(closeRc).toHaveBeenCalledTimes(1)
  })

  it('检查期间切通道的早退路径 → close() 调用一次', async () => {
    const close = vi.fn(async () => {})
    checkMock.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve(makeUpdate('0.1.0-rc.99', [], close)), 10)
    }))
    const pending = checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    setUpdateChannel('release')
    await pending
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('拿到句柄后中途抛异常（通知写入失败）→ close() 一次，错误正常返回', async () => {
    const close = vi.fn(async () => {})
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.26', [], close))
    pushAppNoticeMock.mockImplementationOnce(() => {
      throw new Error('notice boom')
    })
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.available).toBe(false)
    expect(result.error).toContain('notice boom')
    expect(useAppUpdate().status.value).toBe('error')
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('close() 自身失败 → 吞掉异常，不改变 available 结论', async () => {
    const close = vi.fn(async () => {
      throw new Error('close failed')
    })
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.26', [], close))
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.available).toBe(true)
    expect(result.error).toBe('')
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('check() 返回 null（没有句柄）→ 不调用 close，也不报错', async () => {
    checkMock.mockResolvedValue(null)
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.available).toBe(false)
    expect(result.error).toBe('')
  })
})

// ---------------------------------------------------------------------------
// 通道：manifest 不感知通道，release 遇到 rc 必须判无更新
// ---------------------------------------------------------------------------

describe('checkForUpdate · 通道语义', () => {
  it('manifest 是 rc：release 通道判定无更新，prerelease 通道判定有更新', async () => {
    setUpdateChannel('release')
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.56', []))
    const formal = await checkForUpdate({ currentVersion: '0.1.0-rc.55' })
    expect(formal.channel).toBe('release')
    expect(formal.available).toBe(false)
    expect(formal.latestVersion).toBe('')
    expect(useAppUpdate().status.value).toBe('upToDate')

    setUpdateChannel('prerelease')
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.56', []))
    const preview = await checkForUpdate({ currentVersion: '0.1.0-rc.55' })
    expect(preview.channel).toBe('prerelease')
    expect(preview.available).toBe(true)
    expect(preview.latestVersion).toBe('0.1.0-rc.56')
  })

  it('manifest 是正式版：两个通道都能检出更新', async () => {
    for (const channel of ['release', 'prerelease'] as const) {
      setUpdateChannel(channel)
      checkMock.mockResolvedValue(makeUpdate('0.1.0', []))
      const result = await checkForUpdate({ currentVersion: '0.1.0-rc.55' })
      expect(result.available).toBe(true)
      expect(result.latestVersion).toBe('0.1.0')
    }
  })

  it('切通道会重置检查状态与上次结果（旧通道结论不能留在新通道界面）', async () => {
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.56', []))
    await checkForUpdate({ currentVersion: '0.1.0-rc.55' })
    const state = useAppUpdate()
    expect(state.status.value).toBe('available')
    expect(state.latestVersion.value).toBe('0.1.0-rc.56')

    setUpdateChannel('release')
    expect(state.updateChannel.value).toBe('release')
    expect(state.status.value).toBe('idle')
    expect(state.latestVersion.value).toBe('')
    expect(state.checkedAt.value).toBe(0)
  })

  it('切到相同通道是 no-op（不清结果，避免无谓的界面闪烁）', async () => {
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.56', []))
    await checkForUpdate({ currentVersion: '0.1.0-rc.55' })
    setUpdateChannel('prerelease')
    expect(useAppUpdate().status.value).toBe('available')
  })
})

// ---------------------------------------------------------------------------
// 自动检测：登录守卫已移除；Tauri / 开关 / 1h 节流三守卫保留
// ---------------------------------------------------------------------------

describe('maybeAutoCheckOnStartup · 前置条件与节流', () => {
  it('isAutoCheckDue：从未检查到期；1h 内跳过；≥1h 到期', () => {
    const NOW = 1_800_000_000_000
    expect(isAutoCheckDue(0, NOW)).toBe(true)
    expect(isAutoCheckDue(NOW - 30 * 60_000, NOW)).toBe(false)
    expect(isAutoCheckDue(NOW - 3600_000, NOW)).toBe(true)
    expect(isAutoCheckDue(NOW - 2 * 3600_000, NOW)).toBe(true)
  })

  it('非 Tauri 环境 → 直接返回 null，不发请求', async () => {
    vi.unstubAllGlobals()
    expect(await maybeAutoCheckOnStartup({ currentVersion: '0.1.0-rc.25' })).toBeNull()
    expect(checkMock).not.toHaveBeenCalled()
  })

  it('未登录（isLoggedIn=false）仍自动检测并发现更新（核心回归）', async () => {
    isLoggedInMock.mockReturnValue(false)
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.26', []))
    const result = await maybeAutoCheckOnStartup({ currentVersion: '0.1.0-rc.25' })
    expect(result?.available).toBe(true)
    expect(result?.latestVersion).toBe('0.1.0-rc.26')
    expect(checkMock).toHaveBeenCalledTimes(1)
    expect(isLoggedInMock).not.toHaveBeenCalled()
    expect(fetchReleasesMock).not.toHaveBeenCalled()
  })

  it('自动检测开关关闭 → 静默跳过，不发请求', async () => {
    setAutoCheckEnabled(false)
    expect(await maybeAutoCheckOnStartup({ currentVersion: '0.1.0-rc.25' })).toBeNull()
    expect(checkMock).not.toHaveBeenCalled()
  })

  it('重新打开开关 → 节流到期时立即静默补查一次', async () => {
    setAutoCheckEnabled(false)
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.26', []))
    // 打开动作内部 fire-and-forget 调 maybeAutoCheckOnStartup（从未检查过 → 到期）
    setAutoCheckEnabled(true)
    await vi.waitFor(() => expect(checkMock).toHaveBeenCalledTimes(1))
  })

  it('1h 节流守卫保留：上次检查后 1h 内跳过，超过 1h 再查', async () => {
    // node 环境可能没有 localStorage，显式 stub 一个最小实现验证落盘节流
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, String(value)) },
      removeItem: (key: string) => { store.delete(key) },
    })
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.26', []))
    await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    const now = Date.now()
    // 同一小时内：守卫拦住，manifest 不会被重复拉取
    expect(await maybeAutoCheckOnStartup({ currentVersion: '0.1.0-rc.25', now: now + 1000 })).toBeNull()
    expect(checkMock).toHaveBeenCalledTimes(1)
    // 超过一小时：放行
    const result = await maybeAutoCheckOnStartup({ currentVersion: '0.1.0-rc.25', now: now + 3600_000 + 1000 })
    expect(result?.available).toBe(true)
    expect(checkMock).toHaveBeenCalledTimes(2)
  })
})

describe('自动检测更新开关 · 默认值', () => {
  it('默认开（用户要求：不落盘过 → 自动检测处于打开状态）', () => {
    expect(useAppUpdate().autoCheckEnabled.value).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 发现新版本 → 系统通知 + 应用通知记录（按版本去重）
// ---------------------------------------------------------------------------

describe('发现新版本的通知编排', () => {
  it('首次发现新版本：推系统通知（kind=update）+ 落一条应用通知记录', async () => {
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.30', []))
    const result = await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(result.available).toBe(true)

    expect(sendAppSystemNotificationMock).toHaveBeenCalledTimes(1)
    const { title, body, payload } = sentNotifications[0]    // 标题带新版本号、正文带当前版本
    expect(title).toContain('0.1.0-rc.30')
    expect(body).toContain('0.1.0-rc.25')
    expect(payload.kind).toBe('update')

    expect(pushAppNoticeMock).toHaveBeenCalledTimes(1)
    const record = pushAppNoticeMock.mock.calls[0][0] as { kind: string, title: string, version: string }
    expect(record.kind).toBe('update')
    expect(record.version).toBe('0.1.0-rc.30')
    expect(record.title).toBe(title)
  })

  it('同一版本重复检查（手动/启动节流到期）→ 不重复通知（按版本去重）', async () => {
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.30', []))
    await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(sendAppSystemNotificationMock).toHaveBeenCalledTimes(1)
    expect(pushAppNoticeMock).toHaveBeenCalledTimes(1)
  })

  it('出新版本（rc.30 → rc.31）→ 再次通知', async () => {
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.30', []))
    await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.31', []))
    await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    expect(sendAppSystemNotificationMock).toHaveBeenCalledTimes(2)
    expect(pushAppNoticeMock).toHaveBeenCalledTimes(2)
  })

  it('已是最新 / manifest 无更新 / 检查失败 → 不产生任何通知与记录', async () => {
    // 已是最新
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.25', []))
    await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    // 清单无平台项
    checkMock.mockResolvedValue(null)
    await checkForUpdate({ currentVersion: '0.1.0-rc.25' })
    // 检查失败
    checkMock.mockRejectedValue(new Error('network down'))
    await checkForUpdate({ currentVersion: '0.1.0-rc.25' })

    expect(sendAppSystemNotificationMock).not.toHaveBeenCalled()
    expect(pushAppNoticeMock).not.toHaveBeenCalled()
  })

  it('通知去重按通道隔离：同一正式版在两个通道各通知一次', async () => {
    checkMock.mockResolvedValue(makeUpdate('0.1.0', []))
    setUpdateChannel('prerelease')
    await checkForUpdate({ currentVersion: '0.1.0-rc.31' })
    expect(sendAppSystemNotificationMock).toHaveBeenCalledTimes(1)

    setUpdateChannel('release')
    await checkForUpdate({ currentVersion: '0.1.0-rc.31' })
    expect(sendAppSystemNotificationMock).toHaveBeenCalledTimes(2)

    // 同通道重复检查仍然只通知一次
    await checkForUpdate({ currentVersion: '0.1.0-rc.31' })
    expect(sendAppSystemNotificationMock).toHaveBeenCalledTimes(2)
  })
})

// ---------------------------------------------------------------------------
// 更新通道归一化
// ---------------------------------------------------------------------------

describe('normalizeUpdateChannel', () => {
  it('合法值原样返回', () => {
    expect(normalizeUpdateChannel('release')).toBe('release')
    expect(normalizeUpdateChannel('prerelease')).toBe('prerelease')
  })

  it('脏值 / 空值 / undefined → 默认通道（不能让非法值落盘后静默不检查）', () => {
    expect(normalizeUpdateChannel('')).toBe(DEFAULT_UPDATE_CHANNEL)
    expect(normalizeUpdateChannel('beta')).toBe(DEFAULT_UPDATE_CHANNEL)
    expect(normalizeUpdateChannel(undefined)).toBe(DEFAULT_UPDATE_CHANNEL)
    expect(normalizeUpdateChannel(null)).toBe(DEFAULT_UPDATE_CHANNEL)
    expect(normalizeUpdateChannel(123)).toBe(DEFAULT_UPDATE_CHANNEL)
  })

  it('默认通道是 release（rc 阶段默认检测不到更新是既定语义）', () => {
    expect(DEFAULT_UPDATE_CHANNEL).toBe('release')
  })
})

// ---------------------------------------------------------------------------
// 应用内热更新（installUpdate / relaunchApp）
//
// 注意 checkMock 同时服务检测与安装两条链路：先让它返回检测用 manifest
// 版本，再按需 mockResolvedValueOnce 覆盖安装时的 check() 结果。
// ---------------------------------------------------------------------------

/** 造 Tauri 环境 + 让通道检测出 available 的最新版本 */
async function setupTauriWithAvailableUpdate() {
  checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.35', []))
  await checkForUpdate({ currentVersion: '0.1.0-rc.34' })
}

describe('installUpdate · 前置守卫', () => {
  it('非 Tauri 环境（node 无 window）→ unsupported，不触发任何导入', async () => {
    vi.unstubAllGlobals()
    expect(await installUpdate()).toBe('unsupported')
    expect(checkMock).not.toHaveBeenCalled()
  })

  it('尚未做过通道检测（无期望版本）→ no-update', async () => {
    expect(await installUpdate()).toBe('no-update')
    expect(checkMock).not.toHaveBeenCalled()
  })

  it('release 通道遇 rc → 检测结果无版本号 → 不可安装（第一道闸门）', async () => {
    setUpdateChannel('release')
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.35', []))
    await checkForUpdate({ currentVersion: '0.1.0-rc.34' })
    checkMock.mockResolvedValue(makeUpdate('0.1.0-rc.35', []))
    expect(await installUpdate()).toBe('no-update')
  })
})

describe('installUpdate · 主流程', () => {
  it('下载安装成功 → ready，进度事件回填百分比', async () => {
    await setupTauriWithAvailableUpdate()
    checkMock.mockResolvedValueOnce(makeUpdate('0.1.0-rc.35', [
      { event: 'Started', data: { contentLength: 1000 } },
      { event: 'Progress', data: { chunkLength: 400 } },
      { event: 'Progress', data: { chunkLength: 600 } },
      { event: 'Finished', data: {} },
    ]))
    const outcome = await installUpdate()
    expect(outcome).toBe('ready')
    const { installStatus, installProgress, installError } = useAppUpdate()
    expect(installStatus.value).toBe('ready')
    expect(installProgress.value).toBe(100)
    expect(installError.value).toBe('')
    expect(checkMock).toHaveBeenCalledTimes(2) // 检测一次 + 安装前一次
  })

  it('清单版本与通道检测结果不一致（release 通道 vs 清单里的 rc）→ mismatch 拒装', async () => {
    // 通道检测出 rc.35（期望版本），但安装时清单给的是 rc.36 —— 模拟
    // "release 通道用户 + 清单只维护最新 rc" 的通道冲突场景（第二道闸门）
    await setupTauriWithAvailableUpdate()
    checkMock.mockResolvedValueOnce(makeUpdate('0.1.0-rc.36', []))
    expect(await installUpdate()).toBe('mismatch')
    // 拒装不算失败：回到 idle，不落安装态
    expect(useAppUpdate().installStatus.value).toBe('idle')
  })

  it('updater check 失败（缺平台条目 / 网络）→ failed 并落错误原文', async () => {
    await setupTauriWithAvailableUpdate()
    checkMock.mockRejectedValueOnce(new Error('no entry for platform'))
    expect(await installUpdate()).toBe('failed')
    const { installStatus, installError } = useAppUpdate()
    expect(installStatus.value).toBe('failed')
    expect(installError.value).toContain('no entry for platform')
  })

  it('清单无可用更新 → no-update 且状态回 idle', async () => {
    await setupTauriWithAvailableUpdate()
    checkMock.mockResolvedValueOnce(null)
    expect(await installUpdate()).toBe('no-update')
    expect(useAppUpdate().installStatus.value).toBe('idle')
  })

  it('连点保护：下载途中再次调用返回 in-progress，不复用旧调用', async () => {
    await setupTauriWithAvailableUpdate()
    // 让 downloadAndInstall 挂起（不 resolve），模拟下载进行中；
    // installCalled 标记"已真正进入下载"，不能用 installStatus === 'downloading'
    // 当信号 —— 那个状态在 check() 之前就置位了
    let resolveInstall!: () => void
    let installCalled = false
    checkMock.mockResolvedValueOnce({
      version: '0.1.0-rc.35',
      downloadAndInstall: () => new Promise<void>((resolve) => {
        installCalled = true
        resolveInstall = resolve
      }),
    })
    const first = installUpdate()
    await vi.waitFor(() => expect(installCalled).toBe(true))
    expect(await installUpdate()).toBe('in-progress')
    resolveInstall()
    expect(await first).toBe('ready')
  })
})

describe('relaunchApp', () => {
  it('Tauri 环境调用插件 relaunch；失败不抛出', async () => {
    relaunchMock.mockResolvedValueOnce(undefined)
    await relaunchApp()
    expect(relaunchMock).toHaveBeenCalledTimes(1)

    relaunchMock.mockRejectedValueOnce(new Error('boom'))
    await expect(relaunchApp()).resolves.toBeUndefined()
  })

  it('非 Tauri 环境为 no-op', async () => {
    vi.unstubAllGlobals()
    relaunchMock.mockClear()
    await relaunchApp()
    expect(relaunchMock).not.toHaveBeenCalled()
  })
})
