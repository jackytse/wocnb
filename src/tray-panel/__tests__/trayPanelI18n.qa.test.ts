/**
 * QA 独立验证（ Edward ）：三语文案键与语义，防止 i18n 漏键导致裸键名。
 *
 * 面板与主窗口共用 src/i18n.ts 实例，fallbackLocale='en'；
 * 这里验证新增两键在三语中均存在、非空、无 vue-i18n 字面量污染。
 */
import { describe, expect, it } from 'vitest'
import en from '../../locales/en'
import zhCN from '../../locales/zh-CN'
import zhTW from '../../locales/zh-TW'

const bundles = { en, 'zh-CN': zhCN, 'zh-TW': zhTW } as const
const newKeys = ['loginRequired', 'goLogin'] as const

describe('QA：trayPanel 新增两键三语齐全', () => {
  it.each(Object.entries(bundles))('%s 两个新增键均为非空字符串', (_locale, bundle) => {
    for (const key of newKeys) {
      expect(typeof bundle.trayPanel[key]).toBe('string')
      expect(bundle.trayPanel[key].trim().length).toBeGreaterThan(0)
    }
  })

  it.each(Object.entries(bundles))('%s 无裸 @ / | 字面量或花括号残留', (_locale, bundle) => {
    for (const key of newKeys) {
      const text: string = bundle.trayPanel[key]
      expect(text).not.toMatch(/[|@]/)
      expect(text).not.toMatch(/\{|\}/)
    }
  })

  it('zh-CN 文案逐字命中用户诉求「登录后才能查看最近打开的项目」', () => {
    expect(zhCN.trayPanel.loginRequired).toBe('登录后才能查看最近打开的项目')
    expect(zhCN.trayPanel.goLogin).toBe('去登录')
  })

  it('en / zh-TW 语义对齐：分别是「登录后查看」与「登入后查看」', () => {
    expect(en.trayPanel.loginRequired).toMatch(/Log in to see/i)
    expect(zhTW.trayPanel.loginRequired).toContain('登入後才能查看')
    expect(zhTW.trayPanel.goLogin).toBe('前往登入')
  })

  it('新增键未破坏既有 trayPanel.empty（已登录无记录仍走原文案）', () => {
    for (const bundle of Object.values(bundles)) {
      expect(bundle.trayPanel.empty.trim().length).toBeGreaterThan(0)
    }
    expect(zhCN.trayPanel.empty).toBe('还没有打开过项目，去主窗口逛逛吧')
  })
})
