/**
 * QA 独立验收（严过关）：托盘弹窗「退出应用二次确认」反证测试。
 *
 * 与工程师自带的 quitConfirm.test.ts 不同，本文件刻意从「需求被破坏」的
 * 反向视角设卡：若实现退化成一键退出 / 取消也退出 / 连点二次退出 /
 * 复位后仍可退出 / 模板直绑 exit(0) / 模态抢焦点，本文件必须变红。
 *
 * vitest 环境为 node，不渲染组件；组件链路用两条互补路径覆盖：
 *   - 纯函数状态机穷举（行为层：所有 state × intent 组合）
 *   - import.meta.glob('?raw') 读 SFC 原文 + 正则断言（绑定层：谁调了 exit）
 * 用 ?raw 而非 node:fs：app tsconfig 不含 @types/node，浏览器侧测试不该为
 * 一条断言给全局开 node 类型（沿用 locales.test.ts 既有约定）。
 */
import { describe, expect, it } from 'vitest'
import en from '../../locales/en'
import zhCN from '../../locales/zh-CN'
import zhTW from '../../locales/zh-TW'
import {
  QUIT_CONFIRM_TIMEOUT_MS,
  reduceQuitIntent,
  type QuitConfirmState,
  type QuitIntent,
} from '../quitConfirm'

const STATES: QuitConfirmState[] = ['idle', 'confirming']
const INTENTS: QuitIntent[] = ['request', 'confirm', 'cancel', 'reset']

/**
 * 以状态机为唯一转移规则，模拟组件 applyQuitIntent 的连续交互序列。
 * exitCount 统计「放行退出」次数：正常链路必须恰好 0（取消/复位）或 1（确认）。
 */
function runSequence(sequence: QuitIntent[]): { state: QuitConfirmState, exitCount: number } {
  let state: QuitConfirmState = 'idle'
  let exitCount = 0
  for (const intent of sequence) {
    const transition = reduceQuitIntent(state, intent)
    state = transition.state
    if (transition.exit) {
      exitCount += 1
    }
  }
  return { state, exitCount }
}

/** 原始 SFC 文本（?raw 只给字符串，不触发 Vue 编译） */
const rawSources = import.meta.glob('../*.vue', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

function panelSource(): string {
  const entry = Object.entries(rawSources).find(([path]) => path.endsWith('TrayPanel.vue'))
  expect(entry, 'QA 前置：应能读到 TrayPanel.vue 原文').toBeDefined()
  return entry?.[1] ?? ''
}

function scriptOf(source: string): string {
  const script = /<script setup[^>]*>([\s\S]*?)<\/script>/.exec(source)?.[1] ?? ''
  expect(script.length, 'QA 前置：应能读到 <script setup> 块').toBeGreaterThan(0)
  return script
}

function templateOf(source: string): string {
  const template = /<template>([\s\S]*?)<\/template>/.exec(source)?.[1] ?? ''
  expect(template.length, 'QA 前置：应能读到 <template> 块').toBeGreaterThan(0)
  return template
}

/**
 * 去掉注释（含 JSDoc），只留「真会执行的代码」。
 * 源码注释里多次出现 `exit(0)` 与 `window.confirm` 作为说明，不去掉会造成
 * 假阳性；行内扫描保留字符串里的 `//`（如 'cnb://tray-panel-shown'）。
 */
function stripComments(source: string): string {
  const withoutBlocks = source.replace(/\/\*[\s\S]*?\*\//g, '')
  return withoutBlocks.split('\n').map((line) => {
    let quote = ''
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]
      if (quote) {
        if (ch === '\\') {
          i += 1
          continue
        }
        if (ch === quote) {
          quote = ''
        }
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch
        continue
      }
      if (ch === '/' && line[i + 1] === '/') {
        return line.slice(0, i)
      }
    }
    return line
  }).join('\n')
}

/** 取 marker 之后第一个 `{` 的平衡块，跳过字符串字面量里的括号 */
function blockAfter(source: string, marker: RegExp): string {
  const matched = marker.exec(source)
  if (!matched) {
    return ''
  }
  const open = source.indexOf('{', matched.index)
  if (open < 0) {
    return ''
  }
  let depth = 0
  let quote = ''
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) {
        quote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{') {
      depth += 1
    }
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return source.slice(open, i + 1)
      }
    }
  }
  return ''
}

describe('反证一：首次点击绝不退出（退化成一键退出则需求作废）', () => {
  it('idle + request 只进入 confirming，exit=false', () => {
    expect(reduceQuitIntent('idle', 'request')).toEqual({ state: 'confirming', exit: false })
  })

  it('电源按钮只绑 onQuit；onQuit 函数体无 exit 且只发 request', () => {
    const source = panelSource()
    const code = stripComments(scriptOf(source))
    expect(templateOf(source)).toMatch(/@click\s*=\s*["']onQuit["']/)
    const body = blockAfter(code, /function onQuit\(/)
    expect(body.length, 'QA 前置：应能定位 onQuit 函数体').toBeGreaterThan(0)
    expect(body).not.toMatch(/\bexit\s*\(/)
    expect(body).toMatch(/applyQuitIntent\(\s*['"]request['"]\s*\)/)
  })
})

describe('反证二：取消绝不退出', () => {
  it('confirming + cancel → idle 且 exit=false', () => {
    expect(reduceQuitIntent('confirming', 'cancel')).toEqual({ state: 'idle', exit: false })
  })

  it('取消后再收到 confirm 也不能退出（取消必须消费确认态）', () => {
    expect(runSequence(['request', 'cancel', 'confirm'])).toEqual({ state: 'idle', exitCount: 0 })
  })
})

describe('反证三：idle + confirm 必须被拒（防模板误改导致一键退出）', () => {
  it('idle + confirm → idle 且 exit=false', () => {
    expect(reduceQuitIntent('idle', 'confirm')).toEqual({ state: 'idle', exit: false })
  })

  it('跳过 request 直接 confirm，零退出', () => {
    expect(runSequence(['confirm'])).toEqual({ state: 'idle', exitCount: 0 })
  })
})

describe('反证四：连点确认只能退出一次', () => {
  it('confirm 消费确认态；第二次 confirm 因 current=idle 被拒', () => {
    const first = reduceQuitIntent('confirming', 'confirm')
    expect(first).toEqual({ state: 'idle', exit: true })
    expect(reduceQuitIntent(first.state, 'confirm')).toEqual({ state: 'idle', exit: false })
    expect(runSequence(['request', 'confirm', 'confirm', 'confirm'])).toEqual({ state: 'idle', exitCount: 1 })
  })
})

describe('反证五：reset 从任意态回 idle 且不退出', () => {
  it.each(STATES)('%s + reset → idle / exit=false', (state) => {
    expect(reduceQuitIntent(state, 'reset')).toEqual({ state: 'idle', exit: false })
  })

  it('确认态超时 / 面板重弹复位后，confirm 不再放行', () => {
    expect(runSequence(['request', 'reset', 'confirm'])).toEqual({ state: 'idle', exitCount: 0 })
  })

  it('超时常量为合理正向毫秒数，且组件确实把它用在定时器上', () => {
    expect(QUIT_CONFIRM_TIMEOUT_MS).toBeGreaterThanOrEqual(1000)
    expect(QUIT_CONFIRM_TIMEOUT_MS).toBeLessThanOrEqual(60_000)
    const code = stripComments(scriptOf(panelSource()))
    expect(blockAfter(code, /function applyQuitIntent\(/)).toContain('QUIT_CONFIRM_TIMEOUT_MS')
  })
})

describe('全组合穷举：2 状态 × 4 意图，exit=true 有且仅有一处', () => {
  it('八种组合逐条判定，唯一放行点是 confirming + confirm', () => {
    const transitions: string[] = []
    const exiting: string[] = []
    for (const state of STATES) {
      for (const intent of INTENTS) {
        const result = reduceQuitIntent(state, intent)
        expect(['idle', 'confirming']).toContain(result.state)
        expect(typeof result.exit).toBe('boolean')
        const label = `${state}+${intent}`
        transitions.push(label)
        if (result.exit) {
          exiting.push(label)
        }
      }
    }
    expect(transitions).toHaveLength(8)
    expect(new Set(transitions).size).toBe(8)
    expect(exiting).toEqual(['confirming+confirm'])
  })
})

describe('静态审查 TrayPanel.vue：绑定层红线', () => {
  it('① 模板无 button 直绑 exit(...)；确认/取消分别绑 onQuitConfirm / onQuitCancel', () => {
    const template = templateOf(panelSource())
    expect(template).not.toMatch(/@click\s*=\s*["'][^"']*\bexit\s*\(/)
    expect(template).toMatch(/@click\s*=\s*["']onQuit["']/)
    expect(template).toMatch(/@click\s*=\s*["']onQuitConfirm["']/)
    expect(template).toMatch(/@click\s*=\s*["']onQuitCancel["']/)
  })

  it('② 真代码中 exit(0) 全文件仅一处，且位于 onQuitConfirm 的 !transition.exit 守卫之后', () => {
    const code = stripComments(scriptOf(panelSource()))
    expect(code.match(/\bexit\s*\(\s*0\s*\)/g) ?? []).toHaveLength(1)
    const confirmBody = blockAfter(code, /async function onQuitConfirm\(/)
    expect(confirmBody.length, 'QA 前置：应能定位 onQuitConfirm 函数体').toBeGreaterThan(0)
    expect(confirmBody).toMatch(/\bexit\s*\(\s*0\s*\)/)
    const guardIndex = confirmBody.search(/if\s*\(\s*!\s*transition\.exit\s*\)/)
    const exitIndex = confirmBody.search(/\bexit\s*\(\s*0\s*\)/)
    expect(guardIndex).toBeGreaterThanOrEqual(0)
    expect(exitIndex).toBeGreaterThan(guardIndex)
    // 其它 handler 一律不得有 exit 旁路
    for (const name of [
      'onQuit', 'onQuitCancel', 'applyQuitIntent', 'clearQuitTimeout',
      'refresh', 'onCheckUpdate', 'onSettings', 'onGoLogin',
    ]) {
      expect(blockAfter(code, new RegExp(`function ${name}\\(`)), `${name} 不应调用 exit`).not.toMatch(/\bexit\s*\(/)
    }
  })

  it('③ 定时器在 confirm/cancel/reset（统一经 applyQuitIntent）与 unmount 都清', () => {
    const code = stripComments(scriptOf(panelSource()))
    const applyBody = blockAfter(code, /function applyQuitIntent\(/)
    expect(applyBody.length, 'QA 前置：应能定位 applyQuitIntent 函数体').toBeGreaterThan(0)
    expect(applyBody).toContain('clearQuitTimeout()')
    expect(applyBody).toMatch(/reduceQuitIntent\(quitState\.value,\s*intent\)/)
    expect(applyBody).toMatch(/setTimeout\([\s\S]*QUIT_CONFIRM_TIMEOUT_MS/)
    expect(applyBody).toMatch(/quitState\.value\s*=\s*['"]idle['"]/)
    expect(blockAfter(code, /function clearQuitTimeout\(/)).toContain('clearTimeout(quitTimeout)')
    expect(blockAfter(code, /onBeforeUnmount\(/)).toContain('clearQuitTimeout()')
    // 三个按钮 + 面板重弹(reset) 全部走状态机，不存在绕过状态机的旁路
    expect(blockAfter(code, /function onQuit\(/)).toMatch(/applyQuitIntent\(\s*['"]request['"]\s*\)/)
    expect(blockAfter(code, /async function onQuitConfirm\(/)).toMatch(/applyQuitIntent\(\s*['"]confirm['"]\s*\)/)
    expect(blockAfter(code, /function onQuitCancel\(/)).toMatch(/applyQuitIntent\(\s*['"]cancel['"]\s*\)/)
    expect(blockAfter(code, /function refresh\(/)).toMatch(/applyQuitIntent\(\s*['"]reset['"]\s*\)/)
  })

  it('④ 无 window.confirm / 模态弹窗；确认条就地 v-if 切换', () => {
    const source = panelSource()
    const code = stripComments(scriptOf(source))
    const template = templateOf(source)
    expect(code).not.toMatch(/\bwindow\s*\.\s*(confirm|alert|prompt)\s*\(/)
    expect(template).not.toMatch(/<UModal\b|<Modal\b|role\s*=\s*["']dialog["']/)
    expect(template).toMatch(/v-if\s*=\s*["']quitState\s*===\s*['"]confirming['"]/)
  })
})

describe('反证有效性自校验：变异体必须被本文件的静态断言抓住', () => {
  // 只在内存中改字符串，绝不落盘改业务源码；mutant !== 原文的断言保证
  // 变异确实发生，否则这些用例会变成"永远绿"的橡皮图章。
  it('变异 onQuit 直接 exit(0) → 函数体红线必须命中', () => {
    const code = stripComments(scriptOf(panelSource()))
    const mutant = code.replace(
      "function onQuit(): void {\n  applyQuitIntent('request')",
      "function onQuit(): void {\n  exit(0)\n  applyQuitIntent('request')",
    )
    expect(mutant).not.toBe(code)
    expect(blockAfter(mutant, /function onQuit\(/)).toMatch(/\bexit\s*\(/)
  })

  it('变异模板电源按钮直绑 exit(0) → @click 红线必须命中', () => {
    const template = templateOf(panelSource())
    const mutant = template.replace('@click="onQuit"', '@click="exit(0)"')
    expect(mutant).not.toBe(template)
    expect(mutant).toMatch(/@click\s*=\s*["'][^"']*\bexit\s*\(/)
  })

  it('变异去掉 !transition.exit 守卫 → 守卫先行断言必须命中', () => {
    const code = stripComments(scriptOf(panelSource()))
    const body = blockAfter(code, /async function onQuitConfirm\(/)
    const mutated = body.replace(/if\s*\(\s*!\s*transition\.exit\s*\)[\s\S]*?\n\s*\}/, '')
    expect(mutated).not.toBe(body)
    const exitIndex = mutated.search(/\bexit\s*\(\s*0\s*\)/)
    expect(exitIndex).toBeGreaterThanOrEqual(0)
    expect(mutated.slice(0, exitIndex)).not.toMatch(/if\s*\(\s*!\s*transition\.exit\s*\)/)
  })
})

describe('i18n 缺口补位（既有 trayPanelI18n.qa.test.ts 未覆盖的部分）', () => {
  const locales = [
    { name: 'en', messages: en },
    { name: 'zh-CN', messages: zhCN },
    { name: 'zh-TW', messages: zhTW },
  ] as const

  it('确认条三键确实被模板引用（防文案硬编码 / 键改名后守卫假绿）', () => {
    const template = templateOf(panelSource())
    for (const key of ['quitConfirm', 'quitConfirmYes', 'quitConfirmNo'] as const) {
      expect(template, `模板缺少 t('trayPanel.${key}')`).toContain(`t('trayPanel.${key}')`)
    }
  })

  it.each(locales)('$name 确认 / 取消文案可区分（避免误点即退出）', ({ messages }) => {
    const { quitConfirm, quitConfirmYes, quitConfirmNo } = messages.trayPanel
    expect(new Set([quitConfirm, quitConfirmYes, quitConfirmNo]).size).toBe(3)
    expect(quitConfirmYes.trim().length).toBeGreaterThan(0)
    expect(quitConfirmNo.trim().length).toBeGreaterThan(0)
  })

  it.each(locales)('$name 三键无 vue-i18n 字面量污染（复核既有守卫）', ({ messages }) => {
    for (const key of ['quitConfirm', 'quitConfirmYes', 'quitConfirmNo'] as const) {
      expect(messages.trayPanel[key]).not.toMatch(/[|@{}]/)
    }
  })
})
