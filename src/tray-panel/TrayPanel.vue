<script setup lang="ts">
/**
 * 托盘快捷面板（点击系统托盘图标弹出的小窗口）—— 独立页面。
 *
 * # 与原实现的区别
 *
 * 这不是主应用里的一个路由页，而是由 tray-panel.html 单独引导的 Vue 应用
 * （见 ./main.ts）：不加载主应用的路由、布局与启动副作用，窗口里只可能
 * 出现这块面板本身，不会出现"弹窗里显示整个应用"的情况。
 *
 * # 视觉与信息结构（对齐参考设计）
 *
 * ┌ 头部：应用图标 + Recently Opened 标题 + 条目数量徽标
 * ├ 列表：彩色语言方块 + 仓库名 + [可见性徽标]（名称右侧） + 仓库路径 + 右侧相对时间
 * └ 底部：「Check updates + 结果文案」｜「Settings」「退出」
 *
 * # 交互
 *
 * - 点条目：交给 Rust 的 tray_panel_open_target —— 隐藏面板 → 前置主窗口
 *   → 主窗口路由跳转到对应仓库页（面板自身不做站内导航）；
 * - 点 Check updates：复用主应用的更新检查数据层（同通道口径、同节流），
 *   结果内联在底部状态栏；
 * - Settings：同一个通道打开主窗口的设置页；
 * - 电源按钮：首次点击就地展开二次确认条（确认退出 / 取消），确认后才
 *   plugin-process exit(0)；不用模态——面板失焦即隐藏，模态会抢焦点；
 * - Esc / Ctrl+W（⌘W）：隐藏面板（Rust 端只隐藏不销毁；失焦隐藏双保险）。
 *
 * # 数据刷新
 *
 * 最近访问记录存 SQLite（useRecentRepos → recent_repos 表，按登录
 * 账号隔离）。面板是常驻窗口，每次弹出都必须重新查询：主刷新信号是
 * Rust 在显示面板后 emit 的 `cnb://tray-panel-shown`，window focus
 * 作为兜底。登录态同期从 Rust 只读命令 get_tray_auth 读取（独立 WebView
 * 没有 cnbUser），用于区分「未登录」与「已登录但从没打开过仓库」两种空态。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { invoke } from '@tauri-apps/api/core'
import { exit } from '@tauri-apps/plugin-process'
import { loadRecentRepos, recentRepos } from '../composables/useRecentRepos'
import { checkForUpdate } from '../composables/useAppUpdate'
import { encodeRepoPathForRoute, formatRelativeTime } from '../utils'
import { resolveRepoBadge } from './languageBadge'
import { resolveEmptyState, type PanelEmptyState } from './emptyState'
import {
  QUIT_CONFIRM_TIMEOUT_MS,
  reduceQuitIntent,
  type QuitConfirmState,
  type QuitIntent,
  type QuitTransition,
} from './quitConfirm'

const { t } = useI18n()

/**
 * 可见性徽标的展示配置（小写三值 → 文案键 + 语义色）。
 *
 * 色彩约定：公开绿（可见范围最大）、私有琥珀（受限）、保密紫红（最强受限）；
 * 都走低饱和的彩色前景 + 同色 10% 底，与面板整体的中性灰调不抢戏。
 */
const VIS_META: Record<string, { labelKey: string, fg: string, bg: string }> = {
  public: { labelKey: 'trayPanel.visPublic', fg: '#1a7f37', bg: 'rgba(52,199,89,0.12)' },
  private: { labelKey: 'trayPanel.visPrivate', fg: '#9a6700', bg: 'rgba(255,159,10,0.14)' },
  secret: { labelKey: 'trayPanel.visSecret', fg: '#8250df', bg: 'rgba(191,90,242,0.14)' },
}

/**
 * 检测更新的界面状态机（与数据层 status 解耦）：
 * idle 未检测 → latest 已是最新 / newer 有新版本 / failed 检测失败。
 * 面板不弹 toast，结论只体现在底部状态栏那一行文字上。
 */
type CheckState = 'idle' | 'latest' | 'newer' | 'failed'

const checking = ref(false)
const checkState = ref<CheckState>('idle')
const newerVersion = ref('')

/**
 * 底部「检测更新」右侧的结果文案。
 *
 * 注意 idle 时返回空串：参考设计在未检测状态下只有按钮本身，不占位，
 * 避免首屏出现一句无意义的占位文本。
 */
const statusText = computed(() => {
  switch (checkState.value) {
    case 'latest':
      return t('trayPanel.latest')
    case 'newer':
      return t('trayPanel.newer', { version: newerVersion.value })
    case 'failed':
      return t('trayPanel.failed')
    default:
      return ''
  }
})

/** 条目数量徽标文案（空列表也显示 0，与参考设计一致） */
const repoCount = computed(() => recentRepos.value.length)

/**
 * 托盘登录态（Rust 槽位用户名）；null = 尚未读到（invoke 在途 / 读取失败）。
 *
 * 为什么前端不复用 cnbUser：面板是独立 WebView，跳过主窗口 restoreSession，
 * 前端没有任何登录态；Rust 的 set_tray_auth 在主窗口登录/登出时同步槽位，
 * 是跨窗口唯一可信来源。每次弹出都重新读取，不缓存旧结果。
 */
const trayUsername = ref<string | null>(null)

/**
 * 当前空态（纯函数判定，口径见 ./emptyState.ts）。
 *
 * 为什么要分两种（用户明确诉求）：最近项目按账号隔离，未登录时列表必然
 * 为空。若和「已登录但从没打开过仓库」共用一句「还没有打开过项目」，用户
 * 会以为是自己没用过，其实是压根没登录——所以未登录要明说并给登录入口，
 * 已登录无记录则保留原提示，不打扰。
 */
const emptyState = computed<PanelEmptyState>(() => resolveEmptyState(repoCount.value, trayUsername.value))

/** 是否为「未登录空态」：模板据此切换文案、图标与登录入口 */
const loginRequired = computed(() => emptyState.value === 'logged-out')

/**
 * 列表渲染数据：把「语言徽标」在渲染前算好。
 *
 * 放在 computed 里而不是模板内联调用：一是每行只算一次（模板里会用到
 * label/color/fg 三处，内联调用等于每行算三遍），二是模板更易读。
 */
const rows = computed(() => recentRepos.value.map((item) => {
  const badge = resolveRepoBadge(item.name, item.language, item.languageColor)
  // 可见性徽标：仅三值之一才渲染（旧记录/脏数据 visibility 为空 → 不显示，
  // 绝不把未知可见性默认成"公开"误标）
  const vis = item.visibility ? VIS_META[item.visibility] : undefined
  return {
    ...item,
    badge,
    vis,
    visLabel: vis ? t(vis.labelKey) : '',
    relativeTime: formatRelativeTime(item.time),
  }
}))

/**
 * 点击条目：把「去哪个仓库」交给 Rust 处理。
 *
 * 为什么不在面板里 router.push：面板是独立应用，没有主窗口的路由实例；
 * 即使有也只会把面板自己导航走（用户看到弹窗变成仓库页）。Rust 侧
 * 命令会隐藏面板、前置主窗口并把路由字符串发给主窗口。
 */
async function openRepo(repoPath: string): Promise<void> {
  await openInMainWindow(`/repos/${encodeRepoPathForRoute(repoPath)}`)
}

/** 通用「隐藏面板 + 主窗口跳路由」，失败只记录不打断交互 */
async function openInMainWindow(path: string): Promise<void> {
  try {
    await invoke('tray_panel_open_target', { path })
  }
  catch (err) {
    console.warn('[wocnb] 面板跳转失败:', err)
  }
}

/**
 * 检测更新。
 *
 * 两段式交互（与参考设计一致）：首次点击执行检查，结果留在行内；
 * 若已有新版本，再点一次直接去「设置 · 关于」看下载/安装说明。
 */
async function onCheckUpdate(): Promise<void> {
  if (checkState.value === 'newer') {
    await openInMainWindow('/settings/about')
    return
  }
  if (checking.value) {
    return
  }
  checking.value = true
  checkState.value = 'idle'
  try {
    const result = await checkForUpdate()
    if (result.error) {
      checkState.value = 'failed'
      return
    }
    if (result.available) {
      newerVersion.value = result.latestVersion
      checkState.value = 'newer'
      return
    }
    checkState.value = 'latest'
  }
  finally {
    checking.value = false
  }
}

/** 打开主窗口设置页（底部 Settings 按钮） */
async function onSettings(): Promise<void> {
  await openInMainWindow('/settings')
}

/**
 * 「去登录」入口：走与条目/Settings 相同的 openInMainWindow 通道，
 * 隐藏面板 → 前置主窗口 → 跳 /login（主窗口确认的登录页路由）。
 *
 * 为什么不会在主窗口已登录时误跳：该按钮只在「明确读到未登录」时空态出现；
 * 即便 Rust 槽位短暂滞后于主窗口会话，main.ts 的路由守卫也会把已登录用户
 * 访问 /login 直接弹回首页。这里不带 redirect 参数 → 登录成功后回首页，
 * 符合"从托盘去登录"的心智。
 */
async function onGoLogin(): Promise<void> {
  await openInMainWindow('/login')
}

/**
 * 退出二次确认状态（用户诉求：点退出图标要先确认再退出）。
 *
 * 为什么用 ref 内联确认态而不是 window.confirm：面板失焦 250ms 就被 Rust
 * 隐藏，模态弹窗会抢焦点导致整个面板消失，用户根本看不到确认框。这里在
 * 底部原按钮位置把电源图标切换成「确认退出 / 取消」两个小按钮。
 */
const quitState = ref<QuitConfirmState>('idle')

/** 确认态自动退回的定时器；null = 当前无定时器 */
let quitTimeout: ReturnType<typeof setTimeout> | null = null

/** 清掉旧定时器：状态切换/卸载时都要清，避免旧定时器误复位新的确认态 */
function clearQuitTimeout(): void {
  if (quitTimeout !== null) {
    clearTimeout(quitTimeout)
    quitTimeout = null
  }
}

/**
 * 把用户意图交给纯函数判定，并同步确认态与超时定时器。
 *
 * exit(0) 只在本函数返回的 exit 标志为真时才会被调用——未进入确认态
 * 绝不可能退出；确认态被消费后定时器一并清除，杜绝连点二次退出。
 */
function applyQuitIntent(intent: QuitIntent): QuitTransition {
  const transition = reduceQuitIntent(quitState.value, intent)
  clearQuitTimeout()
  quitState.value = transition.state
  if (transition.state === 'confirming') {
    // 兜底：用户把面板晾在确认态超过 8 秒自动退回，避免残留确认条误导
    quitTimeout = setTimeout(() => {
      quitTimeout = null
      quitState.value = 'idle'
    }, QUIT_CONFIRM_TIMEOUT_MS)
  }
  return transition
}

/** 点击电源图标：首次只展开确认条，绝不直接退出 */
function onQuit(): void {
  applyQuitIntent('request')
}

/**
 * 点击「确认退出」：状态机放行才真正退出（与托盘菜单同路径 app.exit(0)）。
 *
 * 即使模板被误改（例如确认按钮被挪到默认态），idle + confirm 也会被
 * 状态机拒绝，不会误退出。
 */
async function onQuitConfirm(): Promise<void> {
  const transition = applyQuitIntent('confirm')
  if (!transition.exit) {
    return
  }
  try {
    await exit(0)
  }
  catch (err) {
    console.warn('[wocnb] 退出应用失败:', err)
  }
}

/** 点击「取消」：收起确认条，恢复电源图标 */
function onQuitCancel(): void {
  applyQuitIntent('cancel')
}

/**
 * Esc / Ctrl+W / ⌘W 隐藏面板（失焦隐藏由 Rust 负责；这里只处理键盘意图）。
 *
 * Ctrl+W（macOS ⌘W）与主窗口关窗键位保持一致：面板是"弹出即用即走"的
 * 浮层，关闭 = 隐藏（hide_tray_panel，不销毁窗口），下次弹出无白屏。
 * Ctrl/W 修饰键同时判 ctrlKey（Windows/Linux）与 metaKey（macOS），
 * 不走主窗口那套 defineShortcuts：本页面是独立引导的迷你应用，
 * 不在 Nuxt UI 的 useDashboard 快捷键作用域里。
 */
function onKeydown(event: KeyboardEvent): void {
  const isCloseKey = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'w'
  if (event.key === 'Escape' || isCloseKey) {
    event.preventDefault()
    void invoke('hide_tray_panel').catch(() => {})
  }
}

/** 每次弹出都重新读盘 + 读登录态，保证列表与空态都反映主窗口最新状态 */
function refresh(): void {
  loadRecentRepos()
  // 登录态与列表同期刷新：主窗口登录后槽位由 set_tray_auth 同步，
  // 面板下次弹出即可读到新用户名，空态随之切换（不缓存旧结果）。
  if ('__TAURI_INTERNALS__' in window) {
    invoke<string>('get_tray_auth')
      .then((username) => {
        trayUsername.value = username.trim()
      })
      .catch((err) => {
        // 读取失败保持 null：判定函数把 null 当「登录态未知」，退回原有
        // 空态文案，绝不在读不到登录态时误报「未登录」把用户误导去登录页。
        trayUsername.value = null
        console.warn('[wocnb] 读取托盘登录态失败:', err)
      })
  }
  else {
    // 浏览器 dev / vitest 无 Tauri 命令：按"未知"处理，保持原有空态
    trayUsername.value = null
  }
  // 检测结论与当前列表属于两次不同的"会话"，弹出时复位避免展示过期状态
  checkState.value = 'idle'
  // 退出确认态同理：每次弹出（focus / tray-panel-shown）都强制复位，
  // 既不继承上次没点完的确认条，也会清掉旧定时器
  applyQuitIntent('reset')
}

onMounted(() => {
  refresh()
  window.addEventListener('focus', refresh)
  window.addEventListener('keydown', onKeydown)
  // Rust 显示面板后显式 emit 刷新信号（比 window focus 更可靠：
  // 面板从"已显示但失焦"再次点开时不一定触发 focus）
  if ('__TAURI_INTERNALS__' in window) {
    import('@tauri-apps/api/event')
      .then(({ listen }) => listen('cnb://tray-panel-shown', refresh))
      .catch((err) => {
        console.warn('[wocnb] 注册面板刷新事件失败:', err)
      })
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('focus', refresh)
  window.removeEventListener('keydown', onKeydown)
  // 面板销毁前清掉确认态定时器，避免卸载后回调仍写 ref
  clearQuitTimeout()
})
</script>

<template>
  <!-- 根元素圆角裁切：窗口 transparent: true 后，圆角外区域是真正透明、
       直接透出桌面（黑边框与方角一并消失）；overflow-hidden 把头部/
       底部以及条目 hover 背景裁进圆角内。12px 与 macOS 原生浮层观感一致。 -->
  <div class="h-screen w-screen rounded-[12px] flex flex-col bg-default text-default overflow-hidden select-none">
    <!-- 头部：应用图标 + 标题 + 数量徽标（无拖拽区域：位置跟随托盘图标） -->
    <header class="shrink-0 flex items-center gap-2.5 px-4 h-[46px] border-b border-default">
      <img
        src="/app-icon.png"
        alt=""
        class="size-[18px] rounded-full shrink-0"
        draggable="false"
      >
      <h1 class="text-[15px] font-semibold text-highlighted tracking-[-0.01em] truncate">
        {{ t('trayPanel.title') }}
      </h1>
      <span
        class="ml-auto shrink-0 text-[11px] leading-[17px] px-1.5 rounded-md border border-default text-muted tabular-nums"
      >
        {{ repoCount }}
      </span>
    </header>

    <!-- 最近项目列表：整行可点，右侧时间不参与截断。
         滚动条：全局 main.css 的 * 规则把滚动条彻底隐藏，唯一例外是
         本容器（data-tray-scroll）——样式写在 main.css 的未分层规则里，
         原因见该处注释（Tailwind 工具类在 @layer 里，压不过未分层的 * 规则） -->
    <div
      data-tray-scroll
      class="flex-1 overflow-y-auto"
    >
      <button
        v-for="item in rows"
        :key="item.repoPath"
        type="button"
        class="w-full h-[58px] px-4 flex items-center gap-3 text-left transition-colors hover:bg-elevated focus:outline-none focus-visible:bg-elevated"
        @click="openRepo(item.repoPath)"
      >
        <!-- 语言方块：真实主色 + 语言缩写；无语言信息时退化为首字母中性块 -->
        <span
          class="size-8 rounded-[9px] flex items-center justify-center shrink-0 text-[10px] font-bold tracking-tight"
          :class="item.badge.fallback ? 'bg-elevated text-muted' : ''"
          :style="item.badge.fallback ? {} : { backgroundColor: item.badge.color, color: item.badge.fg || '#fff' }"
        >
          {{ item.badge.label }}
        </span>

        <span class="min-w-0 flex-1 leading-tight">
          <!-- 名称行：仓库名 + 可见性徽标（紧跟名称右侧，用户指定位置）；
               名称 min-w-0 truncate 保证长名截断时徽标不被挤掉 -->
          <span class="flex items-center gap-1.5 min-w-0">
            <span class="min-w-0 text-[14px] font-medium text-highlighted truncate">{{ item.name }}</span>
            <!-- 可见性徽标：公开绿 / 私有琥珀 / 保密紫红；旧记录不渲染 -->
            <span
              v-if="item.vis"
              class="shrink-0 text-[10px] leading-[15px] px-1.5 rounded-[5px] font-medium"
              :style="{ color: item.vis.fg, backgroundColor: item.vis.bg }"
            >
              {{ item.visLabel }}
            </span>
          </span>
          <span class="block mt-0.5 min-w-0 text-[11.5px] text-muted truncate">{{ item.repoPath }}</span>
        </span>

        <span class="shrink-0 text-[11.5px] text-muted whitespace-nowrap">
          {{ item.relativeTime }}
        </span>
      </button>

      <!-- 空态分两种（用户明确诉求）：未登录 → 明说「登录后才能查看」并给
           可点的登录入口；已登录但无记录 → 沿用原有文案。登录态未知时
           保守走原有空态，判定口径见 ./emptyState.ts -->
      <div
        v-if="emptyState !== 'none'"
        class="h-full flex flex-col items-center justify-center gap-2 px-8 text-center"
      >
        <UIcon
          :name="loginRequired ? 'i-lucide-log-in' : 'i-lucide-folder-clock'"
          class="size-6 text-dimmed"
        />
        <p
          v-if="loginRequired"
          class="text-[12px] text-muted leading-relaxed"
        >
          {{ t('trayPanel.loginRequired') }}
        </p>
        <p
          v-else
          class="text-[12px] text-muted leading-relaxed"
        >
          {{ t('trayPanel.empty') }}
        </p>
        <!-- 只在明确未登录时出现：点击隐藏面板、前置主窗口并跳 /login -->
        <button
          v-if="loginRequired"
          type="button"
          class="mt-1 flex items-center gap-1.5 px-3 h-8 rounded-md text-[12.5px] text-highlighted border border-default hover:bg-elevated"
          @click="onGoLogin"
        >
          <UIcon name="i-lucide-log-in" class="size-[15px] text-muted shrink-0" />
          <span class="whitespace-nowrap">{{ t('trayPanel.goLogin') }}</span>
        </button>
      </div>
    </div>

    <!-- 底部状态栏：左（检测更新 + 行内结论） / 右（设置 + 退出） -->
    <footer class="shrink-0 h-11 px-2 flex items-center gap-1 border-t border-default">
      <button
        type="button"
        class="flex items-center gap-1.5 px-2 h-8 rounded-md text-[12.5px] text-default hover:bg-elevated disabled:opacity-60 whitespace-nowrap"
        :disabled="checking"
        @click="onCheckUpdate"
      >
        <UIcon
          :name="checkState === 'newer' ? 'i-lucide-arrow-up-circle' : 'i-lucide-refresh-cw'"
          class="size-[15px] shrink-0"
          :class="checking ? 'animate-spin' : checkState === 'newer' ? 'text-primary' : 'text-muted'"
        />
        <span class="whitespace-nowrap">{{ t('trayPanel.checkUpdate') }}</span>
      </button>

      <span class="min-w-0 text-[11.5px] text-muted truncate">
        {{ checking ? t('trayPanel.checking') : statusText }}
      </span>

      <!-- 底部右侧：默认「设置 + 退出」；点退出后就地切换成确认条。
           不用 window.confirm / 模态：面板失焦即被隐藏，模态抢焦点会让
           用户连确认框都看不到。确认条用紧凑按钮 + 限宽文案，保证在
           360px 面板内不溢出、不挤掉左侧「检测更新」。 -->
      <div
        v-if="quitState === 'confirming'"
        class="ml-auto flex items-center gap-1 shrink-0"
      >
        <span
          class="max-w-[108px] text-[11px] text-muted truncate"
          :title="t('trayPanel.quitConfirm')"
        >
          {{ t('trayPanel.quitConfirm') }}
        </span>
        <button
          type="button"
          class="flex items-center gap-1 px-1.5 h-7 rounded-md text-[11.5px] text-error bg-error/10 hover:bg-error/20 whitespace-nowrap"
          :aria-label="t('trayPanel.quitConfirmYes')"
          :title="t('trayPanel.quitConfirmYes')"
          @click="onQuitConfirm"
        >
          <UIcon name="i-lucide-power" class="size-[13px] shrink-0" />
          <span class="whitespace-nowrap">{{ t('trayPanel.quitConfirmYes') }}</span>
        </button>
        <button
          type="button"
          class="flex items-center px-1.5 h-7 rounded-md text-[11.5px] text-default hover:bg-elevated whitespace-nowrap"
          :aria-label="t('trayPanel.quitConfirmNo')"
          :title="t('trayPanel.quitConfirmNo')"
          @click="onQuitCancel"
        >
          {{ t('trayPanel.quitConfirmNo') }}
        </button>
      </div>
      <div
        v-else
        class="ml-auto flex items-center gap-1 shrink-0"
      >
        <button
          type="button"
          class="flex items-center gap-1.5 px-2 h-8 rounded-md text-[12.5px] text-default hover:bg-elevated whitespace-nowrap"
          @click="onSettings"
        >
          <UIcon name="i-lucide-sliders-horizontal" class="size-[15px] text-muted shrink-0" />
          <span class="whitespace-nowrap">{{ t('trayPanel.settings') }}</span>
        </button>
        <button
          type="button"
          class="flex items-center justify-center size-8 rounded-md text-default hover:bg-elevated"
          :aria-label="t('trayPanel.quit')"
          :title="t('trayPanel.quit')"
          @click="onQuit"
        >
          <UIcon name="i-lucide-power" class="size-[16px] text-muted" />
        </button>
      </div>
    </footer>
  </div>
</template>
