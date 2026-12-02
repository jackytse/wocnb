/**
 * 开机自启动（2026-12-02 用户需求：支持开/关，**默认开启**）。
 *
 * 唯一真相口径：
 * - 用户偏好存 localStorage（'0'/'1'），**缺省即开启** —— 首次启动的
 *   用户不需要进设置页就会被注册到系统启动项；
 * - IPC 能力由 tauri-plugin-autostart 提供（Rust 侧只注册插件、不主动
 *   enable），实际系统状态以插件的 isEnabled() 为准；
 * - 启动时 initAppAutostart() 把「用户偏好」与「系统实际状态」对齐：
 *   偏好开但系统未注册 → enable()；偏好关但系统已注册 → disable()。
 *   这样用户在系统设置里手动移除启动项、或重装后偏好残留，都能自愈。
 *
 * 失败降级：注册启动项可能因系统权限/沙箱/安装位置（macOS 未放进
 * "应用程序"目录）被拒。此时只置 autostartFailed 标记，**不抛异常、
 * 不清登录态、不阻断启动**；设置页显示中性提示，用户仍可手动重试。
 *
 * 浏览器 dev（pnpm dev 直开网页）没有插件 IPC：所有函数安全 no-op，
 * autostartSupported 保持 false，设置页开关禁用并显示说明。
 */
import { ref } from 'vue'
import { disable, enable, isEnabled } from '@tauri-apps/plugin-autostart'

/** localStorage 键：用户选择的开机自启动开关（'1' 开 / '0' 关） */
export const AUTOSTART_ENABLED_STORAGE_KEY = 'wocnb.autostart.enabled'

/** 默认值：开（用户明确要求，2026-12-02） */
export const DEFAULT_AUTOSTART_ENABLED = true

/** 是否运行在 Tauri 桌面环境（与项目其它 composable 同口径） */
export function isAutostartTauriEnv(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/**
 * 开机自启动开关（模块级单例，设置页 USwitch 直接绑它）。
 * 初值取默认开而不是先读 localStorage：模块加载可能早于 WebView 存储
 * 就绪，落盘值由 ensureLoaded() 在首次使用时补齐（与 useAppUpdate 一致）。
 */
export const autostartEnabled = ref<boolean>(DEFAULT_AUTOSTART_ENABLED)

/** 当前环境是否支持开机自启动（仅 Tauri 桌面端为 true） */
export const autostartSupported = ref(false)

/** 正在应用开关（按钮 loading / 防连点） */
export const autostartApplying = ref(false)

/** 最近一次注册/查询失败（设置页展示中性提示，不代表应用故障） */
export const autostartFailed = ref(false)

/** 落盘值是否已读入内存（避免每次读 localStorage） */
let loaded = false

/** 启动初始化去重（多处调用也只对齐一次） */
let initPromise: Promise<void> | null = null

/** 从 localStorage 读一次偏好；脏值/缺失/禁读一律回落「开」 */
function ensureLoaded(): void {
  if (loaded) {
    return
  }
  loaded = true
  try {
    const raw = typeof localStorage !== 'undefined'
      ? localStorage.getItem(AUTOSTART_ENABLED_STORAGE_KEY)
      : null
    autostartEnabled.value = raw === null ? DEFAULT_AUTOSTART_ENABLED : raw === '1'
  }
  catch {
    // 隐私模式禁用存储：保持默认开，功能照常（仅偏好不持久化）
    autostartEnabled.value = DEFAULT_AUTOSTART_ENABLED
  }
}

/** 写偏好（存储不可用时静默失败：本次运行仍生效，下次回落默认开） */
function persist(value: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(AUTOSTART_ENABLED_STORAGE_KEY, value ? '1' : '0')
    }
  }
  catch {
    // 同上：不把存储异常冒泡到 UI
  }
}

/** 调用插件把系统启动项改到目标状态（唯一一处 enable/disable 调用点） */
async function applySystem(value: boolean): Promise<void> {
  if (value) {
    await enable()
  }
  else {
    await disable()
  }
}

/**
 * 启动时对齐「用户偏好 ↔ 系统实际状态」。
 *
 * 必须在 app.mount 之后调用：插件 IPC 需要 WebView 完成初始化，
 * 且失败只影响开机启动这一项，不阻断首屏渲染。
 * 重复调用共用同一个 Promise，避免重复写 LaunchAgent plist。
 */
export function initAppAutostart(): Promise<void> {
  if (!isAutostartTauriEnv()) {
    return Promise.resolve()
  }
  if (initPromise) {
    return initPromise
  }
  initPromise = (async () => {
    autostartSupported.value = true
    ensureLoaded()
    const preferred = autostartEnabled.value
    try {
      const actual = await isEnabled()
      if (actual !== preferred) {
        await applySystem(preferred)
      }
      autostartFailed.value = false
    }
    catch (err) {
      // 系统拒绝注册（权限 / 安装位置 / Linux 桌面环境不支持）：
      // 保留用户偏好，UI 给一次中性提示即可
      autostartFailed.value = true
      console.warn('[wocnb] 开机自启动状态同步失败：', err)
    }
  })()
  return initPromise
}

/**
 * 从系统重新读取实际状态（设置页进入时调用）。
 *
 * 用途：用户在系统设置里手动删除了启动项时，开关应显示真实的「关」，
 * 而不是沿用本地偏好造成「界面显示开、实际不开」的双份真相。
 * 同时把读到的系统状态回写偏好 —— 否则下次启动 init 会按旧的「开」
 * 偏好重新注册，用户会看到「我关了怎么又开了」。
 */
export async function refreshAutostartState(): Promise<void> {
  if (!isAutostartTauriEnv()) {
    return
  }
  ensureLoaded()
  try {
    const actual = await isEnabled()
    autostartEnabled.value = actual
    persist(actual)
    autostartFailed.value = false
  }
  catch (err) {
    autostartFailed.value = true
    console.warn('[wocnb] 读取开机自启动状态失败：', err)
  }
}

/**
 * 用户切换开关：先落系统、成功后再落偏好（失败不留脏偏好）。
 * 返回是否成功，调用方据此决定是否 toast 失败提示。
 */
export async function setAutostartEnabled(value: boolean): Promise<boolean> {
  if (!autostartSupported.value || autostartApplying.value) {
    return false
  }
  ensureLoaded()
  autostartApplying.value = true
  try {
    await applySystem(value)
    persist(value)
    autostartEnabled.value = value
    autostartFailed.value = false
    return true
  }
  catch (err) {
    autostartFailed.value = true
    console.warn('[wocnb] 设置开机自启动失败：', err)
    return false
  }
  finally {
    autostartApplying.value = false
  }
}
