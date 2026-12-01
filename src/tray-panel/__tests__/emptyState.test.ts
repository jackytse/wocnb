/**
 * 托盘面板空态判定单测：锁住「未登录」与「已登录但无记录」的分流口径。
 *
 * 这是用户明确诉求的核心逻辑，抽成纯函数后无需渲染组件即可覆盖所有分支。
 * 组件本身（TrayPanel.vue）的 i18n 文案渲染 / 点击跳转仍由手工验证，
 * 原因见交付报告——项目当前 vitest 环境为 node，不加载组件渲染栈。
 */
import { describe, expect, it } from 'vitest'
import { resolveEmptyState } from '../emptyState'

describe('resolveEmptyState（托盘面板空态判定）', () => {
  it('有最近记录时不展示空态（登录态未知/未登录都不能盖掉真实列表）', () => {
    expect(resolveEmptyState(1, null)).toBe('none')
    expect(resolveEmptyState(3, '')).toBe('none')
    expect(resolveEmptyState(20, 'alice')).toBe('none')
  })

  it('明确未登录（槽位返回空串）→ 提示去登录', () => {
    expect(resolveEmptyState(0, '')).toBe('logged-out')
  })

  it('已登录（非空用户名）但无记录 → 沿用「无最近记录」空态', () => {
    expect(resolveEmptyState(0, 'alice')).toBe('no-recents')
  })

  it('登录态未知（null：读取中/读取失败）→ 保守走原有空态，不误报未登录', () => {
    expect(resolveEmptyState(0, null)).toBe('no-recents')
  })
})
