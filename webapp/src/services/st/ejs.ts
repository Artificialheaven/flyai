/**
 * 酒馆 EJS 子集编译器（方案 B：只在客户端 null-origin 沙箱里执行）。
 *
 * 支持：
 * - `<% code %>` 语句、`<%= expr %>`（HTML 转义）、`<%- expr %>`（原样）
 * - `<%# comment %>` 注释
 * - `<%_` / `_%>` / `-%>` 空白裁剪
 * - `<%%` 输出字面 `<%`；文本里的 `%%>` 输出字面 `%>`
 * - `<#escape-ejs>…</#escape-ejs>`（也接受 `<#/escape-ejs>`）转义区
 *
 * 不执行 include / import；输出长度由调用方限额。
 * 模板函数编译为 AsyncFunction，允许卡内模板使用顶层 `await`
 *（酒馆 EJS 常见写法，如 `await globalThis.DALPhoneMainline.read()`）。
 */

export type EjsRender = (
  template: string,
  context: Record<string, unknown>,
  options?: { withContextDisabled?: boolean }
) => Promise<string>

type Segment =
  | { kind: 'text'; value: string }
  | { kind: 'code'; value: string }
  | { kind: 'escaped'; value: string }
  | { kind: 'raw'; value: string }

const MAX_TEMPLATE_CHARS = 2 * 1024 * 1024

/** 文本里的 `%%>` 是 EJS 的字面 `%>` 转义。 */
const decodeText = (value: string): string => value.replace(/%%>/g, '%>')

const pushText = (segments: Segment[], value: string): void => {
  if (!value) {return}
  const last = segments[segments.length - 1]
  if (last && last.kind === 'text') {
    last.value += value
  } else {
    segments.push({ kind: 'text', value })
  }
}

const regexStartAllowed = (prevSig: string, prevWord: string): boolean => {
  if (!prevSig) {return true}
  if ('(,=:[!&|?{};+-*%^~<>'.includes(prevSig)) {return true}
  return /^(?:return|typeof|case|in|of|new|delete|void|do|else|yield|await|instanceof)$/.test(
    prevWord
  )
}

/**
 * 查找代码块的结束 `%>`。跳过字符串、模板字符串（含 `${}` 表达式）、注释与
 * 正则字面量，避免把 `/%>/`、`"%>"` 里的 `%>` 误判为标签结束。
 */
const findClose = (text: string, from: number): number => {
  let quote = ''
  let lineComment = false
  let blockComment = false
  let regex = false
  let regexClass = false
  let prevSig = ''
  let word = ''
  // 模板字符串 `${ ... }` 的嵌套花括号深度栈
  const exprStack: number[] = []
  for (let i = from; i < text.length - 1; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (lineComment) {
      if (ch === '\n') {lineComment = false}
      continue
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false
        i += 1
      }
      continue
    }
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (quote === '`') {
        if (ch === '`') {
          quote = ''
          prevSig = '`'
          word = ''
          continue
        }
        if (ch === '$' && next === '{') {
          exprStack.push(0)
          quote = ''
          prevSig = '{'
          word = ''
          i += 1
          continue
        }
        continue
      }
      if (ch === quote) {
        quote = ''
        prevSig = ch
        word = ''
      }
      continue
    }
    if (regex) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '[') {
        regexClass = true
        continue
      }
      if (ch === ']') {
        regexClass = false
        continue
      }
      if (ch === '/' && !regexClass) {
        regex = false
        prevSig = '/'
        word = ''
        continue
      }
      if (ch === '\n') {regex = false}
      continue
    }
    if (ch === '/' && next === '/') {
      lineComment = true
      i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      blockComment = true
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '/' && regexStartAllowed(prevSig, word)) {
      regex = true
      regexClass = false
      word = ''
      continue
    }
    if (ch === '%' && next === '>') {return i}
    if (ch === '{') {
      if (exprStack.length) {
        exprStack[exprStack.length - 1] += 1
      }
      prevSig = ch
      word = ''
      continue
    }
    if (ch === '}') {
      if (exprStack.length) {
        const depth = exprStack[exprStack.length - 1]
        if (depth <= 0) {
          exprStack.pop()
          quote = '`'
        } else {
          exprStack[exprStack.length - 1] = depth - 1
        }
      }
      prevSig = ch
      word = ''
      continue
    }
    if (/\s/u.test(ch)) {
      continue
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      word += ch
      prevSig = ch
      continue
    }
    prevSig = ch
    word = ''
  }
  return -1
}

const protectEscaped = (template: string): { prepared: string; escapedParts: string[] } => {
  const escapedParts: string[] = []
  const protect = (body: string): string => {
    const index = escapedParts.push(body) - 1
    return `\u0000EJS_ESCAPE_${index}\u0000`
  }
  let prepared = template.replace(
    /<#escape-ejs>([\s\S]*?)(?:<#\/escape-ejs>|<\/#escape-ejs>)/g,
    (_m, body: string) => protect(body)
  )
  // 未闭合的转义区按到文本末尾处理
  prepared = prepared.replace(/<#escape-ejs>([\s\S]*)$/g, (_m, body: string) => protect(body))
  return { prepared, escapedParts }
}

/** 把模板切成“文本 / 代码 / 输出”段；未闭合标记按错误处理。 */
export const scanEjs = (template: string): Segment[] => {
  if (typeof template !== 'string') {
    return []
  }
  if (template.length > MAX_TEMPLATE_CHARS) {
    throw new Error('模板超过 2MB 上限')
  }
  // 转义区先替换成哨兵，避免内部 <% 被当成标签
  const { prepared, escapedParts } = protectEscaped(template)
  const segments: Segment[] = []
  let pos = 0
  while (pos < prepared.length) {
    const start = prepared.indexOf('<%', pos)
    if (start < 0) {
      pushText(segments, decodeText(prepared.slice(pos)))
      break
    }
    if (start > pos) {
      pushText(segments, decodeText(prepared.slice(pos, start)))
    }
    if (prepared[start + 2] === '%') {
      // `<%%` 输出字面 `<%`
      pushText(segments, '<%')
      pos = start + 3
      continue
    }
    let cursor = start + 2
    let kind: Segment['kind'] = 'code'
    const mark = prepared[cursor]
    if (mark === '=' || mark === '-' || mark === '#' || mark === '_') {
      kind = mark === '=' ? 'escaped' : mark === '-' ? 'raw' : 'code'
      cursor += 1
    }
    const close = findClose(prepared, cursor)
    if (close < 0) {
      throw new Error('未闭合的模板标记')
    }
    let closeAt = close
    let trimAfter: '' | '-' | '_' = ''
    if (prepared[closeAt - 1] === '-' || prepared[closeAt - 1] === '_') {
      trimAfter = prepared[closeAt - 1] as '-' | '_'
      closeAt -= 1
    }
    const code = prepared.slice(cursor, closeAt)
    if (mark === '_') {
      const prev = segments[segments.length - 1]
      if (prev && prev.kind === 'text') {
        prev.value = prev.value.replace(/\s+$/u, '')
      }
    }
    if (mark !== '#') {
      if (kind === 'code') {
        segments.push({ kind: 'code', value: code })
      } else if (kind === 'escaped') {
        segments.push({ kind: 'escaped', value: code })
      } else {
        segments.push({ kind: 'raw', value: code })
      }
    }
    pos = close + 2
    if (trimAfter === '_') {
      while (pos < prepared.length && /\s/u.test(prepared[pos])) {
        pos += 1
      }
    } else if (trimAfter === '-') {
      if (prepared[pos] === '\r' && prepared[pos + 1] === '\n') {
        pos += 2
      } else if (prepared[pos] === '\n') {
        pos += 1
      }
    }
  }
  // 还原转义区文本
  const restorePattern = new RegExp(
    `${String.fromCharCode(0)}EJS_ESCAPE_(\\d+)${String.fromCharCode(0)}`,
    'g'
  )
  const restore = (value: string): string =>
    value.replace(restorePattern, (_m, index: string) => {
      return escapedParts[Number(index)] ?? ''
    })
  return segments.map((segment) =>
    segment.kind === 'text' ? { ...segment, value: restore(segment.value) } : segment
  )
}

export type EjsCompiled = (ctx: Record<string, unknown>) => Promise<string>

export type EjsRuntime = {
  render: EjsRender
  compile: (template: string) => EjsCompiled
}

/**
 * 自包含的 EJS 运行时工厂。`toString()` 会直接嵌进沙箱 iframe 的 srcdoc，
 * 因此内部不能引用这个模块里的任何其他变量。
 */
export const createEjsRuntime = (): EjsRuntime => {
  const MAX_TEMPLATE = 2 * 1024 * 1024
  const MAX_OUTPUT = 256 * 1024
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as FunctionConstructor

  const escapeHtml = (value: unknown): string =>
    String(value ?? '').replace(/[&<>"']/g, (ch) => {
      switch (ch) {
        case '&':
          return '&amp;'
        case '<':
          return '&lt;'
        case '>':
          return '&gt;'
        case '"':
          return '&quot;'
        default:
          return '&#39;'
      }
    })

  const decodeText = (value: string): string => value.replace(/%%>/g, '%>')

  const pushText = (segments: Array<Record<string, string>>, value: string): void => {
    if (!value) {return}
    const last = segments[segments.length - 1]
    if (last && last.kind === 'text') {
      last.value += value
    } else {
      segments.push({ kind: 'text', value })
    }
  }

  const regexStartAllowed = (prevSig: string, prevWord: string): boolean => {
    if (!prevSig) {return true}
    if ('(,=:[!&|?{};+-*%^~<>'.includes(prevSig)) {return true}
    return /^(?:return|typeof|case|in|of|new|delete|void|do|else|yield|await|instanceof)$/.test(
      prevWord
    )
  }

  const findClose = (text: string, from: number): number => {
    let quote = ''
    let lineComment = false
    let blockComment = false
    let regex = false
    let regexClass = false
    let prevSig = ''
    let word = ''
    const exprStack: number[] = []
    for (let i = from; i < text.length - 1; i += 1) {
      const ch = text[i]
      const next = text[i + 1]
      if (lineComment) {
        if (ch === '\n') {lineComment = false}
        continue
      }
      if (blockComment) {
        if (ch === '*' && next === '/') {
          blockComment = false
          i += 1
        }
        continue
      }
      if (quote) {
        if (ch === '\\') {
          i += 1
          continue
        }
        if (quote === '`') {
          if (ch === '`') {
            quote = ''
            prevSig = '`'
            word = ''
            continue
          }
          if (ch === '$' && next === '{') {
            exprStack.push(0)
            quote = ''
            prevSig = '{'
            word = ''
            i += 1
            continue
          }
          continue
        }
        if (ch === quote) {
          quote = ''
          prevSig = ch
          word = ''
        }
        continue
      }
      if (regex) {
        if (ch === '\\') {
          i += 1
          continue
        }
        if (ch === '[') {
          regexClass = true
          continue
        }
        if (ch === ']') {
          regexClass = false
          continue
        }
        if (ch === '/' && !regexClass) {
          regex = false
          prevSig = '/'
          word = ''
          continue
        }
        if (ch === '\n') {regex = false}
        continue
      }
      if (ch === '/' && next === '/') {
        lineComment = true
        i += 1
        continue
      }
      if (ch === '/' && next === '*') {
        blockComment = true
        i += 1
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch
        continue
      }
      if (ch === '/' && regexStartAllowed(prevSig, word)) {
        regex = true
        regexClass = false
        word = ''
        continue
      }
      if (ch === '%' && next === '>') {return i}
      if (ch === '{') {
        if (exprStack.length) {
          exprStack[exprStack.length - 1] += 1
        }
        prevSig = ch
        word = ''
        continue
      }
      if (ch === '}') {
        if (exprStack.length) {
          const depth = exprStack[exprStack.length - 1]
          if (depth <= 0) {
            exprStack.pop()
            quote = '`'
          } else {
            exprStack[exprStack.length - 1] = depth - 1
          }
        }
        prevSig = ch
        word = ''
        continue
      }
      if (/\s/u.test(ch)) {
        continue
      }
      if (/[A-Za-z0-9_$]/.test(ch)) {
        word += ch
        prevSig = ch
        continue
      }
      prevSig = ch
      word = ''
    }
    return -1
  }

  const scan = (template: string): Array<Record<string, string>> => {
    if (typeof template !== 'string') {return []}
    if (template.length > MAX_TEMPLATE) {throw new Error('模板超过 2MB 上限')}
    const escaped: string[] = []
    const protect = (body: string): string => {
      const index = escaped.push(body) - 1
      return `\u0000EJS_ESCAPE_${index}\u0000`
    }
    let prepared = template.replace(
      /<#escape-ejs>([\s\S]*?)(?:<#\/escape-ejs>|<\/#escape-ejs>)/g,
      (_m: string, body: string) => protect(body)
    )
    prepared = prepared.replace(
      /<#escape-ejs>([\s\S]*)$/g,
      (_m: string, body: string) => protect(body)
    )
    const segments: Array<Record<string, string>> = []
    let pos = 0
    while (pos < prepared.length) {
      const start = prepared.indexOf('<%', pos)
      if (start < 0) {
        pushText(segments, decodeText(prepared.slice(pos)))
        break
      }
      if (start > pos) {pushText(segments, decodeText(prepared.slice(pos, start)))}
      if (prepared[start + 2] === '%') {
        pushText(segments, '<%')
        pos = start + 3
        continue
      }
      let cursor = start + 2
      const mark = prepared[cursor]
      let kind = 'code'
      if (mark === '=' || mark === '-' || mark === '#' || mark === '_') {
        kind = mark === '=' ? 'escaped' : mark === '-' ? 'raw' : 'code'
        cursor += 1
      }
      const close = findClose(prepared, cursor)
      if (close < 0) {throw new Error('未闭合的模板标记')}
      let closeAt = close
      let trimAfter = ''
      if (prepared[closeAt - 1] === '-' || prepared[closeAt - 1] === '_') {
        trimAfter = prepared[closeAt - 1]
        closeAt -= 1
      }
      const code = prepared.slice(cursor, closeAt)
      if (mark === '_') {
        const prev = segments[segments.length - 1]
        if (prev && prev.kind === 'text') {prev.value = prev.value.replace(/\s+$/u, '')}
      }
      if (mark !== '#') {segments.push({ kind, value: code })}
      pos = close + 2
      if (trimAfter === '_') {
        while (pos < prepared.length && /\s/u.test(prepared[pos])) {pos += 1}
      } else if (trimAfter === '-') {
        if (prepared[pos] === '\r' && prepared[pos + 1] === '\n') {pos += 2}
        else if (prepared[pos] === '\n') {pos += 1}
      }
    }
    const restorePattern = new RegExp(
      `${String.fromCharCode(0)}EJS_ESCAPE_(\\d+)${String.fromCharCode(0)}`,
      'g'
    )
    const restore = (value: string): string =>
      value.replace(restorePattern, (_m: string, index: string) =>
        escaped[Number(index)] ?? ''
      )
    return segments.map((segment) =>
      segment.kind === 'text' ? { ...segment, value: restore(segment.value) } : segment
    )
  }

  const templateLines = (template: string): string[] => {
    const lines: string[] = [
      'var __out = "";',
      'var print = function(){ for (var __pi = 0; __pi < arguments.length; __pi += 1) { __out += String(arguments[__pi] == null ? "" : arguments[__pi]); } return ""; };',
    ]
    for (const segment of scan(template)) {
      if (segment.kind === 'text') {
        if (segment.value) {lines.push(`__out += ${JSON.stringify(segment.value)};`)}
      } else if (segment.kind === 'code') {
        lines.push(segment.value)
      } else if (segment.kind === 'escaped') {
        lines.push(`__out += __escape(${segment.value});`)
      } else {
        lines.push(`__out += String((${segment.value}) ?? "");`)
      }
    }
    lines.push('return __out;')
    return lines
  }

  const compile = (template: string): EjsCompiled => {
    const lines = templateLines(template)
    return new AsyncFunction('ctx', `with (ctx) {\n${lines.join('\n')}\n}`) as EjsCompiled
  }

  /**
   * EJS 的 with 关闭模式：模板里的变量改为函数参数，不再走 with(ctx)。
   * 用于酒馆 EJS 的 `with_context_disabled`（或 `options.with` 为 false）。
   */
  const compileDirect = (
    template: string,
    keys: string[]
  ): ((...args: unknown[]) => Promise<string>) => {
    const lines = templateLines(template)
    return new AsyncFunction(...keys, lines.join('\n')) as (
      ...args: unknown[]
    ) => Promise<string>
  }

  const cache = new Map<string, EjsCompiled>()
  const directCache = new Map<string, { keys: string[]; fn: (...args: unknown[]) => Promise<string> }>()
  const render: EjsRender = async (template, context, options) => {
    const base = context || {}
    const ctx = Object.create(base)
    if (!('__escape' in base)) {ctx.__escape = escapeHtml}
    if (options && options.withContextDisabled) {
      const keys = Object.keys(ctx).filter(
        (key) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
      )
      const cacheKey = template + '\u0000' + keys.join(',')
      let entry = directCache.get(cacheKey)
      if (!entry) {
        entry = { keys, fn: compileDirect(template, keys) }
        if (directCache.size >= 128) {directCache.clear()}
        directCache.set(cacheKey, entry)
      }
      const values = entry.keys.map((key) => ctx[key])
      const out = String((await entry.fn(...values)) ?? '')
      if (out.length > MAX_OUTPUT) {throw new Error('模板输出超过 256KB')}
      return out
    }
    let fn = cache.get(template)
    if (!fn) {
      fn = compile(template)
      if (cache.size >= 256) {cache.clear()}
      cache.set(template, fn)
    }
    const out = String((await fn(ctx)) ?? '')
    if (out.length > MAX_OUTPUT) {throw new Error('模板输出超过 256KB')}
    return out
  }

  return { render, compile }
}

/** 嵌进沙箱 iframe 的自包含运行时源码。 */
export const EJS_RUNTIME_SOURCE = `(${createEjsRuntime.toString()})()`

/** 主线程调试/测试用；生产渲染走沙箱里的同源实现。 */
export const renderEjs = (
  template: string,
  context: Record<string, unknown>
): Promise<string> => createEjsRuntime().render(template, context)
