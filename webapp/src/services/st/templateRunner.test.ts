import { afterEach, describe, expect, it } from 'vitest'
import { createEjsRuntime } from './ejs.js'
import { __sandboxRunnerSource } from './templateRunner.js'

type SandboxDonePayload = {
  type: string
  cells: Record<string, string>
  ops: Array<Record<string, unknown>>
  errors: Array<Record<string, unknown>>
}

const withSandbox = async (
  run: (send: (payload: Record<string, unknown>) => void) => void
): Promise<SandboxDonePayload[]> => {
  const posted: SandboxDonePayload[] = []
  let listener: ((event: { data: unknown }) => void) | null = null
  const fakeWindow = {
    __ejsRuntime: createEjsRuntime(),
    addEventListener: (_type: string, fn: (event: { data: unknown }) => void) => {
      listener = fn
    },
  }
  const previousWindow = (globalThis as Record<string, unknown>).window
  const previousParent = (globalThis as Record<string, unknown>).parent
  ;(globalThis as Record<string, unknown>).window = fakeWindow
  ;(globalThis as Record<string, unknown>).parent = {
    postMessage: (message: SandboxDonePayload) => posted.push(message),
  }
  try {
    new Function(__sandboxRunnerSource)()
    if (!listener) {
      throw new Error('runner 未注册 message 监听')
    }
    run((payload) => (listener as (event: { data: unknown }) => void)({ data: payload }))
    // runner 现在按单元格 await，等一个宏任务让 postMessage 落地
    await new Promise((resolve) => setTimeout(resolve, 0))
    return posted
  } finally {
    ;(globalThis as Record<string, unknown>).window = previousWindow
    ;(globalThis as Record<string, unknown>).parent = previousParent
  }
}

afterEach(() => {
  // 每次测试自行恢复，这里只作为可读性提示
})

describe('模板沙箱 runner', () => {
  it('执行单元格并记录变量 ops', async () => {
    const posted = await withSandbox((send) => {
      send({
        __flyaiTemplateRequest: 1,
        id: 'req1',
        cells: [
          {
            id: 'c1',
            text:
              '<%= getvar("hp") %><% setvar("hp", getvar("hp") + 1) %><% incvar("count", 1, { scope: "local" }) %><%= variables.hp %>',
          },
        ],
        context: {
          messageId: 'm1',
          scopes: {
            message: { hp: 3 },
            local: { count: 1 },
            global: { g: 1 },
          },
          defaultScope: 'message',
          escapeOutput: true,
          char: { name: '小猫' },
          user: { name: '用户' },
        },
      })
    })
    expect(posted).toHaveLength(1)
    const result = posted[0]
    expect(result.type).toBe('done')
    expect(result.cells.c1).toBe('34')
    expect(result.ops).toEqual([
      { op: 'vars.set', scope: 'message', path: 'hp', value: 4 },
      { op: 'vars.set', scope: 'local', path: 'count', value: 2 },
    ])
    expect(result.errors).toEqual([])
  })

  it('支持模板内的 await', async () => {
    const posted = await withSandbox((send) => {
      send({
        __flyaiTemplateRequest: 1,
        id: 'req5',
        cells: [
          {
            id: 'c1',
            text: '<% let v = ""; try { v = await Promise.resolve("ok") } catch (_) {} -%><%= v %>',
          },
        ],
        context: { messageId: 'm1', scopes: {}, escapeOutput: true },
      })
    })
    const result = posted[0]
    expect(result.type).toBe('done')
    expect(result.cells.c1).toBe('ok')
    expect(result.errors).toEqual([])
  })

  it('输出侧注入类 API 不生效但不中断渲染', async () => {
    const posted = await withSandbox((send) => {
      send({
        __flyaiTemplateRequest: 1,
        id: 'req2',
        cells: [{ id: 'c1', text: '<%= injectPrompt("x") %>ok' }],
        context: { messageId: 'm1', scopes: {}, escapeOutput: true },
      })
    })
    const result = posted[0]
    // 上游语义：输出侧注入无效，不应让模板报错（否则整条消息渲染失败）
    expect(result.cells.c1).toBe('ok')
    expect(result.errors).toEqual([])
  })

  it('手机主线摘要通过 globalThis.DALPhoneMainline 注入', async () => {
    const posted = await withSandbox((send) => {
      send({
        __flyaiTemplateRequest: 1,
        id: 'req-phone',
        cells: [
          {
            id: 'c1',
            text: "<%= await globalThis.DALPhoneMainline.read() %>",
          },
        ],
        context: {
          messageId: 'm1',
          scopes: {},
          escapeOutput: true,
          phoneMainline: '【手机往来】十香：在吗',
        },
      })
    })
    const result = posted[0]
    expect(result.type).toBe('done')
    expect(result.cells.c1).toBe('【手机往来】十香：在吗')
    expect(result.errors).toEqual([])
  })

  it('只读 stat_data 可通过 getvar 读取', async () => {
    const posted = await withSandbox((send) => {
      send({
        __flyaiTemplateRequest: 1,
        id: 'req4',
        cells: [{ id: 'c1', text: '<%= getvar("stat_data.hp", { defaults: 0 }) %>' }],
        context: {
          messageId: 'm1',
          scopes: { message: {} },
          readonly: { stat_data: { hp: 7 } },
        },
      })
    })
    const result = posted[0]
    expect(result.cells.c1).toBe('7')
    expect(result.ops).toEqual([])
  })

  it('默认转义输出，escapeOutput=false 时原样', async () => {
    const posted = await withSandbox((send) => {
      send({
        __flyaiTemplateRequest: 1,
        id: 'req3',
        cells: [{ id: 'c1', text: '<%= variables.html %>' }],
        context: { messageId: 'm1', scopes: { message: { html: '<b>x</b>' } } },
      })
    })
    const result = posted[0]
    expect(result.cells.c1).toBe('&lt;b&gt;x&lt;/b&gt;')
  })

  it('escapeOutput=false 时 <%= 不转义', async () => {
    const posted = await withSandbox((send) => {
      send({
        __flyaiTemplateRequest: 1,
        id: 'req-no-escape',
        cells: [{ id: 'c1', text: '<%= variables.html %>' }],
        context: {
          messageId: 'm1',
          scopes: { message: { html: '<b>x</b>' } },
          escapeOutput: false,
        },
      })
    })
    expect(posted[0].cells.c1).toBe('<b>x</b>')
  })

  it('cache / initial 作用域与 variables 同步，cache 不发 op', async () => {
    const posted = await withSandbox((send) => {
      send({
        __flyaiTemplateRequest: 1,
        id: 'req-scope',
        cells: [
          {
            id: 'c1',
            text:
              "<% setvar('temp', 7, 'cache') %><%- variables.temp %>|<%- getvar('init') %>|<%- variables.loc %>|<% setvar('loc', 2) %><%- variables.loc %>",
          },
          {
            id: 'c2',
            text:
              "<%- variables.temp %>|<% incvar('initCounter', 1, { scope: 'initial' }) %><%- variables.initCounter %>",
          },
        ],
        context: {
          messageId: 'm1',
          scopes: {
            message: { msg: 1 },
            local: { loc: 1 },
            global: { glob: 1 },
            cache: { tmp0: 0 },
          },
          initial: { init: 5, initCounter: 0 },
          defaultScope: 'local',
          escapeOutput: true,
        },
      })
    })
    const result = posted[0]
    expect(result.type).toBe('done')
    expect(result.cells.c1).toBe('7|5|1|2')
    expect(result.cells.c2).toBe('7|1')
    // cache / initial 写入只留在本地，不应提交给服务端
    expect(result.ops).toEqual([{ op: 'vars.set', scope: 'local', path: 'loc', value: 2 }])
  })

  it('setvar/getvar 选项：flags / results / defaults / merge / 整树替换', async () => {
    const posted = await withSandbox((send) => {
      send({
        __flyaiTemplateRequest: 1,
        id: 'req-options',
        cells: [
          {
            id: 'c1',
            text:
              '<% const a = setvar("fresh", 1, { scope: "message", flags: "nx" }) %>' +
              '<%- a %>|<%- setvar("fresh", 2, { scope: "message", flags: "nx" }) %>|' +
              '<%- setvar("fresh", 3, { scope: "message", flags: "xx" }) %>|' +
              '<%- setvar("localOnly", 4, { scope: "local", flags: "nxs" }) %>|' +
              '<%- setvar("localOnly", 5, { scope: "local", flags: "nxs" }) %>|' +
              '<%- getvar("missing", "nx") === undefined %>|' +
              '<%- getvar("missing", "local") === undefined %>|' +
              '<%- getvar("missing", { defaults: 9 }) %>',
          },
          {
            id: 'c2',
            text:
              '<%- setvar("hp", 4, { results: "old" }) %>|' +
              '<%- setvar("hp", 5, { results: "fullcache" }).hp %>|' +
              '<% setvar("obj", { y: 2 }, { merge: true }) %>' +
              '<% setvar("obj", { z: 3 }, { merge: "shallow" }) %>' +
              '<%- getvar("obj.nested.p") %>|<%- getvar("obj.y") %>|<%- getvar("obj.z") %>|' +
              '<% setvar(null, { only: 1 }, { scope: "cache" }) %>' +
              '<%- getvar("only", { scope: "cache" }) %>',
          },
        ],
        context: {
          messageId: 'm1',
          scopes: {
            message: {},
            local: { hp: 3, obj: { x: 1, nested: { p: 1 } } },
            global: {},
          },
          defaultScope: 'local',
          escapeOutput: true,
        },
      })
    })
    const result = posted[0]
    expect(result.type).toBe('done')
    expect(result.cells.c1).toBe('1||3|4||true|true|9')
    expect(result.cells.c2).toBe('3|5|1|2|3|1')
    expect(result.ops).toEqual([
      { op: 'vars.set', scope: 'message', path: 'fresh', value: 1 },
      { op: 'vars.set', scope: 'message', path: 'fresh', value: 3 },
      { op: 'vars.set', scope: 'local', path: 'localOnly', value: 4 },
      { op: 'vars.set', scope: 'local', path: 'hp', value: 4 },
      { op: 'vars.set', scope: 'local', path: 'hp', value: 5 },
      {
        op: 'vars.set',
        scope: 'local',
        path: 'obj',
        value: { x: 1, nested: { p: 1 }, y: 2 },
      },
      {
        op: 'vars.set',
        scope: 'local',
        path: 'obj',
        value: { x: 1, nested: { p: 1 }, y: 2, z: 3 },
      },
    ])
  })

  it('inc/dec 范围与作用域别名、insert / del', async () => {
    const posted = await withSandbox((send) => {
      send({
        __flyaiTemplateRequest: 1,
        id: 'req-alias',
        cells: [
          {
            id: 'c1',
            text:
              '<% setLocalVar("x", 1); incLocalVar("x", 2) %>' +
              '<%- incvar("n", 10, { min: 0, max: 12 }) %>|' +
              '<%- decvar("n", 1, { scope: "local", min: 0 }) %>|' +
              '<% insertLocalVar("arr", "x", 1); insvar("arr", "y", 2, { scope: "local" }) %>' +
              '<% insertLocalVar("obj", 2, "k2") %>' +
              '<%- getLocalVar("n") %>|' +
              '<%- getLocalVar("x") %>|' +
              '<%- JSON.stringify(getLocalVar("arr")) %>|' +
              '<%- JSON.stringify(getLocalVar("obj")) %>|' +
              '<% delvar("obj", "k2", { scope: "local" }) %>' +
              '<%- JSON.stringify(getLocalVar("obj")) %>',
          },
        ],
        context: {
          messageId: 'm1',
          scopes: {
            message: {},
            local: { n: 5, arr: ['a', 'b'], obj: { k: 1 } },
            global: {},
          },
          defaultScope: 'local',
          escapeOutput: true,
        },
      })
    })
    const result = posted[0]
    expect(result.type).toBe('done')
    expect(result.cells.c1).toBe('12|11|11|3|["a","x","y","b"]|{"k":1,"k2":2}|{"k":1}')
  })

  it('getwi / getchar / getpreset / getChatMessage(s) / evalTemplate', async () => {
    const posted = await withSandbox((send) => {
      send({
        __flyaiTemplateRequest: 1,
        id: 'req-builtins',
        cells: [
          {
            id: 'c1',
            text:
              "<%- await getwi('book1', 'intro') %>|<%- await getwi('nested') %>|" +
              "<%- (await getWorldInfoData('book1')).length %>|" +
              "<%- (await activewi('deep')).content %>|" +
              "<%- await activewi('missing') === null %>",
          },
          {
            id: 'c2',
            text:
              '<%- await getchar() %>|<%- await getchar("十香", "<%= name %>-<%= description %>") %>|' +
              '<%- (await getCharData()).name %>',
          },
          {
            id: 'c3',
            text:
              "<%- await getpreset('main') %>|<%- await getPresetPrompt('main') %>|" +
              '<%- getChatMessage(1) %>|<%- getChatMessage(-1) %>|<%- getChatMessage(0, "assistant") %>|' +
              '<%- JSON.stringify(getChatMessages(2)) %>|' +
              '<%- JSON.stringify(getChatMessages(0, 1)) %>|' +
              '<%- JSON.stringify(getChatMessages(3, "user")) %>',
          },
          {
            id: 'c4',
            text:
              "<%- await evalTemplate('E:<%= x %>-<%- await evalTemplate(\"I:<%= y %>\", { y: 2 }) %>', { x: 1 }) %>",
          },
        ],
        context: {
          messageId: 'm1',
          scopes: { message: {}, local: {}, global: {} },
          defaultScope: 'local',
          escapeOutput: true,
          worldbook: [
            { uid: 1, comment: 'intro', content: 'hello <%- charName %>', world: 'book1' },
            { uid: 2, title: 'nested', content: "<%- await getwi('deep') %>", world: 'book1' },
            { uid: 3, title: 'deep', content: 'DEEP', world: 'book1' },
          ],
          char: { name: '十香', description: 'desc', personality: 'kind', system_prompt: 'sys' },
          preset: { main: 'P:<%- charName %>' },
          chat: [
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'user', content: 'u2' },
          ],
        },
      })
    })
    const result = posted[0]
    expect(result.type).toBe('done')
    expect(result.errors).toEqual([])
    expect(result.cells.c1).toBe('hello 十香|DEEP|3|DEEP|true')
    expect(result.cells.c2).toBe(
      '<十香>\nSystem: sys\nname: 十香\npersonality: kind\ndescription: desc\n</十香>\n|十香-desc|十香'
    )
    expect(result.cells.c3).toBe('P:十香|P:十香|a1|u2||["a1","u2"]|["u1","a1"]|["u1","u2"]')
    expect(result.cells.c4).toBe('E:1-I:2')
  })

  it('define / print / parseJSON / jsonPatch / injectPrompt / activateRegex / execute', async () => {
    const posted = await withSandbox((send) => {
      send({
        __flyaiTemplateRequest: 1,
        id: 'req-utils',
        cells: [
          {
            id: 'c1',
            text:
              '<% define("double", function(n){ return n * 2 }) %><%- double(4) %>|' +
              '<%- JSON.stringify(parseJSON("```json\\n{\\"a\\":1,}\\n```")) %>|' +
              '<%- JSON.stringify(jsonPatch({ a: 1 }, [{ op: "replace", path: "/a", value: 2 }, { op: "add", path: "/b", value: 3 }])) %>|' +
              '<%- injectPrompt("k", "hello") === undefined %>|<%- getPromptsInjected("k") %>|' +
              '<%- hasPromptsInjected("k") %>|<%- activateRegex(/x/g, "y") === undefined %>|' +
              '<%- JSON.stringify(await execute("/setvar a 1")) %>|<%- JSON.stringify(await getqr("no")) %>|' +
              '<% print("P") %>',
          },
        ],
        context: {
          messageId: 'm1',
          scopes: { message: {}, local: {}, global: {} },
          escapeOutput: true,
        },
      })
    })
    const result = posted[0]
    expect(result.type).toBe('done')
    expect(result.errors).toEqual([])
    expect(result.cells.c1).toBe('8|{"a":1}|{"a":2,"b":3}|true|hello|true|true|""|""|P')
  })
})
