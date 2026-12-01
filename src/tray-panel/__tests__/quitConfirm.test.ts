/**
 * 托盘面板「退出二次确认」状态机单测。
 *
 * 这是用户诉求的安全底线：未进入确认态绝不能退出。抽成纯函数后
 * 无需渲染组件（本机 vitest 环境为 node，不加载组件渲染栈）即可
 * 覆盖所有意图 × 状态组合，尤其是「confirm 直接打到 idle」的反例。
 */
import { describe, expect, it } from 'vitest'
import {
  QUIT_CONFIRM_TIMEOUT_MS,
  reduceQuitIntent,
  type QuitConfirmState,
  type QuitIntent,
} from '../quitConfirm'

describe('reduceQuitIntent（退出二次确认状态机）', () => {
  it('点击电源图标只进入确认态，绝不退出', () => {
    expect(reduceQuitIntent('idle', 'request')).toEqual({ state: 'confirming', exit: false })
  })

  it('confirm 只有在 confirming 态才放行退出，并消费确认态（防连点二次 exit）', () => {
    expect(reduceQuitIntent('confirming', 'confirm')).toEqual({ state: 'idle', exit: true })
    // 红线反证：确认态没打开就收到 confirm，一律不许退出
    expect(reduceQuitIntent('idle', 'confirm')).toEqual({ state: 'idle', exit: false })
  })

  it('cancel 与 reset 在任意状态都强制回到 idle 且绝不退出', () => {
    const states: QuitConfirmState[] = ['idle', 'confirming']
    const intents: QuitIntent[] = ['cancel', 'reset']
    for (const state of states) {
      for (const intent of intents) {
        expect(reduceQuitIntent(state, intent)).toEqual({ state: 'idle', exit: false })
      }
    }
  })

  it('重复 request 幂等：停留在确认态，且仍不退出', () => {
    expect(reduceQuitIntent('confirming', 'request')).toEqual({ state: 'confirming', exit: false })
  })

  it('全部意图组合中 exit=true 有且仅有 confirming + confirm 一处', () => {
    const states: QuitConfirmState[] = ['idle', 'confirming']
    const intents: QuitIntent[] = ['request', 'confirm', 'cancel', 'reset']
    const exiting: string[] = []
    for (const state of states) {
      for (const intent of intents) {
        if (reduceQuitIntent(state, intent).exit) {
          exiting.push(`${state}+${intent}`)
        }
      }
    }
    expect(exiting).toEqual(['confirming+confirm'])
  })

  it('确认态兜底超时为正向毫秒数（面板长期晾着自动退回）', () => {
    expect(QUIT_CONFIRM_TIMEOUT_MS).toBeGreaterThan(0)
    expect(Number.isFinite(QUIT_CONFIRM_TIMEOUT_MS)).toBe(true)
  })
})
