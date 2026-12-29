import { describe, expect, it } from 'vitest'
import { EJS_RUNTIME_SOURCE, renderEjs, scanEjs } from './ejs.js'

describe('EJS 子集', () => {
  it('文本、语句与转义输出', async () => {
    const out = await renderEjs('你好 <%= name %>\n<% if (ok) { %>通过<% } %>', {
      name: '<苏晚晴>',
      ok: true,
    })
    expect(out).toBe('你好 &lt;苏晚晴&gt;\n通过')
  })

  it('<%- 原样输出', async () => {
    expect(await renderEjs('<%- html %>', { html: '<b>x</b>' })).toBe('<b>x</b>')
  })

  it('注释与转义区', async () => {
    expect(await renderEjs('a<%# 注释 %>b', {})).toBe('ab')
    expect(await renderEjs('a<#escape-ejs><% not a tag %></#escape-ejs>b', {})).toBe(
      'a<% not a tag %>b'
    )
  })

  it('空白裁剪', async () => {
    expect(await renderEjs('a   <%_ var x = 1; %>\nb', {})).toBe('a\nb')
    expect(await renderEjs('a\n<%_ var x = 1; -%>\nb', {})).toBe('ab')
    expect(await renderEjs('a<% var x = 1; _%>   \nb', {})).toBe('ab')
  })

  it('循环与字符串里的 %> 不会截断标签', async () => {
    const out = await renderEjs(
      '<% const sep = "%>"; for (const n of list) { %><%= n %><%- sep %><% } %>',
      { list: ['甲', '乙'] }
    )
    expect(out).toBe('甲%>乙%>')
  })

  it('getvar / setvar / variables', async () => {
    const store: Record<string, number> = { hp: 3 }
    const variables = { hp: 3 }
    const context = {
      variables,
      getvar: (name: string) => store[name],
      setvar: (name: string, value: number) => {
        store[name] = value
        return value
      },
    }
    const out = await renderEjs(
      '<%= getvar("hp") %><% setvar("hp", getvar("hp") + 1) %><%= variables.hp %>',
      context
    )
    // variables 是进入模板时的快照；setvar 后读取它仍是旧值
    expect(out).toBe('33')
    expect(store.hp).toBe(4)
  })

  it('支持模板内的 await', async () => {
    const out = await renderEjs(
      '<% let v = ""; try { v = await Promise.resolve("ok") } catch (_) {} -%><%= v %>',
      {}
    )
    expect(out).toBe('ok')
  })

  it('未闭合标记报错', async () => {
    await expect(renderEjs('a<% if (x) {', {})).rejects.toThrow()
  })

  it('嵌入沙箱的运行时源码可独立执行', async () => {
    const factory = new Function(`return ${EJS_RUNTIME_SOURCE}`)() as {
      render: (template: string, context: Record<string, unknown>) => Promise<string>
    }
    expect(await factory.render('你好 <%= name %>', { name: '小猫' })).toBe('你好 小猫')
    expect(
      await factory.render('<% for (let i = 0; i < 2; i += 1) { %><%= i %><% } %>', {})
    ).toBe('01')
  })

  it('scanEjs 区分输出类型', () => {
    const segments = scanEjs('a<%= x %>b<%- y %>c<% z %>d')
    expect(segments.map((segment) => segment.kind)).toEqual([
      'text',
      'escaped',
      'text',
      'raw',
      'text',
      'code',
      'text',
    ])
  })

  it('<%% 输出字面 <% ，%%> 输出字面 %>', async () => {
    expect(await renderEjs('a<%% x %>b', {})).toBe('a<% x %>b')
    expect(await renderEjs('a<%%>b', {})).toBe('a<%>b')
    expect(await renderEjs('a%%>b', {})).toBe('a%>b')
  })

  it('正则字面量 / 模板字符串 / 注释里的 %> 不会提前闭合标签', async () => {
    const template =
      '<% const re = /<%/; const s = `%>${1 + 1}`; /* %> */ // %>\n%>' +
      '<%- re.source %>|<%- s %>'
    expect(await renderEjs(template, {})).toBe('<%|%>2')
    expect(await renderEjs('<%= /<%>/.test("<%>") %>', {})).toBe('true')
    expect(await renderEjs('<% if (true) { // %> comment\n %>ok<% } %>', {})).toBe('ok')
  })

  it('<#escape-ejs> 同时支持两种闭合写法与未闭合到末尾', async () => {
    expect(await renderEjs('a<#escape-ejs><% x %><#/escape-ejs>b', {})).toBe('a<% x %>b')
    expect(await renderEjs('a<#escape-ejs><% x %></#escape-ejs>b', {})).toBe('a<% x %>b')
    expect(await renderEjs('a<#escape-ejs><% x %>', {})).toBe('a<% x %>')
  })

  it('嵌入沙箱的运行时源码支持转义标签与正则', async () => {
    const factory = new Function(`return ${EJS_RUNTIME_SOURCE}`)() as {
      render: (template: string, context: Record<string, unknown>) => Promise<string>
      compile: (template: string) => (ctx: Record<string, unknown>) => Promise<string>
    }
    expect(await factory.render('x<%% y %>', {})).toBe('x<% y %>')
    expect(await factory.render('<%= /<%>/.test("<%>") %>', {})).toBe('true')
    expect(() => factory.compile('a<% if (')).toThrow()
  })

  it('<%= 默认 HTML 转义', async () => {
    expect(await renderEjs('<%= v %>', { v: `"x"&<'<` })).toBe('&quot;x&quot;&amp;&lt;&#39;&lt;')
  })
})
