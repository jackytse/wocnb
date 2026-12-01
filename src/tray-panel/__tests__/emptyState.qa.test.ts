/**
 * QA 独立验证（ Edward ）：对 resolveEmptyState 的边界做反证与补测。
 *
 * 不修改业务源码；本文件只把「需求口径」钉成可执行断言，用来验证
 * 工程师的 emptyState.ts + 4 个用例是否真的覆盖了需求，尤其是
 * null（登录态未知）与 ''（明确未登录）不能被混为一谈。
 */
import { describe, expect, it } from 'vitest'
import { resolveEmptyState } from '../emptyState'

describe('QA：resolveEmptyState 三态边界与反证', () => {
  it('反证：真值判断（if username）会把 null 与空串混为一谈，真身没有', () => {
    // 若实现写成 `return username ? 'no-recents' : 'logged-out'`，
    // null 与 '' 同为 falsy，会被判成同一个状态 —— 这正是需求禁止的误报。
    const truthyVersion = (_repoCount: number, username: string | null) =>
      username ? 'no-recents' : 'logged-out'

    expect(truthyVersion(0, null)).toBe(truthyVersion(0, ''))
    // 真身必须把两者区分开：null 保守回退，'' 才报未登录
    expect(resolveEmptyState(0, null)).not.toBe(resolveEmptyState(0, ''))
    expect(resolveEmptyState(0, null)).toBe('no-recents')
    expect(resolveEmptyState(0, '')).toBe('logged-out')
  })

  it('上游 trim 后的纯空白用户名 → 明确未登录', () => {
    // Rust get_tray_auth 已 trim，前端 refresh() 又 trim 一次；
    // 真正进入判定函数的是 trim 结果，必须是空串而非 "   "。
    const rawFromRust = '  \t\n  '
    expect(resolveEmptyState(0, rawFromRust.trim())).toBe('logged-out')
  })

  it('未 trim 的纯空白走不到 logged-out（说明链路依赖上游 trim，不能省）', () => {
    // 记录当前真实行为：纯函数本身只认严格空串。
    // 这是「链路契约」而非缺陷 —— 只要 Rust 命令与 refresh() 的 trim 在位即可。
    expect(resolveEmptyState(0, '   ')).toBe('no-recents')
  })

  it('有数据时登录态完全不参与判定（列表优先，空态不盖内容）', () => {
    for (const count of [1, 2, 20, 1000]) {
      expect(resolveEmptyState(count, null)).toBe('none')
      expect(resolveEmptyState(count, '')).toBe('none')
      expect(resolveEmptyState(count, 'alice')).toBe('none')
    }
  })

  it('超长用户名（脏值）仍按「已登录但无记录」处理，不崩不误判', () => {
    const longName = `a${'x'.repeat(10000)}b`
    expect(resolveEmptyState(0, longName)).toBe('no-recents')
  })

  it('repoCount=0 是唯一的空态入口（负数不属真实数据，不展开断言）', () => {
    expect(resolveEmptyState(0, '')).toBe('logged-out')
    expect(resolveEmptyState(0, 'alice')).toBe('no-recents')
    expect(resolveEmptyState(0, null)).toBe('no-recents')
  })

  it('三种返回值集合封闭，调用方 loginRequired 只认 logged-out', () => {
    const cases = [
      resolveEmptyState(0, ''),
      resolveEmptyState(0, 'alice'),
      resolveEmptyState(0, null),
      resolveEmptyState(1, ''),
    ]
    expect(new Set(cases)).toEqual(new Set(['logged-out', 'no-recents', 'none']))
    expect(cases.filter(s => s === 'logged-out')).toHaveLength(1)
  })
})
