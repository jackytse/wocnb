/**
 * 应用自更新：检测（公开 updater manifest）+ 应用内热更新（macOS / Windows）。
 *
 * 检测与安装现在共用**同一条数据线**：tauri-plugin-updater 的 check()。
 * - 「检测」：check() 走 Tauri HTTP 客户端拉公开静态清单 latest.json
 *   （端点见 tauri.conf.json plugins.updater.endpoints），**不需要 CNB 登录态**。
 *   拿到 manifest 版本后在本模块做通道过滤（release/prerelease）、语义化
 *   版本比较与通知编排；
 * - 「安装」：同样是 check()（拿到与当前平台匹配的 update 项）→
 *   downloadAndInstall → relaunch，更新包由 CI 签名、客户端内置公钥验签。
 *
 * ⚠️ 为什么不再走 CNB Release API（重大行为变更，2026-11 用户裁决）：
 * 旧实现检测走 fetchReleases（GET /{repo}/-/releases，scope repo-release:r），
 * 该端点匿名请求会返回 401（errcode=16 "user is not logged in"），全局拦截器
 * 还会强制登出并跳登录页 —— 未登录用户点「检查更新」只会得到"检测失败"，
 * 而安装链路的 manifest 明明是公开的（匿名 302 → CDN 200）。既然"安装不
 * 需要登录，检测需要登录"的依赖可以拆，检测就统一改走公开 manifest：
 * 未登录、自动检测、手动检测三条路径拿到的数据完全一致。fetchReleases
 * 本身保留（仓库 Releases 页仍在用），只是本模块不再调用它。
 *
 * 为什么 Windows 历史上不参与热更新（2026-11-19 已解锁）：
 * 更新器必须依赖 NSIS/MSI 安装器产物替换，而 Windows 构建节点曾因
 * **32 位 makensis 在容器里起不来**（Windows Server 容器禁用 WoW64，
 * 0xC0000135）只能出裸 exe → 无签名产物 → 进不了 updater 清单。
 * 现已改用 MSYS2 的 64 位 makensis 装配（与 tauri 同版本 3.13、静态链接，
 * 且编译目标必须是 amd64-unicode —— 该编译器只带 amd64 的 stub/插件），
 * Windows 出 NSIS 安装包 + .sig 并写入清单 windows-x86_64 条目（见 .cnb.yml
 * build-x64 与 scripts/ci/publish-manifest-windows.ps1）。
 * ⚠️ 清单平台键必须是 OS-ARCH 形式（windows-x86_64），写成 windows-x64 时
 * updater 匹配不到平台，表现为「永远没有更新」且不报错。
 * ⚠️ 旧版本客户端 / CI 降级链路仍可能遇到清单缺 windows 条目的情况，
 * installUpdate 捕获后降级为「前往 Releases 手动下载」的兜底逻辑**保留**。
 *
 * 检测通道（release / prerelease）：manifest **不感知通道**，永远只有一条
 * "最新版本"。因此通道判定改由本模块负责：manifest 版本号带预发布标识
 * （如 0.1.0-rc.56）时，release 通道视为"该通道无更新"，prerelease 通道
 * 正常提示。这与改造前"release 通道过滤掉所有 prerelease Release"的行为
 * 完全一致 —— 默认 release 下新装用户检测不到 rc 更新是既定语义。
 *
 * 两个使用入口：
 * - maybeAutoCheckOnStartup()：启动延迟静默检查 + 每小时循环 tick
 *   （Tauri 环境 + 1h 节流 + 自动检测开关三守卫，由 layouts/default.vue
 *   触发与启动循环）。**没有登录守卫** —— manifest 是公开资源，未登录也
 *   应能自动检测，这是本次修复的核心口径；
 * - checkForUpdate()：设置 · 关于页「立即检查」按钮、侧边栏用户菜单
 *   「检查更新」、托盘面板与托盘跳转 about 页的自动检查，全量状态落单例
 *   state。
 *
 * 通道持久化在 localStorage，参与上述过滤，并按通道分别维护「已通知版本」
 * 去重记录。浏览器 dev 环境没有插件 IPC：checkForUpdate 返回明确的 error
 * （提示在桌面客户端使用），不静默失败、不抛异常；installUpdate 返回
 * 'unsupported'，口径一致。
 *
 * 应用内热更新（macOS）：检测到新版本后可在「设置 · 关于」一键安装 ——
 * 走 tauri-plugin-updater：check() 拉 updater-manifest 清单 → downloadAndInstall
 * （下载进度经回调回填 installProgress）→ 完成后由用户点「重启」调
 * plugin-process 的 relaunch。清单端点与签名公钥在 tauri.conf.json 的
 * plugins.updater，更新包签名由 CI 打包时生成（TAURI_SIGNING_PRIVATE_KEY）。
 *
 * 通道与热更新的交汇点（容易漏的坑）：updater 清单只维护「最新版本」一条
 * 记录，**不感知通道**。若用户选了 release 通道而清单指向 rc，检测阶段就会
 * 判为"该通道无更新"并把 latestVersion 留空（installUpdate 因此返回
 * 'no-update'）；即便漏过这一层，installUpdate() 还会校验 update.version
 * 必须等于当前通道检测出的 latestVersion，不等则拒绝安装（'mismatch'）
 * 并引导手动下载。两道闸门缺一不可。
 *
 * Windows 端降级（兜底保留）：自 2026-11-19 起清单含 windows-x86_64 条目
 * （NSIS setup.exe + .sig），Windows 与 macOS 一样走应用内更新；仅当
 * 清单缺条目（旧版清单 / CI 降级链路出裸 exe）时 check() 失败或找不到
 * 平台项，installUpdate 捕获后走 failed 分支，UI 引导手动下载。
 *
 * 通知双通道（本应用的通知约定：推送本地系统通知的同时在通知面板落记录）：
 * 发现新版本时经 sendAppSystemNotification 推一条系统通知（点击直达
 * 「设置 · 关于」），并向 useAppNotices 的应用通知列表 push 一条记录；
 * 同一版本只通知一次（localStorage 记 lastNotifiedVersion，避免每小时
 * 节流到期后每次循环都重复打扰）。
 *
 * 文案 i18n：系统通知/面板记录的标题正文在本模块组装（复用全局 i18n 单例，
 * 与 useCnbBuildWatch 同范式）；toast 仍由调用方负责。
 */
import { computed, ref } from 'vue'
import { i18n } from '../i18n'
import { pushAppNotice } from './useAppNotices'
import type { ReleaseItem } from './useCnbReleases'
import { sendAppSystemNotification } from './useCnbBuildWatch'

// ---------------------------------------------------------------------------
// 常量：更新源仓库与节流参数
// ---------------------------------------------------------------------------

/**
 * 本应用自身的发版仓库（CNB）。改仓库地址时只需改这里 ——
 * 检测、「前往下载」与侧边栏「代码仓库」外链都指向它。
 */
export const APP_SOURCE_REPO = 'jackytse/wocnb'

/** CNB Web 端 Releases 页（按钮外跳目标，系统浏览器打开）。
 *  用列表页而非 tag 深链：tag 深链 URL 形态未在项目中验证过，列表页
 *  形态已有 ReleaseAssetList.vue 在用，稳妥。 */
export const APP_RELEASES_PAGE_URL = `https://cnb.cool/${APP_SOURCE_REPO}/-/releases`

/** 自动检查节流间隔：1 小时（2026-11-20 用户要求改为每小时自动检测一次） */
export const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000

/** localStorage 键：上次成功检查的毫秒时间戳 */
const LAST_CHECK_STORAGE_KEY = 'wocnb.update.lastCheckAt'

/**
 * localStorage 键：自动检测更新开关。
 *
 * 用户可在「设置 · 关于」开/关自动检测（默认**开**，用户要求）；关闭后
 * 启动静默检查与每小时循环都会跳过（手动「立即检查」不受影响）。
 */
export const AUTO_CHECK_ENABLED_STORAGE_KEY = 'wocnb.update.autoCheckEnabled'

/** 自动检测更新默认状态：开（用户要求，2026-11-20） */
export const DEFAULT_AUTO_CHECK_ENABLED = true

/**
 * 自动检测更新开关（模块级单例，关于页开关直接绑它）。
 *
 * 初值取默认开而不是先读 localStorage：模块加载时机可能早于 WebView 存储
 * 就绪，落盘值由 ensureAutoCheckLoaded() 在首次 useAppUpdate()/检查时补齐，
 * 与 updateChannel 的加载范式完全一致。
 */
const autoCheckEnabled = ref(DEFAULT_AUTO_CHECK_ENABLED)
/** 落盘开关是否已读入内存（避免每次读 localStorage） */
let autoCheckLoaded = false

/** 首次访问时从 localStorage 读一次用户选择（脏值一律回落默认"开"） */
function ensureAutoCheckLoaded(): void {
  if (autoCheckLoaded) {
    return
  }
  autoCheckLoaded = true
  try {
    const raw = typeof localStorage !== 'undefined'
      ? localStorage.getItem(AUTO_CHECK_ENABLED_STORAGE_KEY)
      : null
    if (raw !== null) {
      // 落盘值只可能是 '1'/'0'，其余脏值（旧版本残留/手改）按默认开处理
      autoCheckEnabled.value = raw === '1'
    }
  }
  catch {
    // 容器无 localStorage / 隐私模式禁读：保持默认开，功能照常
  }
}

/**
 * 切换自动检测更新开关（设置 · 关于页调用）。
 *
 * - 落盘 '1'/'0'（不落 JSON 布尔，读侧按字符串严格比对，脏值自然回落默认）；
 * - 打开时若节流已到期会立即补查一次（maybeAutoCheckOnStartup 内部判定
 *   Tauri/开关/节流，不满足就静默跳过）——用户刚打开开关就想要结果；
 * - 关闭不终止每小时循环的定时器（循环 tick 会因开关关闭而 no-op，
 *   停启定时器的生命周期交给调用方，避免开关抖动反复创建/销毁 timer）。
 */
export function setAutoCheckEnabled(value: boolean): void {
  autoCheckEnabled.value = value
  autoCheckLoaded = true
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(AUTO_CHECK_ENABLED_STORAGE_KEY, value ? '1' : '0')
    }
  }
  catch {
    // 写失败只影响下次启动能否记住选择，本次会话内已生效
  }
  if (value) {
    // 打开开关：若距上次检查已超过 1h，立刻静默补查（非 Tauri 内部跳过）
    void maybeAutoCheckOnStartup()
  }
}

// ---------------------------------------------------------------------------
// 更新通道（release / prerelease）
// ---------------------------------------------------------------------------

/**
 * 更新通道：
 * - `prerelease`（预发布通道）：非草稿的**全部** Release 参与挑选，含 rc 与
 *   正式版。正式版版本号天然大于同号 rc（semver §11.4），所以这个通道不会
 *   "被旧 rc 卡住"，是功能最全的口径；
 * - `release`（正式版通道）：只看 `prerelease === false` 的 Release，绝不提示
 *   rc —— 给"只想稳"的用户。
 */
export type UpdateChannel = 'prerelease' | 'release'

/** 允许的通道枚举顺序（顺序 = 设置页下拉顺序，预发布在前且为默认） */
export const UPDATE_CHANNEL_OPTIONS: readonly UpdateChannel[] = ['release', 'prerelease']

/**
 * 默认通道 = release（正式版，用户要求）。
 *
 * 注意 rc 阶段的边界事实：当前全部 Release 都是 `prerelease=true`，默认
 * release 时**新装用户默认检测不到任何更新**（除非仓库已发正式版）——这是
 * 该默认值的既定语义（"更稳定"），不是缺陷；想要 rc 一早收到通知的用户
 * 需在「设置 · 关于」手动切到预发布通道。
 */
export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = 'release'

/** localStorage 键：用户选择的更新通道 */
export const UPDATE_CHANNEL_STORAGE_KEY = 'wocnb.update.channel'

/**
 * 归一化任意输入为合法通道（脏值 / 空值 / 旧版本残留一律回落默认通道）。
 * 与通知监控范围的 normalizeScope 同范式：**读取时**也要归一，保证界面
 * 显示的就是检查实际在用的口径。
 */
export function normalizeUpdateChannel(value: unknown): UpdateChannel {
  return UPDATE_CHANNEL_OPTIONS.includes(value as UpdateChannel)
    ? (value as UpdateChannel)
    : DEFAULT_UPDATE_CHANNEL
}

/**
 * localStorage 键：最近一次「已通知过新版本」的版本号。
 *
 * 为什么单独存：检查节流（24h）只控制"多久查一次"，不控制"查到同一个
 * 新版本后要不要再打扰"。没有这个去重的话，版本升级前用户每次启动
 * （24h 节流到期）都会收到一遍「发现新版本 0.1.0-rc.30」的系统通知。
 * 记住已通知版本后，同一版本绝不重复通知；出新版本（如 rc.31）才再次通知。
 */
const LAST_NOTIFIED_VERSION_KEY = 'wocnb.update.lastNotifiedVersion'

// ---------------------------------------------------------------------------
// 语义化版本比较（纯函数，单测锁定）
// ---------------------------------------------------------------------------

/** 解析后的版本号（x.y.z[-预发布标识]；预发布标识按 '.' 拆段） */
export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  /** 预发布标识段数组；空数组 = 正式版（如 0.1.0 的 prerelease 为 []） */
  prerelease: string[]
}

/**
 * 解析语义化版本号（宽松：容忍前导 v / 首尾空白）。
 *
 * 覆盖本项目全部实际形态：`0.1.0-rc.25`（Tauri version）、`v0.1.0-rc.25`
 * （git tag）、`0.1.0`（未来正式版）。解析失败返回 null（版本号口径未知时
 * 调用方必须按「无法比较 → 不提示更新」处理，绝不能误报）。
 */
export function parseVersion(input: string): ParsedVersion | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(input.trim())
  if (!m) {
    return null
  }
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  }
}

/**
 * 比较单个预发布标识段（semver 规范 §11.4）：
 * - 纯数字对纯数字 → 按数值比较（rc.9 < rc.25 是数值比较，不是字典序！）；
 * - 数字标识 < 字母数字标识（1 < alpha）；
 * - 两个字母数字标识 → 按字典序。
 */
function comparePrereleaseId(a: string, b: string): number {
  const isNumA = /^\d+$/.test(a)
  const isNumB = /^\d+$/.test(b)
  if (isNumA && isNumB) {
    return Number(a) - Number(b)
  }
  if (isNumA) {
    return -1
  }
  if (isNumB) {
    return 1
  }
  if (a < b) {
    return -1
  }
  if (a > b) {
    return 1
  }
  return 0
}

/**
 * 语义化版本比较（semver 规范）。
 *
 * 返回值：a > b → 正数，a < b → 负数，相等 → 0；
 * 任一版本解析失败 → null（调用方按「无法比较」处理，不得当作 0）。
 *
 * 预发布比较要点（全是踩过的真实语义坑）：
 * - `1.0.0-rc.1 < 1.0.0`：正式版大于一切同号预发布；
 * - `rc.9 < rc.25`：数字段按数值比，字典序会把 rc.25 排到 rc.9 前面（错）；
 * - `rc.1 < rc.1.1`：标识段逐段比，先耗尽的一方更小。
 */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  // 任一无法解析 → 无法比较（不是相等！）
  if (!pa || !pb) {
    return null
  }
  if (pa.major !== pb.major) {
    return pa.major - pb.major
  }
  if (pa.minor !== pb.minor) {
    return pa.minor - pb.minor
  }
  if (pa.patch !== pb.patch) {
    return pa.patch - pb.patch
  }
  // 主版本一致 → 比预发布：正式版（无标识段）大于一切预发布
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) {
    return 0
  }
  if (pa.prerelease.length === 0) {
    return 1
  }
  if (pb.prerelease.length === 0) {
    return -1
  }
  // 都有预发布 → 逐段比较；先耗尽的一方更小（rc.1 < rc.1.1）
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i++) {
    const idA = pa.prerelease[i]
    const idB = pb.prerelease[i]
    if (idA === undefined) {
      return -1
    }
    if (idB === undefined) {
      return 1
    }
    const cmp = comparePrereleaseId(idA, idB)
    if (cmp !== 0) {
      return cmp
    }
  }
  return 0
}

/**
 * candidate 是否比 current 更新（tag 候选 > 本地当前版本才算有更新）。
 * 任一版本无法解析 → false（保守不提示，绝不因脏数据误报更新）。
 */
export function isNewerVersion(candidate: string, current: string): boolean {
  const cmp = compareVersions(candidate, current)
  return cmp !== null && cmp > 0
}

/**
 * 清单版本是否允许进入指定更新通道（通道过滤的唯一入口）。
 *
 * manifest 只有一条"最新版本"，没有 Release 的 isPrerelease 字段，因此改用
 * **版本号里的预发布标识**判断：parseVersion('0.1.0-rc.56').prerelease =
 * ['rc', '56']，非空即预发布。语义与改造前的 pickLatestRelease 完全一致：
 * - release 通道：prerelease 非空 → 拒绝（"只要稳定版"的用户绝不接收 rc）；
 * - prerelease 通道：rc 与正式版都放行，版本号比较交给 isNewerVersion。
 *
 * 注意解析失败（非 semver）返回 false —— 口径未知的清单绝不进入任何通道，
 * 宁可不提示，也不能把脏数据当更新推送给用户。
 *
 * @param version  manifest 版本号（已去掉前导 v）
 * @param channel  当前更新通道
 */
export function isVersionAllowedInChannel(version: string, channel: UpdateChannel): boolean {
  const parsed = parseVersion(version)
  if (!parsed) {
    return false
  }
  return channel === 'release' ? parsed.prerelease.length === 0 : true
}

// ---------------------------------------------------------------------------
// 检查状态（模块级单例：关于页与启动 toast 共享同一份 state）
// ---------------------------------------------------------------------------

/** 检查状态机：idle 初始 → checking 中 → upToDate / available / error 终态 */
export type UpdateCheckStatus = 'idle' | 'checking' | 'upToDate' | 'available' | 'error'

/** 一次检查的完整结果（调用方据此弹 toast / 渲染行内状态） */
export interface UpdateCheckResult {
  /** 是否发现新版本（仅 manifest 版本合法、通道放行且比本地新时为 true） */
  available: boolean
  /** manifest 版本号（去掉前导 v；无可用更新 / 通道未放行时为空串） */
  latestVersion: string
  /** 本地当前版本（resolveCurrentVersion 失败时为空串） */
  currentVersion: string
  /**
   * 最新 Release 归一化条目。
   *
   * 检测改走公开 manifest 后**不再拉取 Release 数据**，该字段恒为 null，
   * 仅为兼容既有调用方而保留接口形状（不要在 UI 里依赖它取版本号 —— 用
   * latestVersion；仓库 Releases 数据请走 useCnbReleases 的 fetchReleases）。
   */
  release: ReleaseItem | null
  /** 本次检查使用的更新通道（调用方据此提示"通过哪个通道查的"） */
  channel: UpdateChannel
  /** 检查失败时的用户可读错误信息（成功为空串） */
  error: string
}

// 模块级单例 state（与 useCnbAuth 的 cnbToken、通知面板单例同范式：
// 多个组件/布局引用 useAppUpdate() 看到的是同一份数据）
const currentVersion = ref('')
/**
 * 当前通道检测出的可安装版本号（去前导 v）。
 *
 * 这是 manifest 版本号的唯一载体：UI 的"发现新版本 vX"读它，installUpdate
 * 的通道校验也读它。无更新 / release 通道遇到 rc / 检查失败时一律为空串，
 * 保证"界面没说有更新"与"不能安装"两件事永远同步。
 */
const latestVersion = ref('')
const status = ref<UpdateCheckStatus>('idle')
const lastError = ref('')
/** 上次完成检查的时间戳（0 = 从未检查；只统计**成功**检查） */
const checkedAt = ref(0)

/**
 * 当前更新通道（模块级单例，关于页下拉直接绑它）。
 *
 * 初值取默认通道而不是先读 localStorage：模块加载时机可能早于 WebView 的
 * 存储就绪（也早于 vitest 里 localStorage 的存在），真正的落盘值由
 * ensureChannelLoaded() 在首次 useAppUpdate()/检查时同步补齐。
 */
const updateChannel = ref<UpdateChannel>(DEFAULT_UPDATE_CHANNEL)
/** 落盘通道是否已读入内存（避免每次读 localStorage） */
let channelLoaded = false

/** 首次访问时从 localStorage 读一次用户选择（脏值经归一回落默认） */
function ensureChannelLoaded(): void {
  if (channelLoaded) {
    return
  }
  channelLoaded = true
  try {
    const raw = typeof localStorage !== 'undefined'
      ? localStorage.getItem(UPDATE_CHANNEL_STORAGE_KEY)
      : null
    if (typeof raw === 'string' && raw) {
      updateChannel.value = normalizeUpdateChannel(raw)
    }
  }
  catch {
    // 容器无 localStorage / 隐私模式禁读：保持默认通道，功能照常
  }
}

/**
 * 切换更新通道（设置 · 关于页下拉调用）。
 *
 * 副作用（刻意为之，三处都必要）：
 * 1. **重置检查状态**为 idle 并清空上次结果 —— 旧结果属于旧通道，继续展示
 *    "发现新版本 rc.32" 会让刚切到正式版通道的用户误以为还会收到 rc；
 * 2. **清空节流时间戳**（内存 + localStorage）—— 通道变了就该立刻重查一次，
 *    否则用户切完通道要再等 24h 才被自动检查覆盖；
 * 3. **不动通知去重**：去重记录按通道分键存储（见 readLastNotifiedVersion），
 *    切走再切回来仍是同一通道，不该重复打扰同一版本。
 */
export function setUpdateChannel(channel: UpdateChannel): void {
  const next = normalizeUpdateChannel(channel)
  if (next === updateChannel.value) {
    return
  }
  updateChannel.value = next
  channelLoaded = true
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(UPDATE_CHANNEL_STORAGE_KEY, next)
    }
  }
  catch {
    // 写失败只影响下次启动能否记住选择，不影响本次会话内生效
  }
  status.value = 'idle'
  latestVersion.value = ''
  lastError.value = ''
  checkedAt.value = 0
  writeLastCheckAt(0)
  // 安装状态同属旧通道：一并复位（否则切通道后残留的 ready 态会让用户
  // 把新通道的检查结果和新版本安装动作错误地拼在一起）
  installStatus.value = 'idle'
  installProgress.value = 0
  installError.value = ''
}

/** 进行中的检查（防抖：连点「检查更新」按钮只发一次请求） */
let inFlight: Promise<UpdateCheckResult> | null = null
/**
 * 进行中检查所用的通道。
 *
 * 为什么必须记下来：防抖只能复用**同一通道**的请求。用户在请求飞行途中
 * 切了通道，再点「立即检查」必须真的按新通道查一次 —— 若仍复用旧 Promise，
 * 界面会显示旧通道的结论（例如"已是最新"，但新通道其实没查过）。
 */
let inFlightChannel: UpdateChannel | null = null

/**
 * 读取本地当前版本号（Tauri 环境 getVersion；浏览器 dev 返回空串）。
 * 失败返回空串而非抛错 —— 版本号拿不到只影响"能否比较"，不该阻断检查。
 */
async function resolveCurrentVersion(): Promise<string> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    return ''
  }
  try {
    const { getVersion } = await import('@tauri-apps/api/app')
    return await getVersion()
  }
  catch {
    return ''
  }
}

/**
 * 自动检查是否到期（纯函数，单测锁定节流口径）。
 * lastCheckAt=0（从未检查）→ 到期；距上次 < 1h → 未到期。
 */
export function isAutoCheckDue(lastCheckAt: number, now: number): boolean {
  if (!lastCheckAt) {
    return true
  }
  return now - lastCheckAt >= UPDATE_CHECK_INTERVAL_MS
}

/** localStorage 安全读写：容器无 localStorage / 隐私模式禁写都不抛错 */
function readLastCheckAt(): number {
  try {
    const raw = typeof localStorage !== 'undefined'
      ? localStorage.getItem(LAST_CHECK_STORAGE_KEY)
      : null
    const n = raw ? Number(raw) : 0
    return Number.isFinite(n) && n > 0 ? n : 0
  }
  catch {
    return 0
  }
}

function writeLastCheckAt(ts: number): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LAST_CHECK_STORAGE_KEY, String(ts))
    }
  }
  catch {
    // 写失败只影响下次节流判定（多查一次），不影响功能正确性
  }
}

/**
 * 「已通知过的最新版本」内存缓存（null = 尚未从持久层读过）。
 *
 * 为什么双层（localStorage + memo）：
 * - Tauri WebView 里 localStorage 可用，跨启动持久化去重状态；
 * - vitest node 环境没有 localStorage（读写都会走 catch 分支），若每次
 *   都直接读 localStorage，去重在测试里永远不生效、无法验证；
 *   memo 让"写过就能读到"在两个环境里行为一致。
 *
 * 为什么按通道分键：预发布通道会先通知 rc.32，用户随后切到正式版通道
 * 又会发现 0.1.0（版本号不同，本不会互相覆盖）。但两个通道可能挑到
 * **同一个 tag**（例如正式版 0.1.0 在两个通道都可见），若共用一个键，
 * 后一个通道就会因为"已通知过这个版本"而静默 —— 用户会觉得切通道没用。
 * 分键后每个通道各自维护自己的去重记录，语义清晰且可预期。
 */
const lastNotifiedByChannel = new Map<UpdateChannel, string>()

/** 去重记录的存储键（按通道隔离） */
function notifiedStorageKey(channel: UpdateChannel): string {
  return `${LAST_NOTIFIED_VERSION_KEY}.${channel}`
}

/** 读取指定通道「已通知过的最新版本」（无记录/脏数据 → 空串；memo 优先） */
function readLastNotifiedVersion(channel: UpdateChannel): string {
  const memo = lastNotifiedByChannel.get(channel)
  if (memo !== undefined) {
    return memo
  }
  let value = ''
  try {
    const raw = typeof localStorage !== 'undefined'
      ? localStorage.getItem(notifiedStorageKey(channel))
      : null
    value = typeof raw === 'string' ? raw : ''
  }
  catch {
    value = ''
  }
  lastNotifiedByChannel.set(channel, value)
  return value
}

/** 记录指定通道「已通知过的最新版本」（写 memo + 尽力持久化，写失败可接受） */
function writeLastNotifiedVersion(channel: UpdateChannel, version: string): void {
  lastNotifiedByChannel.set(channel, version)
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(notifiedStorageKey(channel), version)
    }
  }
  catch {
    // 容器无 localStorage / 隐私模式禁写：静默降级（本次会话内 memo 仍生效）
  }
}

/**
 * 供单测复位检查结果状态（生产代码不应调用）。
 *
 * currentVersion / latestVersion / status / checkedAt 都是模块级单例，用例之间
 * 若不清空，"未检测过"类用例会被上一用例的 available 态污染。inFlight 不在
 * 复位范围内（用例开始前不应有飞行中的请求，强行清空反而破坏防抖语义）。
 */
export function resetUpdateCheckStateForTest(): void {
  currentVersion.value = ''
  latestVersion.value = ''
  status.value = 'idle'
  lastError.value = ''
  checkedAt.value = 0
}

/** 供单测复位自动检测开关状态（生产代码不应调用）：开关回默认开、落盘标记复位 */
export function resetUpdateAutoCheckStateForTest(): void {
  autoCheckEnabled.value = DEFAULT_AUTO_CHECK_ENABLED
  autoCheckLoaded = false
}

/**
 * 供单测清除「已通知版本」记录（生产代码不应调用）。
 * 用例之间需要显式复位去重状态，否则同一进程内第二次发现同版本
 * 会被去重逻辑吞掉，无法验证通知行为。
 */
export function resetUpdateNotifyStateForTest(): void {
  lastNotifiedByChannel.clear()
  try {
    if (typeof localStorage !== 'undefined') {
      for (const channel of UPDATE_CHANNEL_OPTIONS) {
        localStorage.removeItem(notifiedStorageKey(channel))
      }
    }
  }
  catch {
    // 忽略：测试环境异常不该让用例挂掉
  }
}

/**
 * 把 updater 插件的底层错误映射成用户可读的本地化文案。
 *
 * 背景（2026-12-02 用户反馈）：发版过渡期 updater-manifest 只有 windows 条目时，
 * macOS 客户端检测更新弹出 "None of the fallback platforms `["darwin-aarch64-app",
 * "darwin-aarch64"]` were found in the response `platforms` object" —— 纯底层英文，
 * 用户会误以为应用坏了。实际含义只是「清单暂时缺当前平台包」，中性提示即可。
 *
 * 分类口径（保守匹配，宁可漏映射也不吞掉未知错误）：
 * - 缺平台：fallback platforms / platforms object / TargetNotFound；
 * - 网络：failed to fetch update manifest / network / dns / request；
 * - 其它：保留原文供排查（例如清单签名校验失败必须让开发者看得见）。
 */
function normalizeUpdateError(rawMessage: string): string {
  const lower = rawMessage.toLowerCase()
  if (
    lower.includes('fallback platforms')
    || lower.includes('platforms object')
    || lower.includes('targetnotfound')
  ) {
    return i18n.global.t('settings.about.checkPlatformMissing')
  }
  if (
    lower.includes('failed to fetch update manifest')
    || lower.includes('network')
    || lower.includes('dns')
    || lower.includes('error sending request')
  ) {
    return i18n.global.t('settings.about.checkNetworkFailed')
  }
  return rawMessage
}

/**
 * 发现新版本时的通知编排（系统通知 + 应用通知记录，按版本去重）。
 *
 * # 为什么放在数据层而不是调用方
 *
 * 「发现新版本 → 通知」的口径必须全局唯一（去重状态、通知文案、载荷
 * 结构都在这里），若交给 default.vue（启动 toast 处）与 about.vue（手动
 * 检查处）各自实现，两处口径漂移是迟早的事。checkForUpdate 是两个入口
 * 的公共必经点，在这里编排天然覆盖两条链路。
 *
 * # 去重与副作用边界
 *
 * - 同版本已通知过 → 直接 return（检查本身照常执行，关于页状态照常更新）；
 *   去重记录**按通道**存储（同一 tag 在两个通道都可见时各自通知一次）；
 * - 系统通知 fire-and-forget：发送失败（浏览器 dev / 权限未授权）不影响
 *   主流程——应用内记录与 toast 是兜底通道；
 * - 记录先于"发送结果"落盘：即使系统通知没发出去（权限缺失），面板里
 *   也应有这条记录（用户回到应用时能看到）。
 *
 * @param result checkForUpdate 的检查结果（available=false 时为 no-op）
 */
function maybeNotifyUpdateAvailable(result: UpdateCheckResult): void {
  if (!result.available || !result.latestVersion) {
    return
  }
  // 同一通道内同一版本只通知一次：rc 阶段版本更新频繁但同一版本会伴随多次
  // 检查（启动静默 + 手动），不去重会反复打扰
  if (readLastNotifiedVersion(result.channel) === result.latestVersion) {
    return
  }
  writeLastNotifiedVersion(result.channel, result.latestVersion)

  // 文案与载荷：标题带新版本号（通知中心里一眼可辨），正文带当前版本
  const title = i18n.global.t('appUpdate.notify.title', { version: result.latestVersion })
  const body = i18n.global.t('appUpdate.notify.body', { current: result.currentVersion || '—' })
  // 系统通知：点击直达「设置 · 关于」（extra 带 kind=update，无 repoPath/sn）
  void sendAppSystemNotification(title, body, { kind: 'update' })
  // 应用通知记录：通知面板「应用通知」分区展示，点击同样直达关于页
  pushAppNotice({ kind: 'update', title, body, version: result.latestVersion, time: Date.now() })
}

/**
 * 执行一次更新检查（手动按钮 / 启动静默共用主流程）。
 *
 * # 数据源
 *
 * tauri-plugin-updater 的 check() 拉公开 manifest（latest.json，静态 URL），
 * 走 Tauri HTTP 客户端，**不读登录令牌、不触发 401**：这是"未登录也能检测"
 * 的关键。check() 内部已按真实本地版本过滤过一次（manifest ≤ 本地时返回
 * null），本模块再做通道 + 注入版本（单测）的比较。
 *
 * # 结果口径
 *
 * - 无 update / 版本解析失败 / release 通道遇 rc / 版本不比本地新 → upToDate，
 *   latestVersion 留空（installUpdate 因而不会安装到"界面没说有"的版本）；
 * - 失败不抛异常：结果以 error 字段带回（静默场景调用方忽略即可，
 *   手动场景渲染到关于页），避免 toast 弹两层；浏览器 dev 缺插件 IPC 也走
 *   这条路，给出"需在桌面客户端使用"的明确提示；
 * - 并发防抖：**同一通道**上一次检查未完成时直接复用其 Promise；
 * - 任何一次**成功**检查（含"manifest 版本不比本地新 / 该通道无更新"）都记录
 *   checkedAt 与 localStorage 时间戳 —— 这些属正常业务态，不该反复重试；
 *   平台缺条目等异常由插件抛 TargetNotFound，走失败分支（error）；
 * - 检查期间通道被切换 → 本次结果整体丢弃（不写状态、不通知），避免旧通道
 *   的结论污染新通道的界面；
 * - check() 返回的 Update 是 Rust 资源句柄，**所有分支**都要在 finally 里
 *   close()（close 失败被吞掉），否则每小时自动检测会持续泄漏资源表条目。
 */
export async function checkForUpdate(opts: { currentVersion?: string } = {}): Promise<UpdateCheckResult> {
  ensureChannelLoaded()
  const channel = updateChannel.value
  // 同通道请求在飞 → 复用（连点按钮只发一次）；跨通道 → 另起一次检查
  if (inFlight && inFlightChannel === channel) {
    return inFlight
  }
  status.value = 'checking'
  lastError.value = ''
  const task = (async (): Promise<UpdateCheckResult> => {
    try {
      // 本地版本号：调用方注入优先（单测），否则 Tauri getVersion
      const version = opts.currentVersion ?? await resolveCurrentVersion()
      currentVersion.value = version
      // 浏览器 dev 没有插件 IPC：不静默失败，也不让 import 抛难懂的底层错，
      // 直接把可展示的提示作为 error 返回（与 installUpdate 'unsupported' 同口径）
      if (!isTauriRuntime()) {
        throw new Error(i18n.global.t('settings.about.checkUnsupported'))
      }
      const { check } = await import('@tauri-apps/plugin-updater')
      // 公开静态清单：匿名可达，无需 Bearer，因此与登录态完全解耦
      const update = await check()
      // ⚠️ 资源句柄必须显式释放：check() 返回的 Update 对应 Rust 侧
      // resources_table 里的一条条目（含 rawJson），JS 侧没有 GC finalizer，
      // 不 close 就会在 WebView 生命周期内累积（自动检测每小时一次 +
      // 用户连点手动检查）。用 try/finally 覆盖从拿到句柄到函数返回的
      // **所有分支**：通道已变早退、noUpdate 各路径、available 成功路径、
      // 以及中途抛异常（finally 先于外层 catch 执行）。
      // installUpdate 里那次独立 check() 不在此列 —— 其句柄交给插件安装
      // 流程管理，不要在那里 close。
      try {
        // 等待期间用户切了通道：这次结果已无意义（当前界面属于新通道），
        // 直接以"无更新"的形式返回且不写任何共享状态
        if (updateChannel.value !== channel) {
          return { available: false, latestVersion: '', currentVersion: version, release: null, channel, error: '' }
        }
        // 「无更新」统一出口：清版本号（防止上次结果残留导致误装）+ 落成功
        // 检查时间戳（正常业务态不重试）+ 置 upToDate
        const noUpdate = (): UpdateCheckResult => {
          latestVersion.value = ''
          checkedAt.value = Date.now()
          writeLastCheckAt(Date.now())
          status.value = 'upToDate'
          return { available: false, latestVersion: '', currentVersion: version, release: null, channel, error: '' }
        }
        // check() 返回 null 只表示 manifest 版本 ≤ 本地版本（插件内部已比较过）。
        // 平台缺条目等异常会由插件抛 TargetNotFound，走下方 catch，不是 null。
        if (!update) {
          return noUpdate()
        }
        // manifest 版本去前导 v（形如 v0.1.0-rc.56 / 0.1.0-rc.56）后做通道过滤：
        // 解析失败 → 不误报；release 通道遇到 rc → 按"该通道无更新"处理
        const manifestVersion = (update.version || '').trim().replace(/^v/, '')
        if (!isVersionAllowedInChannel(manifestVersion, channel)) {
          return noUpdate()
        }
        const available = !!version && isNewerVersion(manifestVersion, version)
        if (!available) {
          return noUpdate()
        }
        // 只有"通道放行且确实更新"才写入最新版本号 —— UI 展示与安装校验共用它
        latestVersion.value = manifestVersion
        checkedAt.value = Date.now()
        writeLastCheckAt(Date.now())
        status.value = 'available'
        // 发现新版本：推系统通知 + 落通知面板记录（内部按通道+版本去重）。
        // 同步调用、内部无 await 前的分支（发送为 fire-and-forget），
        // checkForUpdate 返回时通知编排已完成，测试断言时序确定
        maybeNotifyUpdateAvailable({
          available,
          latestVersion: manifestVersion,
          currentVersion: version,
          release: null,
          channel,
          error: '',
        })
        return { available, latestVersion: manifestVersion, currentVersion: version, release: null, channel, error: '' }
      }
      finally {
        // close 失败不能变成新的失败面：吞掉异常，检查结论原样返回。
        // typeof 防御是给测试替身/旧版插件留的兼容口（真实 Update 一定有 close）
        if (update && typeof update.close === 'function') {
          try {
            await update.close()
          }
          catch {
            // 资源表条目释放失败只影响内存，不影响本次检查结论
          }
        }
      }
    }
    catch (err) {
      // 错误归一化：插件底层英文原文（如 "None of the fallback platforms ... were
      // found in the response `platforms` object"）对普通用户毫无意义，直接显示在
      // 设置页会被当成应用故障。按可识别的两类错误映射成本地化提示：
      //   · 清单缺当前平台条目（发版过渡期 / CI 降级链路常见）：中性说明 + 稍后重试；
      //   · 清单拉取失败（网络 / DNS / 服务端）：明确是网络侧问题。
      // 其余未知错误保留原文，避免归一化掩盖真实缺陷（开发排查需要）。
      // 本链路完全不碰 CNB API，因此不再有 401 登出副作用。
      const rawMessage = err instanceof Error ? err.message : String(err)
      const message = normalizeUpdateError(rawMessage)
      // 通道已变则不把旧通道的失败写进新通道界面
      if (updateChannel.value === channel) {
        // 上次检查残留的可安装版本必须清掉：失败状态下不能允许安装
        latestVersion.value = ''
        lastError.value = message
        status.value = 'error'
      }
      return { available: false, latestVersion: '', currentVersion: currentVersion.value, release: null, channel, error: message }
    }
  })()
  inFlight = task
  inFlightChannel = channel
  // 只清理自己那次请求的防抖槽位：跨通道并发时旧请求收尾不能把新请求的
  // 槽位抹掉（否则用户连点会打出第二发请求）
  void task.finally(() => {
    if (inFlight === task) {
      inFlight = null
      inFlightChannel = null
    }
  })
  return task
}

/**
 * 自动检测更新循环（模块级定时器句柄；null = 未启动）。
 *
 * 为什么不随开关关闭而清掉：循环 tick 里 maybeAutoCheckOnStartup 会先看
 * 开关，关闭时直接 no-op——定时器空转一次的成本可以忽略，换来的是开关
 * 反复切换不需要管理 timer 生命周期（启停只归布局的挂载/卸载管）。
 */
let autoCheckTimer: ReturnType<typeof setInterval> | null = null

/**
 * 启动每小时自动检测循环（主窗口布局挂载时调用一次，幂等）。
 *
 * - 每 UPDATE_CHECK_INTERVAL_MS（1h）tick 一次，实际是否发请求由
 *   maybeAutoCheckOnStartup 判定（Tauri 环境 + 开关打开 +
 *   距上次成功检查 ≥ 1h；manifest 公开，**不检查登录态**）——所以 tick
 *   频率与节流间隔取同一常量，
 *   「每小时检测一次」的语义由两者共同保证；
 * - 首次 tick 在 1h 之后，启动时的即时检查由 maybeAutoCheckOnStartup
 *   的启动调用（layouts/default.vue）承担；
 * - 幂等：重复调用不会叠加重叠的定时器（热更新场景下布局重挂载安全）。
 */
export function startUpdateAutoCheckLoop(): void {
  if (autoCheckTimer !== null) {
    return
  }
  // 启动前先把落盘开关读进内存：避免「关着开关启动 → 第一次 tick 才读到」
  // 造成的语义错位（虽然 tick 内也会读，提前加载无副作用）
  ensureAutoCheckLoaded()
  autoCheckTimer = setInterval(() => {
    void maybeAutoCheckOnStartup()
  }, UPDATE_CHECK_INTERVAL_MS)
}

/** 停止每小时自动检测循环（预留：当前布局不卸载，仅测试/极端场景使用） */
export function stopUpdateAutoCheckLoop(): void {
  if (autoCheckTimer !== null) {
    clearInterval(autoCheckTimer)
    autoCheckTimer = null
  }
}

/**
 * 启动/每小时静默检查入口（layouts/default.vue 挂载后延迟调用 + 每小时
 * 循环 tick 调用，同一份守卫逻辑）。
 *
 * 前置条件（任一不满足直接返回 null，不发请求）：
 * - Tauri 环境（浏览器 dev 里 updater 插件无 IPC，手动检查会明确报错，
 *   自动路径则直接跳过，避免 dev 控制台刷错误）；
 * - 自动检测开关已打开（用户在设置 · 关于关闭后完全静默）；
 * - 距上次成功检查 ≥ 1h（节流，避免循环 tick 与启动检查打重了请求）。
 *
 * ⚠️ **没有登录守卫**：检测走公开 manifest，未登录用户同样该收到新版本
 * 提示。这是本次修复的核心口径（旧实现的 isLoggedIn() 守卫已移除）。
 *
 * 返回 null = 本次没检查；调用方只在 result.available 时弹 toast。
 */
export async function maybeAutoCheckOnStartup(opts: { currentVersion?: string, now?: number } = {}): Promise<UpdateCheckResult | null> {
  if (!isTauriRuntime()) {
    return null
  }
  ensureAutoCheckLoaded()
  if (!autoCheckEnabled.value) {
    return null
  }
  if (!isAutoCheckDue(readLastCheckAt(), opts.now ?? Date.now())) {
    return null
  }
  // 静默：任何异常都吞掉（checkForUpdate 本身不抛，这里兜底防御）
  try {
    return await checkForUpdate(opts)
  }
  catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 应用内热更新（macOS）：tauri-plugin-updater 下载安装 + process 重启
// ---------------------------------------------------------------------------

/**
 * 安装状态机：
 * - idle：未在安装（无可装内容或从未点过安装）；
 * - downloading：下载中（installProgress 为 0~100 百分比）；
 * - installing：下载完成、写入/校验中（通常很快）；
 * - ready：安装完成，等待用户点「重启」生效；
 * - failed：失败（installError 带原文，UI 引导手动下载兜底）。
 */
export type UpdateInstallStatus = 'idle' | 'downloading' | 'installing' | 'ready' | 'failed'

/**
 * installUpdate 的结果码（细粒度，UI 据此决定提示文案与降级路径）：
 * - ready：下载安装成功，可 relaunch；
 * - no-update：updater 清单无可装更新（或本地还没做过通道检测）；
 * - mismatch：清单版本与本通道检测出的最新版本不一致 —— 典型场景是
 *   release 通道 + 清单指向 rc（见模块头注释），拒绝安装防通道被绕过；
 * - failed：网络 / 验签 / 平台缺条目（Windows）等失败；
 * - unsupported：非 Tauri 环境（浏览器 dev）；
 * - in-progress：已有一次安装在进行中（连点保护）。
 */
export type UpdateInstallOutcome = 'ready' | 'no-update' | 'mismatch' | 'failed' | 'unsupported' | 'in-progress'

// 安装状态（模块级单例，与检查状态同范式；about 页直接渲染）
const installStatus = ref<UpdateInstallStatus>('idle')
/** 下载进度百分比（0~100；installing/ready 时为 100） */
const installProgress = ref(0)
/** 失败原文（installError 展示在关于页，含 Windows 缺条目等场景） */
const installError = ref('')

/**
 * 是否处于 Tauri 环境（热更新与启动检查同口径的守卫）。
 * 抽成函数：installUpdate / relaunchApp 两处复用，避免散落字面量判断。
 */
function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/**
 * 下载并安装检测到的更新（macOS 热更新主流程，关于页「一键更新」按钮）。
 *
 * # 流程
 * 1. 前置校验：Tauri 环境 + 当前通道已检测出最新版本（latestVersion ref）；
 * 2. updater check()：拉 tauri.conf.json 配置的清单端点（updater-manifest
 *    Release 的 latest.json），拿到与当前平台匹配的更新项；
 * 3. **通道校验**：update.version 必须等于本通道检测出的 latestVersion，
 *    否则拒绝（release 通道用户绝不能被塞进 rc，见模块头注释）；
 * 4. downloadAndInstall：进度回调回填 installProgress（百分比）；
 * 5. 成功后置 ready —— **不自动重启**：安装瞬间杀进程会打断用户正在做的
 *    操作，重启动作交给用户点「重启完成更新」（relaunchApp）。
 *
 * # 失败面
 * - Windows：清单缺 windows 条目 → check() 抛错 → failed + 手动下载引导；
 * - 网络/验签失败 → failed，原文落 installError；
 * - 清单不可达（首次 bootstrap 前 / CI 未发布清单）→ 同 failed。
 */
export async function installUpdate(): Promise<UpdateInstallOutcome> {
  if (!isTauriRuntime()) {
    return 'unsupported'
  }
  // 连点保护：下载/安装途中再次点击直接忽略（按钮在 UI 层也会禁用）
  if (installStatus.value === 'downloading' || installStatus.value === 'installing') {
    return 'in-progress'
  }
  // 期望版本 = 当前通道检测出的最新版本（没检测过 / 该通道无更新时为空串，
  // 直接返回 no-update，避免把 manifest 里的 rc 塞给 release 通道用户）
  const expected = latestVersion.value.replace(/^v/, '')
  if (!expected) {
    return 'no-update'
  }
  installStatus.value = 'downloading'
  installProgress.value = 0
  installError.value = ''
  try {
    const { check } = await import('@tauri-apps/plugin-updater')
    const update = await check()
    if (!update) {
      // 清单版本 ≤ 本地版本：按"无可装更新"处理（不视为错误）
      installStatus.value = 'idle'
      return 'no-update'
    }
    // 通道校验（防 release 通道被清单里的 rc 绕过，见函数头注释）
    if (update.version.replace(/^v/, '') !== expected) {
      installStatus.value = 'idle'
      return 'mismatch'
    }
    // 下载 + 安装：进度事件按官方类型收窄（Started 带总长、Progress 带 chunk、Finished）
    let downloaded = 0
    let total = 0
    await update.downloadAndInstall((event) => {
      if (event.event === 'Started') {
        total = event.data.contentLength ?? 0
      }
      else if (event.event === 'Progress') {
        downloaded += event.data.chunkLength
        if (total > 0) {
          installProgress.value = Math.min(100, Math.round((downloaded / total) * 100))
        }
      }
      else if (event.event === 'Finished') {
        installStatus.value = 'installing'
        installProgress.value = 100
      }
    })
    installStatus.value = 'ready'
    return 'ready'
  }
  catch (err) {
    // 清单缺平台条目（旧版清单/CI 降级裸 exe）/ 网络异常 / 验签失败都进这里：
    // 原文展示 + 手动下载兜底
    installError.value = err instanceof Error ? err.message : String(err)
    installStatus.value = 'failed'
    return 'failed'
  }
}

/**
 * 重启应用使更新生效（关于页「重启完成更新」按钮 / 安装完成后的引导动作）。
 * 非阻塞：relaunch 由系统接管进程生命周期；浏览器 dev 下为 no-op。
 */
export async function relaunchApp(): Promise<void> {
  if (!isTauriRuntime()) {
    return
  }
  try {
    const { relaunch } = await import('@tauri-apps/plugin-process')
    await relaunch()
  }
  catch {
    // relaunch 失败极罕见（权限/平台差异）：不打断用户，UI 仍可手动重启应用
  }
}

/** 供单测复位安装状态（生产代码不应调用） */
export function resetUpdateInstallStateForTest(): void {
  installStatus.value = 'idle'
  installProgress.value = 0
  installError.value = ''
}

/**
 * 应用更新检测（单例 state + 动作）。
 * 关于页与启动链路共用，保证两处看到同一份检查结果。
 */
export function useAppUpdate() {
  // 首次拿到 composable 时把落盘通道/自动检测开关读进内存（同步，
  // 界面首帧即显示正确值）
  ensureChannelLoaded()
  ensureAutoCheckLoaded()
  return {
    /** 本地当前版本号（检查后回填） */
    currentVersion,
    /** 当前通道检测出的最新可安装版本（无更新时为空串；UI 显示版本号用） */
    latestVersion,
    /** 检查状态机（about 页按状态渲染行内提示） */
    status,
    /** 检查失败的错误信息（403 缺 scope / 网络异常原文） */
    lastError,
    /** 上次成功检查时间戳（0 = 从未） */
    checkedAt,
    /** 当前更新通道（只读展示用，写入请走 setUpdateChannel） */
    updateChannel,
    /** 切换更新通道（写 localStorage + 重置检查状态，见函数注释） */
    setUpdateChannel,
    /** 自动检测更新开关（只读展示用，写入请走 setAutoCheckEnabled） */
    autoCheckEnabled,
    /** 切换自动检测更新开关（写 localStorage；打开时到期则立即补查） */
    setAutoCheckEnabled,
    /** 是否有新版本（derived：status === 'available'） */
    updateAvailable: computed(() => status.value === 'available'),
    /** 热更新安装状态机（downloading/installing/ready/failed） */
    installStatus,
    /** 热更新下载进度（0~100） */
    installProgress,
    /** 热更新失败原文 */
    installError,
    /** 下载并安装检测到的更新（macOS；Windows 会 failed 并引导手动下载） */
    installUpdate,
    /** 安装完成后重启应用 */
    relaunchApp,
    checkForUpdate,
    maybeAutoCheckOnStartup,
  }
}
