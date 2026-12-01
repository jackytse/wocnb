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

/**
 * 退出二次确认的三语文案守卫（QA 独立验证）。
 *
 * 面板通过 t('trayPanel.quitConfirm*') 渲染确认条；漏键会退化成裸键名，
 * 字面量 @ / | 会让 vue-i18n 抛 Invalid linked format（typecheck 不报）。
 */
const quitConfirmKeys = ['quitConfirm', 'quitConfirmYes', 'quitConfirmNo'] as const

describe('QA：trayPanel 退出二次确认三键三语齐全', () => {
  it.each(Object.entries(bundles))('%s 三个确认键均为非空字符串', (_locale, bundle) => {
    for (const key of quitConfirmKeys) {
      expect(typeof bundle.trayPanel[key]).toBe('string')
      expect(bundle.trayPanel[key].trim().length).toBeGreaterThan(0)
    }
  })

  it.each(Object.entries(bundles))('%s 无裸 @ / | 字面量或花括号残留', (_locale, bundle) => {
    for (const key of quitConfirmKeys) {
      const text: string = bundle.trayPanel[key]
      expect(text).not.toMatch(/[|@]/)
      expect(text).not.toMatch(/\{|\}/)
    }
  })

  it('zh-CN 三键逐字符合用户诉求与确认条交互', () => {
    expect(zhCN.trayPanel.quitConfirm).toBe('确认退出应用？')
    expect(zhCN.trayPanel.quitConfirmYes).toBe('确认退出')
    expect(zhCN.trayPanel.quitConfirmNo).toBe('取消')
  })

  it('en / zh-TW 语义对齐（含繁体「應用程式」用词）', () => {
    expect(en.trayPanel.quitConfirm).toBe('Quit app?')
    expect(en.trayPanel.quitConfirmYes).toBe('Quit')
    expect(en.trayPanel.quitConfirmNo).toBe('Cancel')
    expect(zhTW.trayPanel.quitConfirm).toBe('確認退出應用程式？')
    expect(zhTW.trayPanel.quitConfirmYes).toBe('確認退出')
    expect(zhTW.trayPanel.quitConfirmNo).toBe('取消')
  })

  it('既有 quit 文案仍在（默认态电源图标的 aria-label/title 不能丢）', () => {
    expect(en.trayPanel.quit).toBe('Quit app')
    expect(zhCN.trayPanel.quit).toBe('退出应用')
    expect(zhTW.trayPanel.quit).toBe('退出應用')
  })
})
