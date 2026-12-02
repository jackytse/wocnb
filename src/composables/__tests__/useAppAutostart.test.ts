/**
 * useAppAutostart 单测（2026-12-02 开机自启动，默认开）。
 *
 * 锁定四条口径：
 * 1. 首次启动（localStorage 无值）默认开：系统未注册时自动 enable()；
 * 2. 用户偏好与系统实际状态不一致时启动对齐（偏好关但系统已开 → disable）；
 * 3. 切换开关只在插件成功后落偏好，失败保留原状态并置 failed 标记；
 * 4. 浏览器 dev（无 Tauri IPC）全部 no-op，不抛错。
 *
 * 该模块是单例（loaded / initPromise），每个用例前 resetModules 后动态导入，
 * 避免用例之间共享状态造成假阳性。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { enableMock, disableMock, isEnabledMock } = vi.hoisted(() => ({
  enableMock: vi.fn(async () => {}),
  disableMock: vi.fn(async () => {}),
  isEnabledMock: vi.fn(async () => false),
}))

vi.mock('@tauri-apps/plugin-autostart', () => ({
  enable: () => enableMock(),
  disable: () => disableMock(),
  isEnabled: () => isEnabledMock(),
}))

/** 最小 localStorage 替身（node 测试环境无 WebView 存储） */
const store = new Map<string, string>()
const localStorageStub = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => { store.set(key, value) },
  removeItem: (key: string) => { store.delete(key) },
}

/** 每个用例前重置模块单例与插件替身，并默认处在 Tauri 桌面环境 */
beforeEach(() => {
  vi.resetModules()
  store.clear()
  enableMock.mockReset().mockImplementation(async () => {})
  disableMock.mockReset().mockImplementation(async () => {})
  isEnabledMock.mockReset().mockResolvedValue(false)
  vi.stubGlobal('localStorage', localStorageStub)
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
})

/** 动态加载被测模块（必须在 stubGlobal 之后） */
async function load() {
  return import('../useAppAutostart')
}

describe('useAppAutostart', () => {
  it('首次启动默认开启：系统未注册时自动 enable，并标记支持', async () => {
    const mod = await load()
    await mod.initAppAutostart()
    expect(mod.autostartSupported.value).toBe(true)
    expect(mod.autostartEnabled.value).toBe(true)
    expect(enableMock).toHaveBeenCalledTimes(1)
    expect(disableMock).not.toHaveBeenCalled()
    expect(mod.autostartFailed.value).toBe(false)
  })

  it('系统已注册且偏好默认开：不重复写启动项（幂等）', async () => {
    isEnabledMock.mockResolvedValue(true)
    const mod = await load()
    await mod.initAppAutostart()
    expect(enableMock).not.toHaveBeenCalled()
    expect(disableMock).not.toHaveBeenCalled()
  })

  it('用户偏好为关时启动对齐：系统已注册则 disable', async () => {
    store.set('wocnb.autostart.enabled', '0')
    isEnabledMock.mockResolvedValue(true)
    const mod = await load()
    await mod.initAppAutostart()
    expect(disableMock).toHaveBeenCalledTimes(1)
    expect(mod.autostartEnabled.value).toBe(false)
  })

  it('initAppAutostart 并发调用只执行一次（Promise 去重）', async () => {
    const mod = await load()
    await Promise.all([mod.initAppAutostart(), mod.initAppAutostart(), mod.initAppAutostart()])
    expect(isEnabledMock).toHaveBeenCalledTimes(1)
  })

  it('关闭开关：插件成功后才落偏好并更新 ref', async () => {
    const mod = await load()
    await mod.initAppAutostart()
    expect(await mod.setAutostartEnabled(false)).toBe(true)
    expect(disableMock).toHaveBeenCalledTimes(1)
    expect(store.get('wocnb.autostart.enabled')).toBe('0')
    expect(mod.autostartEnabled.value).toBe(false)
  })

  it('再次开启：enable 成功后偏好回到 1', async () => {
    store.set('wocnb.autostart.enabled', '0')
    const mod = await load()
    await mod.initAppAutostart()
    expect(await mod.setAutostartEnabled(true)).toBe(true)
    expect(enableMock).toHaveBeenCalledTimes(1)
    expect(store.get('wocnb.autostart.enabled')).toBe('1')
    expect(mod.autostartEnabled.value).toBe(true)
  })

  it('插件拒绝注册：返回失败、ref 不变、置 failed 标记，偏好不落盘', async () => {
    const mod = await load()
    await mod.initAppAutostart()
    disableMock.mockRejectedValueOnce(new Error('permission denied'))
    expect(await mod.setAutostartEnabled(false)).toBe(false)
    expect(disableMock).toHaveBeenCalledTimes(1)
    expect(mod.autostartEnabled.value).toBe(true)
    expect(store.get('wocnb.autostart.enabled')).toBeUndefined()
    expect(mod.autostartFailed.value).toBe(true)
  })

  it('启动时插件失败：不抛异常，保留偏好并置 failed 标记', async () => {
    enableMock.mockRejectedValueOnce(new Error('permission denied'))
    const mod = await load()
    await expect(mod.initAppAutostart()).resolves.toBeUndefined()
    expect(mod.autostartEnabled.value).toBe(true)
    expect(mod.autostartFailed.value).toBe(true)
  })

  it('refreshAutostartState 读取系统实际状态并回写偏好（防双份真相）', async () => {
    store.set('wocnb.autostart.enabled', '1')
    isEnabledMock.mockResolvedValue(false)
    const mod = await load()
    await mod.refreshAutostartState()
    expect(mod.autostartEnabled.value).toBe(false)
    expect(store.get('wocnb.autostart.enabled')).toBe('0')
  })

  it('浏览器 dev：不支持、不注册、切换 no-op', async () => {
    vi.stubGlobal('window', {})
    const mod = await load()
    await mod.initAppAutostart()
    expect(mod.autostartSupported.value).toBe(false)
    expect(isEnabledMock).not.toHaveBeenCalled()
    expect(await mod.setAutostartEnabled(false)).toBe(false)
    expect(enableMock).not.toHaveBeenCalled()
    expect(disableMock).not.toHaveBeenCalled()
  })
})
