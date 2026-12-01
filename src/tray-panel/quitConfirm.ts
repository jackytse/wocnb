/**
 * 托盘面板「退出应用」二次确认的状态机（纯函数，便于单测）。
 *
 * # 为什么需要独立状态机
 *
 * 托盘面板是 360x440 的独立 WebView，失焦 250ms 后由 Rust 侧自动隐藏。
 * 因此绝不能用 window.confirm / 模态弹窗做二次确认——模态会抢焦点，
 * 面板会被失焦逻辑藏掉，用户连确认框都看不到。只能在原按钮位置就地
 * 展开一条确认条（confirm / cancel 两个小按钮），也就是这里的状态：
 * idle（默认电源图标）→ confirming（确认条）→ idle（取消 / 超时 / 重新弹出）。
 *
 * # 红线：未进入确认态绝不退出
 *
 * exit(0) 只能由本状态机的 `confirm` 意图在 confirming 态放行；
 * 组件里不直接把任何按钮绑到 exit，避免后续改模板时误引入"一键退出"。
 * 同时 `confirm` 会消费掉确认态（回到 idle），杜绝连点造成二次 exit。
 */
/** 退出确认状态：idle 默认态 / confirming 已展开确认条等待用户拍板 */
export type QuitConfirmState = 'idle' | 'confirming'

/**
 * 用户意图（一次原子交互，和 DOM 事件解耦）：
 * - request：点击电源图标，请求进入确认态；
 * - confirm：点击「确认退出」，唯一允许真正调用 exit(0) 的意图；
 * - cancel：点击「取消」，退回默认态；
 * - reset：面板重新弹出 / 确认态超时，强制回到干净状态。
 */
export type QuitIntent = 'request' | 'confirm' | 'cancel' | 'reset'

/** 确认态自动超时（毫秒）：用户把面板晾在确认态时自动退回，避免误触残留 */
export const QUIT_CONFIRM_TIMEOUT_MS = 8000

/** 一次意图判定后的结果：新状态 + 是否放行退出 */
export interface QuitTransition {
  /** 处理后应展示的状态 */
  state: QuitConfirmState
  /** 是否允许调用 exit(0)；仅 confirming + confirm 时为 true */
  exit: boolean
}

/**
 * 归约一次用户意图，得到新状态与退出许可。
 *
 * @param current 当前确认状态
 * @param intent 用户意图
 * @returns 新状态与是否放行 exit(0)
 */
export function reduceQuitIntent(current: QuitConfirmState, intent: QuitIntent): QuitTransition {
  switch (intent) {
    case 'request':
      // 首次点击只展开确认条；已在确认态时保持确认态（幂等，不重复挂定时器语义）
      return { state: 'confirming', exit: false }
    case 'confirm':
      // 唯一退出放行点：必须已处于确认态；同时消费确认态，杜绝二次 exit
      return current === 'confirming'
        ? { state: 'idle', exit: true }
        : { state: 'idle', exit: false }
    case 'cancel':
    case 'reset':
      // 取消与强制复位口径一致：干净回到默认态，且绝不退出
      return { state: 'idle', exit: false }
  }
}
