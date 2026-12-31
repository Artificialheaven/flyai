import vm from 'node:vm'
import { deflateSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import type { Message } from '../chat/types.js'
import type { StAuthorPayload } from '../flyai/types.js'
import ST_CORE_SOURCE from './compat/stCore.js?raw'
import {
  AUTHOR_MSG_WRITE_RESULT,
  DAL_PHONE_RUNTIME_SOURCE,
  adaptAuthorSource,
  adaptHtmlScripts,
  authorRuntimeMessages,
  buildAuthorDoc,
  storyUidMapFromScripts,
  type AuthorRuntimeMessage,
} from './authorRuntime.js'

const AUTHOR: StAuthorPayload = {
  enabled: true,
  scripts: [
    {
      id: 'yzdj-main',
      name: '御主地界',
      content:
        "const P = 'https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate@abc/artifact/bundle.js';" +
        "const Z = 'https://cdn.jsdelivr.net/gh/StageDog/tavern_resource@abc/dist/util/mvu_zod.js';" +
        'window.__YZDJ_STATE__ = { ok: true };',
    },
  ],
  character: { name: '御主地界', description: '[[YZDJ-RULES v1]]', avatar: '' },
}

const message = (overrides: Record<string, unknown>): Message =>
  overrides as unknown as Message

describe('adaptAuthorSource', () => {
  it('改写 window.top / window.parent 的跨源访问', () => {
    const source =
      "window.top.addEventListener('message', fn);" +
      "window.parent.SillyTavern.getContext();" +
      'self?.["top"].document;'
    const out = adaptAuthorSource(source)
    expect(out).toContain('window.__FLYAI_HOST__.addEventListener')
    expect(out).toContain('window.__FLYAI_HOST__.SillyTavern')
    expect(out).toContain('window.__FLYAI_HOST__.document')
    expect(out).not.toContain('window.top')
    expect(out).not.toContain('window.parent')
  })

  it('裸 top / parent 也改写，但不动字符串与注释', () => {
    const source =
      "top.addEventListener('message', fn); // window.top in comment\n" +
      "const s = 'window.top'; parent.document;"
    const out = adaptAuthorSource(source)
    expect(out).toContain('window.__FLYAI_HOST__.addEventListener')
    expect(out).toContain('// window.top in comment')
    expect(out).toContain("'window.top'")
    expect(out).toContain('window.__FLYAI_HOST__.document')
  })

  it('脚本自己声明了 top/parent 时不改写裸标识符', () => {
    const source = 'const top = 1; top.addEventListener;'
    expect(adaptAuthorSource(source)).toBe(source)
  })

  it('逗号声明里的 top 被字符串切到另一片时也不改写', () => {
    const source =
      "const a = 1, top = el('div', 'x');\n" +
      "top.appendChild(el('span', 'y'));\n" +
      'window.top.document;'
    const out = adaptAuthorSource(source)
    expect(out).toContain("top.appendChild(el('span', 'y'))")
    expect(out).toContain('window.__FLYAI_HOST__.document')
  })
})

describe('adaptHtmlScripts', () => {
  it('只改写内联脚本，保留 src 引用与其它 HTML', () => {
    const html =
      '<div>window.top</div><script src="https://x/a.js"></script>' +
      "<script>window.top.addEventListener('message', fn)</script>"
    const out = adaptHtmlScripts(html)
    expect(out).toContain('<div>window.top</div>')
    expect(out).toContain('src="https://x/a.js"')
    expect(out).toContain('window.__FLYAI_HOST__.addEventListener')
    expect(out).not.toContain('window.top.addEventListener')
  })
})

describe('authorRuntimeMessages', () => {
  it('只保留 user/assistant 文本与变量快照', () => {
    const messages = authorRuntimeMessages([
      message({ role: 'user', content: '<b>你好</b>', statData: { a: 1 } }),
      message({
        role: 'assistant',
        blocks: [
          { type: 'text', text: '第一段' },
          { type: 'thinking', text: '思考' },
          { type: 'text', text: '第二段' },
        ],
        statData: { b: 2 },
      }),
      message({ role: 'tombstone' }),
    ])
    expect(messages.map((item) => item.role)).toEqual(['user', 'assistant'])
    expect(messages[0].text).toBe('<b>你好</b>')
    expect(messages[1].text).toBe('第一段第二段')
    expect(messages[1].statData).toEqual({ b: 2 })
  })
})

describe('buildAuthorDoc', () => {
  it('没有脚本时返回空串', () => {
    expect(
      buildAuthorDoc({
        html: '<div data-yzdj></div>',
        author: { enabled: true, scripts: [] },
        messages: [],
      })
    ).toBe('')
  })

  it('把面板与消息镜像放进同一个文档，并注入 shim / 脚本', () => {
    const doc = buildAuthorDoc({
      html: '<div data-yzdj><div class="yzdj-boot">未启动</div></div>',
      author: AUTHOR,
      messages: [
        { role: 'user', text: 'hi <script>alert(1)</script>' },
        { role: 'assistant', text: '世界开始' },
      ],
      variables: { 世界: { 天数: 1 } },
      character: AUTHOR.character,
    })
    expect(doc).toContain('id="chat"')
    expect(doc).toContain('mesid="0"')
    expect(doc).toContain('mesid="1"')
    expect(doc).toContain('hi &lt;script&gt;alert(1)&lt;/script&gt;')
    // 面板根挂在最后一条消息里（正文之后）
    expect(doc.indexOf('世界开始')).toBeLessThan(doc.lastIndexOf('data-yzdj'))
    expect(doc).toContain('class="yzdj-boot"')
    expect(doc).toContain('window.SillyTavern')
    expect(doc).toContain('window.Mvu')
    expect(doc).toContain('window.tavern_events')
    expect(doc).toContain('registerMvuSchema')
    expect(doc).toContain('window.__YZDJ_STATE__')
    expect(doc).toContain('window._ = __lodashVendor')
    expect(doc).toContain('Content-Security-Policy')
    expect(doc).toContain("connect-src 'none'")
    expect(doc).toContain('data:text/javascript')
  })

  it('脚本里的 </script> 不会截断文档', () => {
    const doc = buildAuthorDoc({
      html: '<div data-yzdj></div>',
      author: {
        ...AUTHOR,
        scripts: [{ id: 's', name: 's', content: 'window.x = "</script>"' }],
      },
      messages: [{ role: 'assistant', text: 'hi' }],
    })
    expect(doc).toContain('<\\/script>')
  })

  it('生成的兼容层是可解析的 JavaScript', () => {
    const doc = buildAuthorDoc({
      html: '<div data-yzdj></div>',
      author: AUTHOR,
      messages: [{ role: 'assistant', text: 'hi' }],
    })
    const scripts = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
      (match) => match[1]
    )
    const shim = scripts.find((source) => source.includes('window.triggerSlash'))
    expect(shim).toBeTruthy()
    expect(() => new Function(shim as string)).not.toThrow()
  })

  it('注入 ST 原生宿主面、EJS 与 import map', () => {
    const doc = buildAuthorDoc({
      html: '<div data-yzdj></div>',
      author: AUTHOR,
      messages: [{ role: 'assistant', text: 'hi' }],
    })
    expect(doc).toContain('__FLYAI_ST_NATIVE__')
    expect(doc).toContain('window.EjsTemplate')
    expect(doc).toContain('"null/script.js"')
    expect(doc).toContain('"null/scripts/world-info.js"')
    expect(doc).toContain('"null/scripts/openai.js"')
    // 原生宿主可用时不安装卡特定覆盖，保留回退路径。
    expect(doc).toContain('window.__FLYAI_NATIVE_HOST__ && window.DALPhoneRuntime')
    const scripts = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
      (match) => match[1]
    )
    const snapshot = scripts.find((source) => source.includes('__FLYAI_ST_NATIVE__'))
    const ejs = scripts.find((source) => source.includes('window.EjsTemplate'))
    expect(snapshot).toBeTruthy()
    expect(ejs).toBeTruthy()
    expect(() => new Function(snapshot as string)).not.toThrow()
    expect(() => new Function(ejs as string)).not.toThrow()
  })

  it('$(fn) 的 ready 回调同步执行（变量结构注册早于 MVU ready 事件）', () => {
    const doc = buildAuthorDoc({
      html: '<div data-yzdj></div>',
      author: AUTHOR,
      messages: [{ role: 'assistant', text: 'hi' }],
    })
    const shim = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((match) => match[1])
      .find((source) => source.includes('window.triggerSlash'))
    expect(shim).toBeTruthy()
    expect(shim).toContain('args[0](target)')
    expect(shim).toContain('new Proxy(jq')
  })

  it('retrieveDisplayedMessage 返回镜像楼层的 jQuery 实例', () => {
    const doc = buildAuthorDoc({
      html: '<div data-yzdj></div>',
      author: AUTHOR,
      messages: [{ role: 'assistant', text: '[[开场白]]' }],
    })
    const shim = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((match) => match[1])
      .find((source) => source.includes('window.triggerSlash'))
    expect(shim).toBeTruthy()
    // 上游语义是「已渲染 DOM 的 jQuery 实例」；卡内开场白脚本直接 .html()
    // 替换占位符，返回字符串会抛 TypeError。
    expect(shim).toContain('.mes[mesid="')
    expect(shim).toContain('.mes_text')
    expect(shim).toContain('typeof window.$ === \'function\' ? window.$(el) : el')
    // 镜像里没有对应楼层时仍返回可 .html() 的节点，而不是字符串。
    expect(shim).toContain("el.textContent = list.length ? String(list[0].message || '') : ''")
    expect(() => new Function(shim as string)).not.toThrow()
  })

  it('注入 TavernHelper / context 扩展 / locks / 静默生成桥', () => {
    const doc = buildAuthorDoc({
      html: '<div data-yzdj></div>',
      author: AUTHOR,
      messages: [{ role: 'assistant', text: 'hi' }],
      sessionId: 'sid-1',
      userName: '玩家甲',
      canWrite: true,
    })
    expect(doc).toContain('window.TavernHelper')
    expect(doc).toContain('getChatHistoryDetail')
    expect(doc).toContain('replaceVariables')
    expect(doc).toContain('injectPrompts')
    expect(doc).toContain('chatId: CHAT_ID')
    expect(doc).toContain('name1: USER_NAME')
    expect(doc).toContain('getRequestHeaders')
    expect(doc).toContain('loadWorldInfo')
    expect(doc).toContain('saveWorldInfo')
    expect(doc).toContain('navigator.locks')
    expect(doc).toContain('DALPhoneMainline')
    expect(doc).toContain('__flyaiGenerate')
    expect(doc).toContain('/api/backends/chat-completions/generate')
    expect(doc).toContain('sid-1')
    expect(doc).toContain('玩家甲')
  })

  it('把 MVU / mvu_zod 的 CDN import 映射到本地 shim', () => {
    const doc = buildAuthorDoc({
      html: '<div data-yzdj></div>',
      author: AUTHOR,
      messages: [{ role: 'assistant', text: 'hi' }],
    })
    expect(doc).toContain('importmap')
    expect(doc).toContain('MagVarUpdate')
    expect(doc).toContain('mvu_zod.js')
    // data: 模块里导出宿主全局（URL 编码后出现在 importmap）
    expect(doc).toContain(encodeURIComponent('export const Mvu = globalThis.Mvu'))
    expect(doc).toContain(encodeURIComponent('globalThis.registerMvuSchema'))
  })

  it('还支持拼接式 URL（CDN 前缀 + SHA 常量 + 固定路径）', () => {
    const sha = '61010dab47bc3a08a1b626320bf7fc8c9573eca4'
    const zodSha = 'dee97e8c3e24e1e75efe21141743e4b5c0af776e'
    const doc = buildAuthorDoc({
      html: '<div data-yzdj></div>',
      author: {
        ...AUTHOR,
        scripts: [{
          id: 'concat',
          name: 'concat',
          content:
            `const MVU_SHA = '${sha}';\n` +
            "const MVU_PATH = 'MagicalAstrogy/MagVarUpdate@' + MVU_SHA + '/artifact/bundle.js';\n" +
            "const urls = ['https://cdn.jsdelivr.net/gh/' + MVU_PATH];\n" +
            `const SHA = '${zodSha}';\n` +
            "const P = 'StageDog/tavern_resource@' + SHA + '/dist/util/mvu_zod.js';\n" +
            "urls.push('https://cdn.jsdelivr.net/gh/' + P);",
        }],
      },
      messages: [{ role: 'assistant', text: 'hi' }],
    })
    expect(doc).toContain(
      `https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate@${sha}/artifact/bundle.js`
    )
    expect(doc).toContain(
      `https://cdn.jsdelivr.net/gh/StageDog/tavern_resource@${zodSha}/dist/util/mvu_zod.js`
    )
  })
})

type PhoneRuntimeLike = {
  prepareFromHost: (args: unknown) => Promise<{ messages: Array<{ role: string; content: string }> }>
  sendPrepared: (prepared: unknown, options: unknown) => Promise<unknown>
  responseText: (value: unknown) => string
  capabilities: { source?: string }
}

const loadPhoneRuntime = () => {
  const sandbox: Record<string, unknown> = {}
  sandbox.window = sandbox
  const context = vm.createContext(sandbox)
  vm.runInContext(DAL_PHONE_RUNTIME_SOURCE, context)
  return sandbox as {
    DALPhoneRuntime: PhoneRuntimeLike
    __flyaiGenerate?: (purpose: string, options: unknown) => Promise<string>
  }
}

describe('DALPhoneRuntime 兼容实现', () => {
  it('按手机预设顺序拼提示，并通过作者模型桥生成', async () => {
    const sandbox = loadPhoneRuntime()
    const calls: Array<{ purpose: string; messages: Array<{ role: string; content: string }> }> = []
    sandbox.__flyaiGenerate = (purpose, options) => {
      calls.push({
        purpose,
        messages: (options as { messages: Array<{ role: string; content: string }> }).messages,
      })
      return Promise.resolve('你好，我在。')
    }
    const runtime = sandbox.DALPhoneRuntime
    expect(runtime.capabilities.source).toBe('flyai-author-bridge')
    const prepared = await runtime.prepareFromHost({
      preset: {
        prompts: [
          { id: 'main', enabled: true, role: 'system', content: '你是 {{char}}，和 {{user}} 聊天。' },
          { id: 'charDescription', enabled: true, role: 'system', source: 'charDescription' },
          { id: 'chatHistory', enabled: true, role: 'system', source: 'chatHistory' },
          { id: 'replyProtocol', enabled: true, role: 'system', content: '格式 <dal_phone_reply>' },
        ],
      },
      contact: { name: '十香', userName: '玩家', description: '十香资料' },
      mainline: [],
      phoneMessages: [{ role: 'user', content: '在吗' }],
      currentInput: '吃了吗',
    })
    expect(prepared.messages.map((m) => m.content)).toEqual([
      '你是 十香，和 玩家 聊天。',
      '十香资料',
      '在吗',
      '吃了吗',
      '格式 <dal_phone_reply>',
    ])
    const raw = await runtime.sendPrepared(prepared, {})
    expect(calls).toHaveLength(1)
    expect(calls[0].purpose).toBe('phone')
    expect(calls[0].messages).toHaveLength(5)
    expect(runtime.responseText(raw)).toBe(
      '<dal_phone_reply><msg>你好，我在。</msg></dal_phone_reply>'
    )
  })

  it('模型已返回 dal_phone_reply 时不再重复包裹', async () => {
    const sandbox = loadPhoneRuntime()
    sandbox.__flyaiGenerate = () =>
      Promise.resolve('<dal_phone_reply><msg>好</msg></dal_phone_reply>')
    const runtime = sandbox.DALPhoneRuntime
    const prepared = await runtime.prepareFromHost({
      preset: null,
      contact: { name: '十香', userName: '玩家' },
      phoneMessages: [],
      currentInput: '在吗',
    })
    const raw = await runtime.sendPrepared(prepared, {})
    expect(runtime.responseText(raw)).toBe(
      '<dal_phone_reply><msg>好</msg></dal_phone_reply>'
    )
  })
})

describe('卡内剧情目录 → 世界书 uid 映射', () => {
  const catalogScript = () => {
    // 目录体积要超过解码阈值；用伪随机字符填充，deflate 压不小
    let seed = 20261123
    let pad = ''
    for (let index = 0; index < 6000; index += 1) {
      seed = (seed * 1103515245 + 12345) % 2147483648
      pad += String.fromCharCode(33 + (seed % 94))
    }
    const catalog = {
      OWNED_PLOT_UIDS: [0, 1, 7],
      pad,
      INNER_GRAPHS: {
        main: {
          nodes: [
            { uid: 0, entryComment: '[剧情] 前史1' },
            { uid: 1, entryComment: '[剧情] 前史2' },
            { uid: 7, entryComment: '[剧情] 第1卷' },
          ],
        },
      },
    }
    const packed = deflateSync(
      new TextEncoder().encode(JSON.stringify(catalog))
    )
    let binary = ''
    packed.forEach((byte) => {
      binary += String.fromCharCode(byte)
    })
    return (
      'var meta = { OWNED_PLOT_UIDS: [] };\n' +
      'var packed = atob("' + btoa(binary) + '");'
    )
  }

  it('从 base64+deflate 脚本目录还原标题与 uid', () => {
    const map = storyUidMapFromScripts([{ content: catalogScript() }])
    expect(map).not.toBeNull()
    expect(map?.byTitle['[剧情] 前史1']).toBe(0)
    expect(map?.byTitle['[剧情] 第1卷']).toBe(7)
    expect(map?.owned).toEqual([0, 1, 7])
    // 没有目录的普通脚本不做处理
    expect(storyUidMapFromScripts([{ content: 'console.log(1)' }])).toBeNull()
  })

  it('buildAuthorDoc 把映射注入内嵌运行时', () => {
    const doc = buildAuthorDoc({
      html: '<div data-test></div>',
      author: {
        enabled: true,
        scripts: [
          { id: 'story', name: '剧情', content: catalogScript() },
        ],
        character: { name: '约会大作战', description: '', avatar: '' },
      },
      messages: [{ role: 'assistant', text: 'hi' }],
    })
    expect(doc).toContain('STORY_UID_MAP')
    expect(doc).toContain('[剧情] 前史1')
    const scripts = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
      (match) => match[1]
    )
    const shim = scripts.find((source) => source.includes('STORY_UID_MAP'))
    expect(shim).toBeTruthy()
    expect(() => new Function(shim as string)).not.toThrow()
  })
})

type ShimPosted = Record<string, unknown>

const makeAuthorSandbox = (options?: {
  messages?: AuthorRuntimeMessage[]
  variables?: Record<string, unknown>
  globalVariables?: Record<string, unknown>
}) => {
  const messages: AuthorRuntimeMessage[] = options?.messages ?? [
    { id: 'm1', role: 'user', text: 'hi', statData: { hp: 1 } },
    { id: 'm2', role: 'assistant', text: 'yo', statData: { hp: 2 }, displayData: { d: 9 } },
  ]
  const doc = buildAuthorDoc({
    html: '<div data-test></div>',
    author: {
      enabled: true,
      scripts: [{ id: 's', name: 's', content: 'window.__card_loaded = true;' }],
      character: { name: '角色甲', description: '', avatar: '' },
    },
    messages,
    variables: options?.variables ?? { hp: 5 },
    globalVariables: options?.globalVariables ?? { g: 1, hp: 10 },
    sessionId: 'sid-1',
    chatId: 'sid-1',
    userName: '玩家',
    canWrite: true,
    canAct: true,
  })
  const scripts = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
  const shim = scripts.find((source) => source.includes('window.triggerSlash'))
  expect(shim).toBeTruthy()

  const posted: ShimPosted[] = []
  const warnings: unknown[][] = []
  const host = {
    postMessage: (message: ShimPosted) => {
      posted.push(message)
    },
  }
  const listeners: Record<string, Array<(event: Record<string, unknown>) => void>> = {}
  const makeElement = (tag: string) => {
    const handlers: Record<string, Array<(event: Record<string, unknown>) => void>> = {}
    const element: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      id: '',
      type: '',
      value: '',
      textContent: '',
      tabIndex: 0,
      style: { cssText: '' },
      className: '',
      isConnected: false,
      children: [] as unknown[],
      setAttribute: () => undefined,
      appendChild: (child: Record<string, unknown> | undefined) => {
        if (child) {
          child.isConnected = true
          ;(element.children as unknown[]).push(child)
        }
      },
      addEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => {
        handlers[type] = handlers[type] || []
        handlers[type].push(fn)
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ height: 10 }),
      closest: () => null,
      focus: () => undefined,
      click: () => undefined,
    }
    return element
  }
  const body = makeElement('body')
  body.scrollHeight = 10
  const document = {
    readyState: 'loading',
    body,
    documentElement: { scrollHeight: 10 },
    createElement: (tag: string) => makeElement(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => undefined,
  }
  const sandbox: Record<string, unknown> = {
    console: {
      error: () => undefined,
      log: () => undefined,
      warn: (...args: unknown[]) => warnings.push(args),
    },
    document,
    parent: host,
    top: host,
    navigator: {},
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    setInterval: () => 1,
    clearInterval: () => undefined,
    addEventListener: (
      type: string,
      fn: (event: Record<string, unknown>) => void
    ) => {
      listeners[type] = listeners[type] || []
      listeners[type].push(fn)
    },
    removeEventListener: () => undefined,
    Response,
    Headers,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    atob,
    btoa,
  }
  sandbox.window = sandbox
  const context = vm.createContext(sandbox)
  vm.runInContext(ST_CORE_SOURCE, context)
  vm.runInContext(shim as string, context)

  const emitMessage = (data: Record<string, unknown>) => {
    for (const fn of listeners.message || []) {
      fn({ data, source: host })
    }
  }
  const fireLoad = () => {
    for (const fn of listeners.load || []) {
      fn({})
    }
  }
  const replyWrite = (id: unknown, payload: Record<string, unknown> = { ok: true }) => {
    emitMessage({ type: AUTHOR_MSG_WRITE_RESULT, id, ...payload })
  }
  return { sandbox, posted, warnings, messages, emitMessage, fireLoad, replyWrite }
}

type MvuLike = {
  events: Record<string, string>
  getMvuData: (option?: Record<string, unknown>) => Record<string, unknown>
  replaceMvuData: (value: unknown, option?: Record<string, unknown>) => Promise<unknown>
  parseMessage: (message: unknown, oldData?: unknown) => Record<string, unknown>
  invokeExtraModelWithStrategy: (options: unknown) => Promise<unknown>
  isDuringExtraAnalysis: () => boolean
}

describe('作者运行时 MVU / 变量兼容层', () => {
  it('生成结束推送新变量与消息时补齐 MVU 事件链', () => {
    const sb = makeAuthorSandbox()
    sb.fireLoad()
    const order: string[] = []
    const seen: Record<string, unknown[]> = {}
    const eventOn = sb.sandbox.eventOn as (
      event: string,
      fn: (...args: unknown[]) => void
    ) => unknown
    for (const name of [
      'mag_variable_update_started',
      'mag_command_parsed',
      'mag_before_message_update',
      'mag_variable_updated',
      'mag_variable_update_ended',
    ]) {
      eventOn(name, (...args) => {
        order.push(name)
        seen[name] = args
      })
    }
    sb.emitMessage({
      type: 'flyai-author-vars',
      variables: {
        stat_data: { hp: 9 },
        display_data: { hp: '5->9 ' },
        delta_data: { hp: '5->9 ' },
        initialized_lorebooks: {},
      },
      messages: [
        { id: 'm1', role: 'user', text: 'hi' },
        { id: 'm2', role: 'assistant', text: 'yo' },
        {
          id: 'm3',
          role: 'assistant',
          text: "回复\n<UpdateVariable>_.set('stat_data.hp', 9);</UpdateVariable>",
        },
      ],
    })
    expect(order).toEqual([
      'mag_variable_update_started',
      'mag_command_parsed',
      'mag_before_message_update',
      'mag_variable_updated',
      'mag_variable_update_ended',
    ])
    const commands = seen.mag_command_parsed[1] as Array<{ name?: string }>
    expect(Array.isArray(commands)).toBe(true)
    expect(commands[0]?.name).toBe('set')
    const context = seen.mag_before_message_update[0] as Record<string, unknown>
    expect(context.message_id).toBe(2)
    expect(String(context.message_content)).toContain('<UpdateVariable>')
    expect((context.variables as { stat_data?: unknown }).stat_data).toMatchObject({
      hp: 9,
    })
  })
  it('Mvu 事件常量对齐上游历史拼写，并在加载时派发初始化事件', () => {
    const sb = makeAuthorSandbox()
    const init: unknown[] = []
    const legacy: unknown[] = []
    const eventOn = sb.sandbox.eventOn as (
      event: string,
      fn: (...args: unknown[]) => void
    ) => unknown
    eventOn('mag_variable_initiailized', (...args) => init.push(args))
    eventOn('mag_variable_initialized', (...args) => legacy.push(args))
    sb.fireLoad()
    const mvu = sb.sandbox.Mvu as MvuLike
    expect(mvu.events.VARIABLE_INITIALIZED).toBe('mag_variable_initiailized')
    expect(mvu.events.VARIABLE_UPDATE_STARTED).toBe('mag_variable_update_started')
    expect(mvu.events.COMMAND_PARSED).toBe('mag_command_parsed')
    expect(mvu.events.VARIABLE_UPDATE_ENDED).toBe('mag_variable_update_ended')
    expect(mvu.events.BEFORE_MESSAGE_UPDATE).toBe('mag_before_message_update')
    expect(init).toHaveLength(1)
    expect(legacy).toHaveLength(1)
    const first = init[0] as [Record<string, unknown>]
    expect(first[0]).toMatchObject({
      stat_data: { hp: 5 },
      display_data: {},
      delta_data: {},
      initialized_lorebooks: {},
    })
  })

  it('getMvuData 支持负数楼层与作用域，越界返回空对象而不是 chat', () => {
    const sb = makeAuthorSandbox({
      messages: [
        { id: 'm1', role: 'user', text: 'a', statData: { hp: 1 } },
        {
          id: 'm2',
          role: 'assistant',
          text: 'b',
          statData: { hp: 2 },
          displayData: { 状态: '旧' },
        },
        { id: 'm3', role: 'assistant', text: 'c', statData: { hp: 3 } },
      ],
      variables: { hp: 5 },
      globalVariables: { g: 1 },
    })
    const mvu = sb.sandbox.Mvu as MvuLike
    expect(mvu.getMvuData({ type: 'message', message_id: -1 }).stat_data).toEqual({ hp: 3 })
    expect(mvu.getMvuData({ type: 'message', message_id: -2 }).stat_data).toEqual({ hp: 2 })
    expect(
      (mvu.getMvuData({ type: 'message', message_id: -2 }).display_data as Record<string, unknown>)
        .状态
    ).toBe('旧')
    expect(mvu.getMvuData({ type: 'message', message_id: 'latest' }).stat_data).toEqual({
      hp: 3,
    })
    // 越界：空信封，不回退到 chat
    const overflow = mvu.getMvuData({ type: 'message', message_id: 99 })
    expect(overflow.stat_data).toEqual({})
    expect(mvu.getMvuData({ type: 'message', message_id: -99 }).stat_data).toEqual({})
    expect(mvu.getMvuData({ type: 'chat' }).stat_data).toEqual({ hp: 5 })
    expect(mvu.getMvuData({ type: 'chat' }).initialized_lorebooks).toEqual({})
    expect(mvu.getMvuData({ type: 'global' }).stat_data).toEqual({ g: 1 })
    expect(mvu.getMvuData({ type: 'character' }).stat_data).toEqual({})
  })

  it('消息级 replaceMvuData 走 MSG_WRITE scope=message 并等待宿主回执', async () => {
    const sb = makeAuthorSandbox()
    const mvu = sb.sandbox.Mvu as MvuLike
    const ended: unknown[][] = []
    const beforeUpdates: unknown[][] = []
    const eventOn = sb.sandbox.eventOn as (
      event: string,
      fn: (...args: unknown[]) => void
    ) => unknown
    eventOn('mag_variable_update_ended', (...args) => ended.push(args))
    eventOn('mag_before_message_update', (...args) => beforeUpdates.push(args))

    const pending = mvu.replaceMvuData(
      { stat_data: { hp: 42 }, display_data: { 提示: '新' } },
      { type: 'message', message_id: -1 }
    )
    const write = sb.posted.find((item) => item.type === 'flyai-author-write')
    expect(write).toBeTruthy()
    expect(write?.scope).toBe('message')
    expect(write?.messageId).toBe(1)
    expect(write?.message_backend_id).toBe('m2')
    expect(write?.stat_data).toEqual({ hp: 42 })
    expect(write?.data).toMatchObject({
      stat_data: { hp: 42 },
      display_data: { 提示: '新' },
    })
    expect(beforeUpdates).toHaveLength(1)
    // 宿主回执前 Promise 保持 pending
    let settled = false
    void pending.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    await Promise.resolve()
    expect(settled).toBe(false)

    sb.replyWrite(write?.id, { ok: true })
    await expect(pending).resolves.toBeUndefined()
    expect(mvu.getMvuData({ type: 'message', message_id: -1 }).stat_data).toEqual({ hp: 42 })
    expect(
      (mvu.getMvuData({ type: 'message', message_id: -1 }).display_data as Record<string, unknown>)
        .提示
    ).toBe('新')
    expect(ended).toHaveLength(1)
    expect(ended[0][0]).toMatchObject({ stat_data: { hp: 42 } })
    expect((ended[0][1] as Record<string, unknown>).stat_data).toEqual({ hp: 2 })

    // 宿主失败回执：reject 并回滚本地乐观状态
    const failing = mvu.replaceMvuData(
      { stat_data: { hp: 99 } },
      { type: 'message', message_id: -1 }
    )
    const write2 = sb.posted.filter((item) => item.type === 'flyai-author-write').at(-1)
    sb.replyWrite(write2?.id, { ok: false, error: 'boom' })
    await expect(failing).rejects.toThrow('boom')
    expect(mvu.getMvuData({ type: 'message', message_id: -1 }).stat_data).toEqual({ hp: 42 })
  })

  it('parseMessage 解析 JSONPatch 与 _.set/_.add/_.assign/_.remove', () => {
    const sb = makeAuthorSandbox()
    const mvu = sb.sandbox.Mvu as MvuLike
    const parsed: unknown[][] = []
    const eventOn = sb.sandbox.eventOn as (
      event: string,
      fn: (...args: unknown[]) => void
    ) => unknown
    eventOn('mag_command_parsed', (...args) => parsed.push(args))
    const old = {
      stat_data: { hp: 1, items: ['a'], oldKey: 1, nested: { keep: 1, drop: 2 } },
      display_data: {},
      delta_data: {},
      initialized_lorebooks: {},
    }
    const next = mvu.parseMessage(
      '<JSONPatch>[{"op":"replace","path":"/stat_data/hp","value":3}]</JSONPatch>' +
        "\n_.set('nested.added', 7)" +
        "\n_.add('items', 'b')" +
        "\n_.assign('nested', { merged: true })" +
        "\n_.remove('oldKey')",
      old
    )
    expect(next.stat_data).toEqual({
      hp: 3,
      items: ['a', 'b'],
      nested: { keep: 1, drop: 2, added: 7, merged: true },
    })
    expect((old as { stat_data: Record<string, unknown> }).stat_data.hp).toBe(1)
    expect(parsed).toHaveLength(1)
    expect(parsed[0][2]).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'set' })])
    )
  })

  it('registerMvuSchema 用 safeParse 规范化 stat_data，失败保留原值并 warn', () => {
    const sb = makeAuthorSandbox()
    const register = sb.sandbox.registerMvuSchema as (schema: unknown) => boolean
    expect(
      register({
        safeParse: (value: Record<string, unknown>) => ({
          success: true,
          data: { ...value, normalized: true },
        }),
      })
    ).toBe(true)
    const mvu = sb.sandbox.Mvu as MvuLike
    expect(mvu.getMvuData({ type: 'chat' }).stat_data).toEqual({ hp: 5, normalized: true })
    expect(
      register({
        safeParse: () => ({ success: false, error: 'bad' }),
      })
    ).toBe(true)
    expect(mvu.getMvuData({ type: 'chat' }).stat_data).toEqual({ hp: 5, normalized: true })
    expect(sb.warnings.length).toBeGreaterThan(0)
  })

  it('getVariables 区分 global/chat/message 作用域，getAllVariables 按层合并', async () => {
    const sb = makeAuthorSandbox({
      messages: [
        { id: 'm1', role: 'user', text: 'a', statData: { m1: 1, hp: 3 } },
        { id: 'm2', role: 'assistant', text: 'b', statData: { m2: 2, hp: 4 } },
      ],
      variables: { hp: 5, chatOnly: 1 },
      globalVariables: { g: 1, hp: 10 },
    })
    const getVariables = sb.sandbox.getVariables as (
      option?: Record<string, unknown>
    ) => Record<string, unknown>
    expect(getVariables()).toEqual({ hp: 5, chatOnly: 1 })
    expect(getVariables({ type: 'chat' })).toEqual({ hp: 5, chatOnly: 1 })
    expect(getVariables({ type: 'global' })).toEqual({ g: 1, hp: 10 })
    expect(getVariables({ type: 'message', message_id: -1 })).toEqual({
      stat_data: { m2: 2, hp: 4 },
      display_data: {},
      delta_data: {},
      initialized_lorebooks: {},
    })
    // 越界消息返回空信封，不返回 chat
    expect(getVariables({ type: 'message', message_id: 99 }).stat_data).toEqual({})

    // 独立作用域写入不串到 chat
    const replaceVariables = sb.sandbox.replaceVariables as (
      value: Record<string, unknown>,
      option?: Record<string, unknown>
    ) => Promise<unknown>
    await replaceVariables({ c: 7 }, { type: 'character' })
    expect(getVariables({ type: 'character' })).toEqual({ c: 7 })
    expect(getVariables({ type: 'chat' })).toEqual({ hp: 5, chatOnly: 1 })
    expect(getVariables({ type: 'preset' })).toEqual({})

    const merged = (sb.sandbox.getAllVariables as () => Record<string, unknown>)()
    expect(merged).toMatchObject({ g: 1, c: 7, chatOnly: 1, m1: 1, m2: 2, hp: 4 })
  })

  it('injectPrompts 在沙箱侧求值 filter，uninject 可重复调用', () => {
    const sb = makeAuthorSandbox()
    const injectPrompts = sb.sandbox.injectPrompts as (
      prompts: unknown[],
      options?: Record<string, unknown>
    ) => { uninject: () => void }
    const result = injectPrompts([
      { id: 'p1', content: '隐藏', filter: () => false },
      { id: 'p2', content: '显示' },
    ])
    const first = sb.posted.filter((item) => item.type === 'flyai-author-inject-prompts').at(-1)
    expect(first?.prompts).toEqual([{ id: 'p2', content: '显示' }])
    // 生成触发时重新求值，未通过的 id 通知宿主移除
    const eventEmit = sb.sandbox.eventEmit as (event: string, payload?: unknown) => void
    eventEmit('generation_started')
    const second = sb.posted.filter((item) => item.type === 'flyai-author-inject-prompts').at(-1)
    expect(second?.prompts).toEqual([{ id: 'p2', content: '显示' }])
    expect(second?.remove).toEqual(expect.arrayContaining(['p1']))
    result.uninject()
    result.uninject()
    const removes = sb.posted.filter(
      (item) =>
        item.type === 'flyai-author-inject-prompts' &&
        Array.isArray(item.remove) &&
        (item.remove as string[]).includes('p2')
    )
    expect(removes).toHaveLength(1)
  })
})

describe('作者运行时其他 TavernHelper 兼容细节', () => {
  it('额外模型接口安全返回、generate 别名存在、getContext 暴露 Mvu', async () => {
    const sb = makeAuthorSandbox()
    const mvu = sb.sandbox.Mvu as MvuLike
    expect(mvu.isDuringExtraAnalysis()).toBe(false)
    await expect(mvu.invokeExtraModelWithStrategy({})).resolves.toBeNull()
    expect(typeof sb.sandbox.generate).toBe('function')
    expect(typeof sb.sandbox.generateRaw).toBe('function')
    const context = (sb.sandbox.SillyTavern as {
      getContext: () => Record<string, unknown>
    }).getContext()
    expect(context.Mvu).toBe(sb.sandbox.Mvu)
    expect(context.TavernHelper).toBe(sb.sandbox.TavernHelper)
  })

  it('setChatMessages 支持负数 message_id 与 swipes/swipe_id 保留', async () => {
    const sb = makeAuthorSandbox({
      messages: [
        { id: 'm1', role: 'user', text: '原', statData: { hp: 1 } },
        { id: 'm2', role: 'assistant', text: '答', statData: { hp: 2 } },
      ],
    })
    const setChatMessages = sb.sandbox.setChatMessages as (
      changes: unknown[]
    ) => Promise<unknown>
    const pending = setChatMessages([
      {
        message_id: -1,
        swipes: ['答一', '答二'],
        swipe_id: 1,
        data: { stat_data: { hp: 9 }, display_data: { 提示: '新' } },
      },
    ])
    const patch = sb.posted.find((item) => item.type === 'flyai-author-save-messages')
    const changes = patch?.changes as Array<Record<string, unknown>>
    expect(changes[0]).toMatchObject({
      id: 'm2',
      message: '答二',
      swipe_id: 1,
      swipes: ['答一', '答二'],
      data: { stat_data: { hp: 9 }, display_data: { 提示: '新' } },
    })
    sb.emitMessage({
      type: 'flyai-author-save-messages-result',
      id: patch?.id,
      ok: true,
      result: { updated: ['m2'], created: [] },
    })
    await pending
    const mvu = sb.sandbox.Mvu as MvuLike
    expect(mvu.getMvuData({ type: 'message', message_id: -1 })).toMatchObject({
      stat_data: { hp: 9 },
      display_data: { 提示: '新' },
    })
  })
})
