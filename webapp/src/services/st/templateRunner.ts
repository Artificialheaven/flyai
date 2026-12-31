import { EJS_RUNTIME_SOURCE } from './ejs.js'

/**
 * EJS 模板执行器（方案 B）：null-origin sandbox iframe。
 *
 * 主窗口只负责投递单元格与只读上下文、收集渲染结果和变量 ops；
 * 执行器没有同源权限、没有网络（CSP connect-src 'none'），拿不到
 * token/localStorage/parent。执行完即销毁 iframe。
 */

export type TemplateCell = { id: string; text: string }

export type TemplateScopes = {
  message?: Record<string, unknown>
  local?: Record<string, unknown>
  global?: Record<string, unknown>
  /** 本次执行的临时变量（不持久化、不发 op） */
  cache?: Record<string, unknown>
  /** [InitialVariables] 提供的只读默认值 */
  initial?: Record<string, unknown>
}

export type TemplateOp = {
  op: string
  scope?: string
  path: string
  value?: unknown
  delta?: number
}

export type TemplateContext = {
  cellId?: string
  messageId?: string
  scopes?: TemplateScopes
  /** [InitialVariables] 默认值（与 scopes.initial 等价） */
  initial?: Record<string, unknown>
  /** 只读变量视图（如 MVU stat_data）；可读不可写 */
  readonly?: Record<string, unknown>
  defaultScope?: 'message' | 'local' | 'global' | 'cache' | 'initial'
  char?: Record<string, unknown>
  user?: Record<string, unknown>
  group?: unknown[]
  chat?: Array<Record<string, unknown>>
  /** 世界书条目：平铺数组，或 { name, entries } / { 书名: entries } */
  worldbook?: unknown
  /** 预设（提示词块） */
  preset?: unknown
  /** 提示词侧 <%%= %> 不转义；输出侧默认转义 */
  escapeOutput?: boolean
  /** 运行阶段：preparation 下未传 dryRun 的写操作会被忽略 */
  runType?: 'generate' | 'preparation' | 'render' | 'render_permanent'
  charName?: string
  userName?: string
  chatId?: string
  characterId?: number
  lastMessageId?: number
  model?: string
  generateType?: string
  charLoreBook?: string
  userLoreBook?: string
  chatLoreBook?: string
  phoneMainline?: string
  limits?: { perCellMs?: number; totalMs?: number; maxOutput?: number }
}

export type TemplateRunResult = {
  cells: Record<string, string>
  ops: TemplateOp[]
  errors: Array<{ cellId?: string; message: string }>
  stats: { ms: number; count: number }
}

const DEFAULT_TOTAL_MS = 2500
const MAX_CELLS = 500

/* eslint-disable no-new-func */
const sandboxMain = () => {
  type Dict = Record<string, unknown>
  type RenderFn = (
    template: string,
    context: Dict,
    options?: { withContextDisabled?: boolean }
  ) => Promise<string>
  type RunnerContext = {
    phoneMainline?: unknown
    scopes?: { message?: unknown; local?: unknown; global?: unknown; cache?: unknown; initial?: unknown }
    initial?: unknown
    readonly?: unknown
    defaultScope?: unknown
    messageId?: unknown
    char?: unknown
    user?: unknown
    group?: unknown
    chat?: unknown
    worldbook?: unknown
    worldbooks?: unknown
    worldInfo?: unknown
    preset?: unknown
    presets?: unknown
    escapeOutput?: unknown
    chatId?: unknown
    characterId?: unknown
    characterName?: unknown
    userName?: unknown
    lastMessageId?: unknown
    runType?: unknown
    model?: unknown
    generateType?: unknown
    charLoreBook?: unknown
    userLoreBook?: unknown
    chatLoreBook?: unknown
    [key: string]: unknown
  }
  type RunnerPayload = {
    id?: string
    cells?: Array<{ id?: string; text?: string }>
    context?: RunnerContext
  }
  const runtime = (window as unknown as { __ejsRuntime: { render: RenderFn } }).__ejsRuntime
  const MAX_OPS = 500
  const VALID_SCOPES: Dict = { global: true, local: true, message: true, cache: true, initial: true }
  // 只有 global/local/message 会生成服务端 op；cache 仅本次执行临时变量，
  // initial 是 [InitialVariables] 提供的只读默认值，二者写操作只留在沙箱本地，
  // 绝不向服务端发送其不认识的 scope。
  const SERVER_SCOPES: Dict = { global: true, local: true, message: true }
  const FLAG_OPTIONS: Dict = { nx: true, xx: true, n: true, nxs: true, xxs: true }
  const RESULT_OPTIONS: Dict = { old: true, new: true, fullcache: true }

  const isForbidden = (part: string): boolean =>
    part === '__proto__' || part === 'constructor' || part === 'prototype'

  const clone = (value: unknown): unknown => {
    if (value === undefined || value === null || typeof value !== 'object') {return value}
    try {
      return JSON.parse(JSON.stringify(value))
    } catch {
      return undefined
    }
  }

  const asDict = (val: unknown): Dict =>
    val && typeof val === 'object' && !Array.isArray(val) ? (val as Dict) : {}

  const isPlainObject = (val: unknown): val is Dict =>
    Boolean(val) && typeof val === 'object' && !Array.isArray(val)

  const toPath = (path: unknown): string[] | null => {
    if (path == null) {return null}
    let list: string[]
    if (Array.isArray(path)) {
      list = path.map((item) => String(item))
    } else {
      list = String(path)
        .replace(/\[/g, '.')
        .replace(/\]/g, '.')
        .split('.')
        .map((part) => part.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean)
    }
    if (list.some(isForbidden)) {return null}
    return list
  }

  const hasPath = (root: unknown, path: string[]): boolean => {
    if (!path.length) {return Boolean(root && typeof root === 'object')}
    let cur: unknown = root
    for (const part of path) {
      if (!cur || typeof cur !== 'object') {return false}
      if (!Object.prototype.hasOwnProperty.call(cur, part)) {return false}
      cur = (cur as Dict)[part]
    }
    return true
  }

  const getPath = (root: unknown, path: string[]): unknown => {
    let cur: unknown = root
    for (const part of path) {
      if (!cur || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) {
        return undefined
      }
      cur = (cur as Dict)[part]
    }
    return cur
  }

  const setPath = (root: unknown, path: string[], value: unknown): void => {
    if (!path.length || !root || typeof root !== 'object') {return}
    if (path.some(isForbidden)) {return}
    let cur = root as Dict
    for (let i = 0; i < path.length - 1; i += 1) {
      const key = path[i]
      const next = cur[key]
      if (!next || typeof next !== 'object') {
        cur[key] = {}
      }
      cur = cur[key] as Dict
    }
    cur[path[path.length - 1]] = value
  }

  const unsetPath = (root: unknown, path: string[]): void => {
    if (!path.length) {return}
    let cur: unknown = root
    for (const part of path.slice(0, -1)) {
      if (!cur || typeof cur !== 'object') {return}
      cur = (cur as Dict)[part]
    }
    if (cur && typeof cur === 'object') {
      Reflect.deleteProperty(cur as object, path[path.length - 1])
    }
  }

  const mergeInto = (target: unknown, source: unknown): unknown => {
    if (!source || typeof source !== 'object') {return target}
    if (Array.isArray(source)) {
      const out = Array.isArray(target) ? target : []
      for (let i = 0; i < source.length; i += 1) {
        const sv = source[i]
        if (sv === undefined) {continue}
        if (sv && typeof sv === 'object') {
          out[i] = mergeInto(out[i], sv)
        } else {
          out[i] = clone(sv)
        }
      }
      return out
    }
    const out = isPlainObject(target) ? target : {}
    const src = source as Dict
    for (const key of Object.keys(src)) {
      if (isForbidden(key)) {continue}
      const sv = src[key]
      if (sv === undefined) {continue}
      if (sv && typeof sv === 'object') {
        out[key] = mergeInto(out[key], sv)
      } else {
        out[key] = clone(sv)
      }
    }
    return out
  }

  const mergeDeep = (base: unknown, patch: unknown): unknown => {
    if (base && typeof base === 'object' && patch && typeof patch === 'object') {
      return mergeInto(clone(base), patch)
    }
    return clone(patch)
  }

  const shallowMerge = (base: unknown, patch: unknown): unknown => {
    if (isPlainObject(base) && isPlainObject(patch)) {
      return Object.assign({}, base, clone(patch) as Dict)
    }
    if (Array.isArray(base) && Array.isArray(patch)) {
      return (clone(base) as unknown[]).concat(clone(patch) as unknown[])
    }
    return clone(patch)
  }

  const parseOptions = (opts: unknown): Dict => {
    const out: Dict = {
      scope: '',
      flags: '',
      results: '',
      dryRun: undefined,
      hasDefaults: false,
      defaults: undefined,
      merge: false,
      noCache: false,
      clone: false,
      withMsg: null,
      min: null,
      max: null,
      inscope: '',
      outscope: '',
    }
    const takeScope = (value: unknown): string =>
      typeof value === 'string' ? value.trim().toLowerCase() : ''
    if (opts == null) {return out}
    if (typeof opts === 'string') {
      const simple = opts.trim().toLowerCase()
      if (VALID_SCOPES[simple]) {out.scope = simple}
      else if (FLAG_OPTIONS[simple]) {out.flags = simple}
      else if (RESULT_OPTIONS[simple]) {out.results = simple}
      return out
    }
    if (typeof opts === 'boolean') {
      out.dryRun = opts
      return out
    }
    if (isPlainObject(opts)) {
      out.scope = takeScope(opts.scope)
      out.inscope = takeScope(opts.inscope)
      out.outscope = takeScope(opts.outscope)
      if (typeof opts.flags === 'string') {out.flags = opts.flags.trim().toLowerCase()}
      if (typeof opts.results === 'string') {out.results = opts.results.trim().toLowerCase()}
      if (typeof opts.dryRun === 'boolean') {out.dryRun = opts.dryRun}
      if (Object.prototype.hasOwnProperty.call(opts, 'defaults')) {
        out.hasDefaults = true
        out.defaults = opts.defaults
      }
      if (opts.merge !== undefined) {
        out.merge = opts.merge === 'shallow' ? 'shallow' : Boolean(opts.merge)
      }
      if (typeof opts.noCache === 'boolean') {out.noCache = opts.noCache}
      if (typeof opts.clone === 'boolean') {out.clone = opts.clone}
      if (isPlainObject(opts.withMsg)) {out.withMsg = opts.withMsg}
      if (opts.min != null && Number.isFinite(Number(opts.min))) {out.min = Number(opts.min)}
      if (opts.max != null && Number.isFinite(Number(opts.max))) {out.max = Number(opts.max)}
    }
    return out
  }

  const asOptionObject = (opts: unknown): Dict => {
    if (isPlainObject(opts)) {return Object.assign({}, opts)}
    if (typeof opts === 'string') {
      const parsed = parseOptions(opts)
      const out: Dict = {}
      if (parsed.flags) {out.flags = parsed.flags}
      if (parsed.scope) {out.scope = parsed.scope}
      if (parsed.results) {out.results = parsed.results}
      return out
    }
    if (typeof opts === 'boolean') {return { dryRun: opts }}
    return {}
  }

  const withScope = (opts: unknown, scope: string): Dict => {
    const out = asOptionObject(opts)
    out.scope = scope
    return out
  }

  const parseJson = (text: unknown): unknown => {
    if (typeof text !== 'string') {return text}
    const raw = text.trim()
    if (!raw) {return text}
    try {
      return JSON.parse(raw)
    } catch {
      // 继续宽松解析
    }
    let body = raw
      .replace(/^```(?:json|JSON)?\s*/u, '')
      .replace(/\s*```$/u, '')
      .trim()
    try {
      return JSON.parse(body)
    } catch {
      // 截取首个 JSON 候选
    }
    const startObj = body.search(/[[{]/u)
    if (startObj > 0) {body = body.slice(startObj)}
    const lastBrace = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'))
    if (lastBrace >= 0) {body = body.slice(0, lastBrace + 1)}
    const cleaned = body.replace(/,\s*([}\]])/gu, '$1')
    try {
      return JSON.parse(cleaned)
    } catch {
      // 再尝试单引号
    }
    try {
      return JSON.parse(cleaned.replace(/'/g, '"'))
    } catch {
      return text
    }
  }

  const patchPointer = (pointer: unknown): string[] | null => {
    if (typeof pointer !== 'string') {return null}
    if (pointer === '' || pointer === '/') {return pointer === '' ? [] : ['']}
    if (!pointer.startsWith('/')) {return null}
    return pointer.slice(1).split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
  }

  const jsonPatchApply = (dest: unknown, change: unknown): unknown => {
    let root = clone(dest === undefined ? {} : dest)
    const ops = Array.isArray(change) ? change : []
    for (const raw of ops) {
      if (!isPlainObject(raw)) {continue}
      const op = String(raw.op || '').toLowerCase()
      const pathParts = patchPointer(raw.path)
      if (!pathParts) {continue}
      if (op === 'add' || op === 'replace') {
        const value = clone(raw.value)
        if (!pathParts.length) {
          root = value
          continue
        }
        let parent: unknown = root
        for (const part of pathParts.slice(0, -1)) {
          if (!parent || typeof parent !== 'object') {parent = undefined; break}
          if (!Object.prototype.hasOwnProperty.call(parent, part)) {
            if (op === 'replace') {parent = undefined; break}
            ;(parent as Dict)[part] = {}
          }
          parent = (parent as Dict)[part]
        }
        if (!parent || typeof parent !== 'object') {continue}
        const last = pathParts[pathParts.length - 1]
        if (Array.isArray(parent)) {
          const index = last === '-' ? parent.length : Number(last)
          if (!Number.isInteger(index) || index < 0) {continue}
          if (op === 'replace') {
            if (index < parent.length) {parent[index] = value}
          } else {
            parent.splice(Math.min(index, parent.length), 0, value)
          }
        } else {
          ;(parent as Dict)[last] = value
        }
      } else if (op === 'remove') {
        if (!pathParts.length) {
          root = {}
          continue
        }
        let parent: unknown = root
        for (const part of pathParts.slice(0, -1)) {
          if (!parent || typeof parent !== 'object') {parent = undefined; break}
          parent = (parent as Dict)[part]
        }
        if (!parent || typeof parent !== 'object') {continue}
        const last = pathParts[pathParts.length - 1]
        if (Array.isArray(parent)) {
          const index = Number(last)
          if (Number.isInteger(index) && index >= 0 && index < parent.length) {
            parent.splice(index, 1)
          }
        } else {
          Reflect.deleteProperty(parent, last)
        }
      } else if (op === 'copy' || op === 'move') {
        const fromParts = patchPointer(raw.from)
        if (!fromParts) {continue}
        let source: unknown = root
        for (const part of fromParts) {
          if (!source || typeof source !== 'object') {source = undefined; break}
          source = (source as Dict)[part]
        }
        if (source === undefined) {continue}
        const copied = clone(source)
        if (op === 'move') {
          let parent: unknown = root
          for (const part of fromParts.slice(0, -1)) {
            if (!parent || typeof parent !== 'object') {parent = undefined; break}
            parent = (parent as Dict)[part]
          }
          if (parent && typeof parent === 'object') {
            const lastFrom = fromParts[fromParts.length - 1]
            if (Array.isArray(parent)) {
              const idx = Number(lastFrom)
              if (Number.isInteger(idx) && idx >= 0 && idx < parent.length) {parent.splice(idx, 1)}
            } else {
              Reflect.deleteProperty(parent, lastFrom)
            }
          }
        }
        if (!pathParts.length) {
          root = copied
          continue
        }
        let parent: unknown = root
        for (const part of pathParts.slice(0, -1)) {
          if (!parent || typeof parent !== 'object') {parent = undefined; break}
          if (!Object.prototype.hasOwnProperty.call(parent, part)) {(parent as Dict)[part] = {}}
          parent = (parent as Dict)[part]
        }
        if (!parent || typeof parent !== 'object') {continue}
        const last = pathParts[pathParts.length - 1]
        if (Array.isArray(parent)) {
          const idx = last === '-' ? parent.length : Number(last)
          if (Number.isInteger(idx) && idx >= 0) {parent.splice(Math.min(idx, parent.length), 0, copied)}
        } else {
          ;(parent as Dict)[last] = copied
        }
      }
    }
    return root
  }

  async function run(payload: RunnerPayload): Promise<void> {
  const started = Date.now()
  const cells = Array.isArray(payload.cells) ? payload.cells.slice(0, 500) : []
  const context_ = payload.context || {}
  // 卡片世界书 EJS 会调用 globalThis.DALPhoneMainline.read() 取手机往来；
  // 服务端把作者面板同步的主线摘要放进 context.phoneMainline。
  const phoneMainline = typeof context_.phoneMainline === 'string' ? context_.phoneMainline : ''
  const phoneBridge = { read: async () => phoneMainline }
  ;(window as unknown as { DALPhoneMainline: unknown }).DALPhoneMainline = phoneBridge
  ;(globalThis as unknown as { DALPhoneMainline: unknown }).DALPhoneMainline = phoneBridge

  const scopes: Record<string, Dict> = {
    message: asDict(clone(context_.scopes?.message)),
    local: asDict(clone(context_.scopes?.local)),
    global: asDict(clone(context_.scopes?.global)),
    cache: asDict(clone(context_.scopes?.cache)),
    initial: asDict(
      mergeDeep(asDict(clone(context_.initial)), asDict(clone(context_.scopes?.initial)))
    ),
  }
  const readonly = asDict(clone(context_.readonly))
  const defaultScopeRaw =
    typeof context_.defaultScope === 'string' ? context_.defaultScope.trim().toLowerCase() : ''
  const contextDefault = VALID_SCOPES[defaultScopeRaw] ? defaultScopeRaw : ''
  const messageId = String(context_.messageId || '')

  const rawCharContext = context_.char
  const char = typeof rawCharContext === 'string'
    ? { name: rawCharContext }
    : asDict(rawCharContext)
  const rawUserContext = context_.user
  const user = typeof rawUserContext === 'string'
    ? { name: rawUserContext }
    : asDict(rawUserContext)
  const group = Array.isArray(context_.group) ? context_.group : []
  const chat = Array.isArray(context_.chat) ? context_.chat.filter(isPlainObject) : []

  const mergeSources = (list: unknown[]): Dict => {
    let out: Dict = {}
    for (const src of list) {
      if (!src || typeof src !== 'object') {continue}
      out = mergeInto(out, src) as Dict
    }
    return out
  }

  const merged = (): Dict =>
    mergeSources([scopes.initial, readonly, scopes.global, scopes.local, scopes.message, scopes.cache])

  // 临时 cache 在单次执行开始时装入当前变量视图（模拟上游 variables 缓存），
  // 之后每次 setvar 都会同步更新 cache；cache 写入不产生服务端 op。
  const seededCache = mergeSources([
    scopes.initial,
    readonly,
    scopes.global,
    scopes.local,
    scopes.message,
    scopes.cache,
  ])
  for (const key of Object.keys(scopes.cache)) {Reflect.deleteProperty(scopes.cache, key)}
  for (const key of Object.keys(seededCache)) {scopes.cache[key] = seededCache[key]}

  const getScope = (name: string): Dict => scopes[name] || scopes.local

  const resolveReadScope = (po: Dict): string => {
    if (po.scope) {
      const raw = String(po.scope)
      if (VALID_SCOPES[raw]) {return raw}
    }
    // 上游 getvar 默认 scope='cache'；本地调用方通过 defaultScope 指定默认作用域。
    return contextDefault || 'cache'
  }

  const resolveWriteScope = (po: Dict): string => {
    if (po.scope) {
      const raw = String(po.scope)
      if (VALID_SCOPES[raw]) {return raw}
    }
    // 上游 setvar 默认 scope='message'；本地 defaultScope 优先。
    return contextDefault || 'message'
  }

  const resultFor = (po: Dict, oldValue: unknown, newValue: unknown): unknown => {
    const mode = po.results || 'new'
    if (mode === 'old') {return clone(oldValue)}
    if (mode === 'fullcache') {return clone(merged())}
    return clone(newValue)
  }

  const preparationBlocked = (po: Dict): boolean =>
    context_.runType === 'preparation' && po.dryRun !== true

  const checkFlags = (flags: unknown, pathParts: string[], scopeObj: Dict): boolean => {
    const flag = typeof flags === 'string' ? flags : ''
    if (!flag || flag === 'n') {return true}
    const cacheHas = pathParts.length
      ? hasPath(scopes.cache, pathParts)
      : Object.keys(scopes.cache).length > 0
    const scopeHas = pathParts.length
      ? hasPath(scopeObj, pathParts)
      : Object.keys(scopeObj).length > 0
    if (flag === 'nx') {return !cacheHas}
    if (flag === 'xx') {return cacheHas}
    if (flag === 'nxs') {return !scopeHas}
    if (flag === 'xxs') {return scopeHas}
    return true
  }

  const syncCacheSet = (pathParts: string[], value: unknown): void => {
    if (!pathParts.length) {return}
    setPath(scopes.cache, pathParts, clone(value))
  }

  const syncCacheUnset = (pathParts: string[]): void => {
    if (!pathParts.length) {return}
    unsetPath(scopes.cache, pathParts)
  }

  const replaceScopeTree = (scopeObj: Dict, value: unknown): void => {
    for (const key of Object.keys(scopeObj)) {Reflect.deleteProperty(scopeObj, key)}
    if (!value || typeof value !== 'object') {return}
    const source = clone(value) as Dict
    for (const key of Object.keys(source)) {
      if (!isForbidden(key)) {scopeObj[key] = source[key]}
    }
  }

  const readFromScope = (scope: string, pathParts: string[]): unknown => {
    const scopeObj = getScope(scope)
    let value = pathParts.length ? getPath(scopeObj, pathParts) : scopeObj
    if (value === undefined && scope !== 'initial') {
      value = pathParts.length ? getPath(scopes.initial, pathParts) : scopes.initial
    }
    if (value === undefined) {
      value = pathParts.length ? getPath(readonly, pathParts) : readonly
    }
    return value
  }

  const ops: Array<Dict> = []
  const errors: Array<{ cellId?: string; message: string }> = []
  const results: Record<string, string> = {}
  const pushOp = (op: Dict): void => {
    if (ops.length >= MAX_OPS) {return}
    ops.push(op)
  }

  const getvar = (name: unknown, opts?: unknown): unknown => {
    const po = parseOptions(opts)
    const scope = resolveReadScope(po)
    const withMsg = asDict(po.withMsg)
    if (scope === 'message' && withMsg.id != null) {
      let id = String(withMsg.id)
      const numericId = Number(id)
      if (Number.isFinite(numericId) && numericId < 0) {
        id = String(chat.length + numericId)
      }
      if (id !== messageId) {return getMessageVarWithId(id, name, opts)}
    }
    const path = toPath(name)
    if (path === null && name != null) {return undefined}
    const pathParts = path || []
    const value = readFromScope(scope, pathParts)
    if (value === undefined && po.hasDefaults) {
      return po.clone ? clone(po.defaults) : po.defaults
    }
    return po.clone ? clone(value) : value
  }

  const writeCore = (name: unknown, value: unknown, po: Dict, scope: string): unknown => {
    if (preparationBlocked(po)) {return undefined}
    const scopeObj = getScope(scope)
    const path = toPath(name)
    if (path === null && name != null) {return undefined}
    const pathParts = path || []
    if (!checkFlags(po.flags, pathParts, scopeObj)) {return undefined}
    if (!pathParts.length) {
      const oldTree = clone(scopeObj)
      const nextTree = po.merge ? mergeDeep(oldTree, value) : clone(value)
      if (!nextTree || typeof nextTree !== 'object') {return undefined}
      replaceScopeTree(scopeObj, nextTree)
      if (scope !== 'cache') {
        const oldMap = asDict(oldTree)
        const newMap = asDict(nextTree)
        for (const key of Object.keys(oldMap)) {
          if (!Object.prototype.hasOwnProperty.call(newMap, key)) {unsetPath(scopes.cache, [key])}
        }
        for (const key of Object.keys(newMap)) {setPath(scopes.cache, [key], clone(newMap[key]))}
      }
      if (SERVER_SCOPES[scope]) {
        const oldMap = asDict(oldTree)
        const newMap = asDict(nextTree)
        for (const key of Object.keys(oldMap)) {
          if (!Object.prototype.hasOwnProperty.call(newMap, key)) {
            pushOp({ op: 'vars.unset', scope, path: key })
          }
        }
        for (const key of Object.keys(newMap)) {
          pushOp({ op: 'vars.set', scope, path: key, value: clone(newMap[key]) })
        }
      }
      return resultFor(po, oldTree, nextTree)
    }
    const oldValue = getPath(scopeObj, pathParts)
    const oldSnapshot = clone(oldValue)
    let nextValue: unknown
    if (po.merge) {
      nextValue = po.merge === 'shallow' ? shallowMerge(oldValue, value) : mergeDeep(oldValue, value)
    } else {
      nextValue = clone(value)
    }
    setPath(scopeObj, pathParts, nextValue)
    if (scope !== 'cache') {syncCacheSet(pathParts, nextValue)}
    if (SERVER_SCOPES[scope]) {
      pushOp({ op: 'vars.set', scope, path: pathParts.join('.'), value: clone(nextValue) })
    }
    return resultFor(po, oldSnapshot, nextValue)
  }

  const setvar = (name: unknown, value: unknown, opts?: unknown): unknown => {
    const po = parseOptions(opts)
    return writeCore(name, value, po, resolveWriteScope(po))
  }

  const unsetCore = (name: unknown, index: unknown, po: Dict, scope: string): unknown => {
    if (preparationBlocked(po)) {return undefined}
    const scopeObj = getScope(scope)
    const path = toPath(name)
    if (path === null && name != null) {return undefined}
    const pathParts = path || []
    if (!checkFlags(po.flags, pathParts, scopeObj)) {return undefined}
    if (!pathParts.length) {
      const oldTree = clone(scopeObj)
      replaceScopeTree(scopeObj, {})
      if (scope !== 'cache') {
        for (const key of Object.keys(asDict(oldTree))) {unsetPath(scopes.cache, [key])}
      }
      if (SERVER_SCOPES[scope]) {
        for (const key of Object.keys(asDict(oldTree))) {
          pushOp({ op: 'vars.unset', scope, path: key })
        }
      }
      return resultFor(po, oldTree, undefined)
    }
    const oldValue = getPath(scopeObj, pathParts)
    if (index === undefined || index === null) {
      if (!hasPath(scopeObj, pathParts)) {return undefined}
      const oldSnapshot = clone(oldValue)
      unsetPath(scopeObj, pathParts)
      if (scope !== 'cache') {syncCacheUnset(pathParts)}
      if (SERVER_SCOPES[scope]) {
        pushOp({ op: 'vars.unset', scope, path: pathParts.join('.') })
      }
      return resultFor(po, oldSnapshot, undefined)
    }
    if (oldValue === undefined) {return undefined}
    let nextValue: unknown
    if (Array.isArray(oldValue)) {
      const arr = clone(oldValue) as unknown[]
      let idx = Number(index)
      if (!Number.isInteger(idx)) {return undefined}
      if (idx < 0) {idx = arr.length + idx}
      if (idx < 0 || idx >= arr.length) {return undefined}
      arr.splice(idx, 1)
      nextValue = arr
    } else if (typeof oldValue === 'string') {
      let idx = Number(index)
      if (!Number.isInteger(idx)) {return undefined}
      if (idx < 0) {idx = oldValue.length + idx}
      if (idx < 0 || idx >= oldValue.length) {return undefined}
      nextValue = oldValue.slice(0, idx) + oldValue.slice(idx + 1)
    } else if (isPlainObject(oldValue)) {
      const obj = clone(oldValue) as Dict
      const key = String(index)
      if (!Object.prototype.hasOwnProperty.call(obj, key)) {return undefined}
      Reflect.deleteProperty(obj, key)
      nextValue = obj
    } else {
      return undefined
    }
    const oldSnapshot = clone(oldValue)
    setPath(scopeObj, pathParts, nextValue)
    if (scope !== 'cache') {syncCacheSet(pathParts, nextValue)}
    if (SERVER_SCOPES[scope]) {
      pushOp({ op: 'vars.set', scope, path: pathParts.join('.'), value: clone(nextValue) })
    }
    return resultFor(po, oldSnapshot, nextValue)
  }

  const unsetvar = (name: unknown, opts?: unknown): unknown => {
    const po = parseOptions(opts)
    return unsetCore(name, undefined, po, resolveWriteScope(po))
  }

  const delvar = (name: unknown, index?: unknown, opts?: unknown): unknown => {
    let idx = index
    let options = opts
    if (isPlainObject(idx) && options === undefined) {
      options = idx
      idx = undefined
    }
    const po = parseOptions(options)
    return unsetCore(name, idx, po, resolveWriteScope(po))
  }

  const hasvar = (name: unknown, opts?: unknown): boolean => {
    const po = parseOptions(opts)
    const scope = resolveReadScope(po)
    const path = toPath(name)
    if (path === null && name != null) {return false}
    const pathParts = path || []
    if (!pathParts.length) {
      return Object.keys(getScope(scope)).length > 0 ||
        Object.keys(scopes.initial).length > 0 ||
        Object.keys(readonly).length > 0
    }
    return readFromScope(scope, pathParts) !== undefined
  }

  const insertCore = (
    name: unknown,
    value: unknown,
    index: unknown,
    po: Dict,
    scope: string
  ): unknown => {
    if (preparationBlocked(po)) {return undefined}
    const scopeObj = getScope(scope)
    const path = toPath(name)
    if (path === null || !path.length) {return undefined}
    const pathParts = path
    if (!checkFlags(po.flags, pathParts, scopeObj)) {return undefined}
    const oldValue = getPath(scopeObj, pathParts)
    let nextValue: unknown
    if (Array.isArray(oldValue)) {
      const arr = clone(oldValue) as unknown[]
      let idx = index === undefined || index === null ? arr.length : Number(index)
      if (!Number.isInteger(idx)) {return undefined}
      if (idx < 0) {idx = arr.length + idx}
      if (idx < 0 || idx > arr.length) {return undefined}
      arr.splice(idx, 0, clone(value))
      nextValue = arr
    } else if (typeof oldValue === 'string') {
      let idx = index === undefined || index === null ? oldValue.length : Number(index)
      if (!Number.isInteger(idx)) {return undefined}
      if (idx < 0) {idx = oldValue.length + idx}
      if (idx < 0 || idx > oldValue.length) {return undefined}
      nextValue = oldValue.slice(0, idx) + String(value ?? '') + oldValue.slice(idx)
    } else if (isPlainObject(oldValue)) {
      if (index === undefined || index === null) {return undefined}
      const obj = clone(oldValue) as Dict
      const key = String(index)
      if (isForbidden(key)) {return undefined}
      obj[key] = clone(value)
      nextValue = obj
    } else {
      return undefined
    }
    const oldSnapshot = clone(oldValue)
    setPath(scopeObj, pathParts, nextValue)
    if (scope !== 'cache') {syncCacheSet(pathParts, nextValue)}
    if (SERVER_SCOPES[scope]) {
      pushOp({ op: 'vars.set', scope, path: pathParts.join('.'), value: clone(nextValue) })
    }
    return resultFor(po, oldSnapshot, nextValue)
  }

  const insvar = (name: unknown, value: unknown, index?: unknown, opts?: unknown): unknown => {
    let idx = index
    let options = opts
    if (isPlainObject(idx) && options === undefined) {
      options = idx
      idx = undefined
    }
    const po = parseOptions(options)
    return insertCore(name, value, idx, po, resolveWriteScope(po))
  }

  const numeric = (
    name: unknown,
    delta: unknown,
    opts: unknown,
    sign: number,
    forcedScope?: string
  ): unknown => {
    let value = delta
    let options = opts
    if (isPlainObject(value) && options === undefined) {
      options = value
      value = undefined
    }
    const po = parseOptions(options)
    let inScope: string
    let outScope: string
    if (forcedScope) {
      inScope = forcedScope
      outScope = forcedScope
    } else if (po.scope) {
      const sc = VALID_SCOPES[String(po.scope)] ? String(po.scope) : (contextDefault || 'message')
      inScope = sc
      outScope = sc
    } else if (po.inscope || po.outscope) {
      inScope = VALID_SCOPES[String(po.inscope)]
        ? String(po.inscope)
        : (contextDefault || 'cache')
      outScope = VALID_SCOPES[String(po.outscope)]
        ? String(po.outscope)
        : (contextDefault || 'message')
    } else if (contextDefault) {
      inScope = contextDefault
      outScope = contextDefault
    } else {
      // 上游默认 inscope='cache', outscope='message'
      inScope = 'cache'
      outScope = 'message'
    }
    const readOpts: Dict = {
      scope: inScope,
      defaults: po.hasDefaults ? po.defaults : 0,
    }
    const currentRaw = getvar(name, readOpts)
    let base = Number(currentRaw)
    if (!Number.isFinite(base)) {base = 0}
    const stepRaw = value === undefined || value === null ? 1 : Number(value)
    const step = Number.isFinite(stepRaw) ? stepRaw : 1
    let next = Math.round((base + step * sign) * 1e10) / 1e10
    if (po.min != null) {next = Math.max(Number(po.min), next)}
    if (po.max != null) {next = Math.min(Number(po.max), next)}
    const writePo = Object.assign({}, po, { scope: outScope })
    return writeCore(name, next, writePo, outScope)
  }

  const incvar = (name: unknown, delta?: unknown, opts?: unknown): unknown =>
    numeric(name, delta, opts, 1)
  const decvar = (name: unknown, delta?: unknown, opts?: unknown): unknown =>
    numeric(name, delta, opts, -1)

  const readMessageBucket = (id: string): Dict | null => {
    if (!id || id === messageId) {return scopes.message}
    const nested = scopes.message[id]
    if (isPlainObject(nested)) {return nested}
    const idx = Number(id)
    const chatIndex = Number.isInteger(idx)
      ? (idx < 0 ? chat.length + idx : idx)
      : -1
    const item = chatIndex >= 0 && chatIndex < chat.length ? chat[chatIndex] : null
    if (item) {
      const extra = asDict(item.extra)
      if (isPlainObject(extra.variables)) {return extra.variables}
      if (isPlainObject(item.variables)) {return item.variables}
    }
    return null
  }

  const getMessageVarWithId = (id: string, key: unknown, opts: unknown): unknown => {
    const po = parseOptions(opts)
    const path = toPath(key)
    if (path === null && key != null) {return undefined}
    const pathParts = path || []
    const bucket = readMessageBucket(id)
    let value: unknown
    if (bucket) {
      value = pathParts.length ? getPath(bucket, pathParts) : bucket
    }
    if (value === undefined && pathParts.length) {value = getPath(scopes.initial, pathParts)}
    if (value === undefined) {value = pathParts.length ? getPath(readonly, pathParts) : readonly}
    if (value === undefined && id && id === messageId) {
      value = pathParts.length ? getPath(scopes.message, pathParts) : scopes.message
    }
    if (value === undefined && po.hasDefaults) {
      return po.clone ? clone(po.defaults) : po.defaults
    }
    return po.clone ? clone(value) : value
  }

  const isRecognizedSimpleOption = (value: string): boolean => {
    const simple = value.trim().toLowerCase()
    return Boolean(VALID_SCOPES[simple] || FLAG_OPTIONS[simple] || RESULT_OPTIONS[simple])
  }

  const getMessageVar = (key: unknown, opts?: unknown): unknown => {
    // 旧签名 getMessageVar(messageId, name) 兼容
    if (typeof opts === 'string' && !isRecognizedSimpleOption(opts)) {
      const id = String(key ?? '')
      if (
        id === messageId ||
        /^\d+$/.test(id) ||
        Object.prototype.hasOwnProperty.call(scopes.message, id)
      ) {
        return getMessageVarWithId(id, opts, {})
      }
    }
    const po = parseOptions(opts)
    const withMsg = asDict(po.withMsg)
    if (withMsg.id != null) {
      let id = String(withMsg.id)
      const numericId = Number(id)
      if (Number.isFinite(numericId) && numericId < 0) {
        id = String(chat.length + numericId)
      }
      if (id !== messageId) {return getMessageVarWithId(id, key, opts)}
    }
    return getvar(key, withScope(opts, 'message'))
  }

  const looksLikeOptionObject = (value: unknown): boolean => {
    if (!isPlainObject(value)) {return false}
    return [
      'scope',
      'flags',
      'results',
      'defaults',
      'merge',
      'dryRun',
      'noCache',
      'clone',
      'withMsg',
      'min',
      'max',
      'inscope',
      'outscope',
      'index',
    ].some((key) => Object.prototype.hasOwnProperty.call(value, key))
  }

  const setMessageVar = (key: unknown, value?: unknown, options?: unknown): unknown => {
    const id = String(key ?? '')
    const looksLikeOldId =
      id === messageId ||
      /^\d+$/.test(id) ||
      Object.prototype.hasOwnProperty.call(scopes.message, id)
    // 旧签名 setMessageVar(messageId, name, value) 兼容
    if (
      arguments.length >= 3 &&
      typeof value === 'string' &&
      looksLikeOldId &&
      !looksLikeOptionObject(options)
    ) {
      if (!id || id === messageId) {
        return setvar(value, options, { scope: 'message' })
      }
      const bucket = asDict(scopes.message[id])
      setPath(bucket, toPath(value) || [], clone(options))
      scopes.message[id] = bucket
      return clone(options)
    }
    return setvar(key, value, withScope(options, 'message'))
  }

  const getScopedVar = (scope: string, key: unknown, opts?: unknown): unknown =>
    getvar(key, withScope(opts, scope))
  const setScopedVar = (scope: string, key: unknown, value: unknown, opts?: unknown): unknown =>
    setvar(key, value, withScope(opts, scope))
  const delScopedVar = (
    scope: string,
    key: unknown,
    index?: unknown,
    opts?: unknown
  ): unknown => {
    let idx = index
    let options = opts
    if (isPlainObject(idx) && options === undefined) {
      options = idx
      idx = undefined
    }
    return unsetCore(key, idx, parseOptions(withScope(options, scope)), scope)
  }
  const insertScopedVar = (
    scope: string,
    key: unknown,
    value: unknown,
    index?: unknown,
    opts?: unknown
  ): unknown => {
    let idx = index
    let options = opts
    if (isPlainObject(idx) && options === undefined) {
      options = idx
      idx = undefined
    }
    return insertCore(key, value, idx, parseOptions(withScope(options, scope)), scope)
  }

  const patchVariables = (key: unknown, change: unknown, opts?: unknown): unknown => {
    const po = parseOptions(opts)
    const scope = resolveWriteScope(po)
    const scopeObj = getScope(scope)
    const path = toPath(key)
    if (path === null && key != null) {return undefined}
    const pathParts = path || []
    const oldValue = pathParts.length ? getPath(scopeObj, pathParts) : scopeObj
    const base = oldValue === undefined ? {} : oldValue
    const nextValue = jsonPatchApply(base, change)
    const writePo = Object.assign({}, po, { merge: false, scope })
    return pathParts.length
      ? writeCore(key, nextValue, writePo, scope)
      : writeCore(null, nextValue, writePo, scope)
  }

  // ── 世界书 / 角色 / 预设 / 聊天读取 ───────────────────────────────

  const worldEntryList = (): Array<{ entry: Dict; book: string }> => {
    const out: Array<{ entry: Dict; book: string }> = []
    const source =
      context_.worldbook ??
      context_.worldbooks ??
      context_.worldInfo ??
      (context_ as Dict).lore
    if (!source || typeof source !== 'object') {return out}
    const pushEntries = (entries: unknown, bookName: unknown): void => {
      if (!Array.isArray(entries)) {return}
      for (const item of entries) {
        if (!isPlainObject(item)) {continue}
        const book = String(
          item.world ?? item.worldbook ?? item.book ?? bookName ?? ''
        )
        out.push({ entry: item, book })
      }
    }
    if (Array.isArray(source)) {
      for (const item of source) {
        if (!isPlainObject(item)) {continue}
        if (Array.isArray(item.entries)) {
          pushEntries(item.entries, item.name ?? item.world ?? item.worldbook ?? '')
        } else {
          pushEntries([item], item.world ?? item.worldbook ?? item.book ?? '')
        }
      }
    } else if (isPlainObject(source)) {
      if (Array.isArray(source.entries)) {
        pushEntries(source.entries, source.name ?? '')
      } else {
        for (const key of Object.keys(source)) {
          const val = source[key]
          if (Array.isArray(val)) {
            pushEntries(val, key)
          } else if (isPlainObject(val) && Array.isArray(val.entries)) {
            pushEntries(val.entries, val.name ?? key)
          } else if (isPlainObject(val)) {
            pushEntries([val], key)
          }
        }
      }
    }
    return out
  }

  const worldEntries = worldEntryList()

  const selectBookEntries = (lorebook: unknown): Array<{ entry: Dict; book: string }> => {
    const book = lorebook == null ? '' : String(lorebook).trim()
    if (!book) {return worldEntries}
    const lower = book.toLowerCase()
    const named = worldEntries.filter(
      (item) => item.book && item.book.toLowerCase() === lower
    )
    if (named.length) {return named}
    const anyBook = worldEntries.some((item) => Boolean(item.book))
    return anyBook ? [] : worldEntries
  }

  const matchWorldEntry = (item: { entry: Dict }, title: unknown): boolean => {
    const entry = item.entry
    const candidates: string[] = []
    if (entry.uid != null) {candidates.push(String(entry.uid))}
    if (entry.comment != null) {candidates.push(String(entry.comment))}
    if (entry.title != null) {candidates.push(String(entry.title))}
    if (entry.memo != null) {candidates.push(String(entry.memo))}
    if (Array.isArray(entry.key)) {
      for (const key of entry.key) {candidates.push(String(key))}
    } else if (typeof entry.key === 'string') {
      for (const key of entry.key.split(/[,，]/)) {candidates.push(key.trim())}
    }
    if (Array.isArray(entry.keys)) {
      for (const key of entry.keys) {candidates.push(String(key))}
    }
    if (title instanceof RegExp) {
      return candidates.some((candidate) => {
        title.lastIndex = 0
        return title.test(candidate)
      })
    }
    if (typeof title === 'number') {
      return entry.uid != null && Number(entry.uid) === title
    }
    const needle = String(title ?? '')
    if (!needle) {return false}
    return candidates.some((candidate) => candidate === needle)
  }

  const parseGetwiArgs = (args: unknown[]): { book: string; title: unknown; data: Dict } => {
    if (args.length >= 3) {
      return {
        book: args[0] == null ? '' : String(args[0]),
        title: args[1],
        data: asDict(args[2]),
      }
    }
    if (args.length === 2) {
      const second = args[1]
      if (isPlainObject(second)) {
        return { book: '', title: args[0], data: second }
      }
      return {
        book: args[0] == null ? '' : String(args[0]),
        title: second,
        data: {},
      }
    }
    if (args.length === 1) {
      return { book: '', title: args[0], data: {} }
    }
    return { book: '', title: '', data: {} }
  }

  const selectActivatedEntries = (
    entries: unknown,
    keywords: unknown,
    condition?: unknown
  ): Dict[] => {
    const list = Array.isArray(entries) ? entries.filter(isPlainObject) : []
    const cond = asDict(condition)
    const keywordText = Array.isArray(keywords)
      ? keywords.map((item) => String(item)).join('\n')
      : String(keywords ?? '')
    const lowerText = keywordText.toLowerCase()
    const keysOf = (entry: Dict): string[] => {
      if (Array.isArray(entry.key)) {return entry.key.map((item) => String(item)).filter(Boolean)}
      if (typeof entry.key === 'string') {
        return entry.key.split(/[,，]/).map((item) => item.trim()).filter(Boolean)
      }
      if (Array.isArray(entry.keys)) {return entry.keys.map((item) => String(item)).filter(Boolean)}
      return []
    }
    return list.filter((entry) => {
      if (cond.constant != null && Boolean(entry.constant) !== Boolean(cond.constant)) {return false}
      if (cond.disabled != null) {
        const disabled = Boolean(entry.disable ?? entry.disabled)
        if (disabled !== Boolean(cond.disabled)) {return false}
      }
      if (cond.vectorized != null && Boolean(entry.vectorized) !== Boolean(cond.vectorized)) {
        return false
      }
      if (entry.constant) {return true}
      const keys = keysOf(entry)
      if (!keys.length) {return false}
      const caseSensitive = Boolean(entry.caseSensitive)
      const haystack = caseSensitive ? keywordText : lowerText
      const matchKey = (key: string): boolean => {
        const needle = caseSensitive ? key : key.toLowerCase()
        return haystack.includes(needle)
      }
      if (!keys.some(matchKey)) {return false}
      const secondary = Array.isArray(entry.keysecondary)
        ? entry.keysecondary.map((item) => String(item)).filter(Boolean)
        : typeof entry.keysecondary === 'string'
          ? entry.keysecondary.split(/[,，]/).map((item) => item.trim()).filter(Boolean)
          : []
      if (entry.selective && secondary.length) {
        const logic = Number(entry.selectiveLogic ?? 0)
        const matches = secondary.map(matchKey)
        if (logic === 0) {return matches.some(Boolean)}
        if (logic === 1) {return !matches.some(Boolean)}
        if (logic === 2) {return !matches.some(Boolean)}
        if (logic === 3) {return matches.every(Boolean)}
      }
      return true
    }).map((entry) => clone(entry) as Dict)
  }

  // ── 递归模板 / 上下文 ────────────────────────────────────────────

  let evalDepth = 0
  let currentContext: Dict | null = null

  const escapeRaw = (value: unknown): string => String(value ?? '')

  const makeContext = (extra?: unknown, options?: unknown): Dict => {
    const ctx = Object.create(api) as Dict
    const hasExtraVariables = isPlainObject(extra) &&
      Object.prototype.hasOwnProperty.call(extra, 'variables')
    const extraVariables = hasExtraVariables ? (extra as Dict).variables : undefined
    ctx.char = char
    ctx.user = user
    ctx.group = group
    ctx.chat = chat
    ctx._ = lodashShim
    ctx.lodash = lodashShim
    ctx.faker = fakerShim
    ctx.charName = String(char.name || context_.characterName || '')
    ctx.userName = String(user.name || context_.userName || '')
    ctx.chatId = String(context_.chatId || '')
    ctx.characterId = context_.characterId == null ? 0 : context_.characterId
    ctx.lastMessageId = context_.lastMessageId != null
      ? context_.lastMessageId
      : chat.length - 1
    ctx.message_id = messageId
    ctx.runType = context_.runType || (context_.escapeOutput === false ? 'generate' : 'render')
    if (context_.model != null) {ctx.model = context_.model}
    if (context_.generateType != null) {ctx.generateType = context_.generateType}
    if (context_.charLoreBook != null) {ctx.charLoreBook = context_.charLoreBook}
    if (context_.userLoreBook != null) {ctx.userLoreBook = context_.userLoreBook}
    if (context_.chatLoreBook != null) {ctx.chatLoreBook = context_.chatLoreBook}
    let lastUser: Dict | null = null
    let lastChar: Dict | null = null
    let lastUserId = -1
    let lastCharId = -1
    for (let i = 0; i < chat.length; i += 1) {
      const role = chatRole(chat[i])
      if (role === 'user') {lastUser = chat[i]; lastUserId = i}
      else if (role === 'assistant') {lastChar = chat[i]; lastCharId = i}
    }
    ctx.lastUserMessageId = lastUserId
    ctx.lastCharMessageId = lastCharId
    ctx.lastUserMessage = lastUser ? chatContent(lastUser) : ''
    ctx.lastCharMessage = lastChar ? chatContent(lastChar) : ''
    Object.defineProperty(ctx, 'variables', {
      get: () => (hasExtraVariables ? extraVariables : merged()),
      enumerable: true,
      configurable: true,
    })
    if (isPlainObject(extra)) {
      for (const key of Object.keys(extra)) {
        if (key === 'variables') {continue}
        ctx[key] = extra[key]
      }
    }
    const opts = asDict(options)
    const ejsOptions = asDict(opts.options)
    if (typeof opts.escaper === 'function') {
      ctx.__escape = opts.escaper
    } else if (typeof ejsOptions.escape === 'function') {
      ctx.__escape = ejsOptions.escape
    } else if (!Object.prototype.hasOwnProperty.call(ctx, '__escape') && context_.escapeOutput === false) {
      ctx.__escape = escapeRaw
    }
    // with_context_disabled：本地运行时没有打包 EJS 的参数解包路径，
    // 仍以等价的 with 作用域执行（保持默认行为不崩）。
    return ctx
  }

  async function evalTemplate(
    content: unknown,
    data?: unknown,
    options?: unknown
  ): Promise<string> {
    const text = String(content == null ? '' : content)
    if (evalDepth >= 3) {return text}
    evalDepth += 1
    const previous = currentContext
    try {
      const extra = isPlainObject(data) ? data : {}
      const ctx = makeContext(extra, options)
      currentContext = ctx
      let features: Dict | null = null
      try {
        const ejsTemplate = (globalThis as any).EjsTemplate
        if (ejsTemplate && typeof ejsTemplate.getFeatures === 'function') {
          features = ejsTemplate.getFeatures()
        }
      } catch {
        features = null
      }
      const withContextDisabled =
        ctx.with_context_disabled === true ||
        (options as Dict | undefined)?.with_context_disabled === true ||
        features?.with_context_disabled === true
      return await runtime.render(
        text,
        ctx,
        withContextDisabled ? { withContextDisabled: true } : undefined
      )
    } finally {
      evalDepth -= 1
      currentContext = previous
    }
  }

  const getwi = async (...args: unknown[]): Promise<string> => {
    const { book, title, data } = parseGetwiArgs(args)
    const entries = selectBookEntries(book)
    const found = entries.find((item) => matchWorldEntry(item, title))
    if (!found) {return ''}
    const entry = found.entry
    const content = String(entry.content ?? entry.text ?? entry.value ?? '')
    if (!/<%/.test(content)) {return content}
    try {
      return await evalTemplate(content, data)
    } catch {
      return content
    }
  }

  const getWorldInfoData = async (name?: unknown): Promise<Dict[]> =>
    selectBookEntries(name).map((item) => clone(item.entry) as Dict)

  const getWorldInfoActivatedData = async (
    name?: unknown,
    keywords?: unknown,
    condition?: unknown
  ): Promise<Dict[]> => {
    const raw = selectBookEntries(name).map((item) => item.entry)
    return selectActivatedEntries(raw, keywords, condition)
  }

  const getEnabledWorldInfoEntries = async (..._args: unknown[]): Promise<Dict[]> =>
    worldEntries.map((item) => clone(item.entry) as Dict)

  const activewi = async (...args: unknown[]): Promise<Dict | null> => {
    let book = ''
    let title: unknown = args[0]
    let force = false
    if (args.length >= 3) {
      book = args[0] == null ? '' : String(args[0])
      title = args[1]
      force = Boolean(args[2])
    } else if (args.length === 2) {
      if (typeof args[1] === 'boolean') {
        title = args[0]
        force = args[1]
      } else {
        book = args[0] == null ? '' : String(args[0])
        title = args[1]
      }
    }
    const entries = selectBookEntries(book)
    const found = entries.find((item) => matchWorldEntry(item, title))
    if (!found) {return null}
    activatedWorldInfo.push(clone(found.entry) as Dict)
    if (force) {activatedWorldInfo.push(clone(found.entry) as Dict)}
    return clone(found.entry) as Dict
  }

  const activateWorldInfoByKeywords = async (
    keywords?: unknown,
    condition?: unknown
  ): Promise<Dict[]> => {
    const raw = worldEntries.map((item) => item.entry)
    const selected = selectActivatedEntries(raw, keywords, condition)
    for (const entry of selected) {activatedWorldInfo.push(clone(entry) as Dict)}
    return selected
  }

  // ── 角色 / 预设 / 聊天消息 ───────────────────────────────────────

  const charCandidates = (): Dict[] => {
    const list: Dict[] = []
    if (Object.keys(char).length) {list.push(char)}
    if (isPlainObject(context_.charData)) {list.push(context_.charData)}
    const chars = context_.characters
    if (Array.isArray(chars)) {
      for (const item of chars) {if (isPlainObject(item)) {list.push(item)}}
    } else if (isPlainObject(chars)) {
      for (const key of Object.keys(chars)) {
        const item = chars[key]
        if (isPlainObject(item)) {list.push(item)}
      }
    }
    if (!list.length && typeof context_.characterName === 'string' && context_.characterName) {
      list.push({ name: context_.characterName })
    }
    return list
  }

  const findChar = (name: unknown): Dict | null => {
    const candidates = charCandidates()
    if (name == null || name === '') {return candidates[0] || (Object.keys(char).length ? char : null)}
    if (typeof name === 'number') {
      return candidates[Number(name)] || (Number(name) === 0 && candidates[0]) || null
    }
    if (name instanceof RegExp) {
      return candidates.find((item) => {
        name.lastIndex = 0
        return name.test(String(item.name ?? ''))
      }) || null
    }
    const key = String(name)
    const exact = candidates.find((item) => String(item.name ?? '') === key)
    if (exact) {return exact}
    const idx = Number(key)
    if (Number.isInteger(idx) && idx >= 0 && idx < candidates.length) {return candidates[idx]}
    return null
  }

  const normalizeChar = (raw: Dict): Dict => {
    const pick = (...keys: string[]): unknown => {
      for (const key of keys) {
        if (raw[key] !== undefined && raw[key] !== null) {return raw[key]}
      }
      return undefined
    }
    const toStr = (value: unknown): string =>
      value == null ? '' : typeof value === 'string' ? value : String(value)
    const depthRaw = pick('depth_prompt', 'depthPrompt')
    const depthPrompt = isPlainObject(depthRaw)
      ? toStr(depthRaw.prompt ?? depthRaw.content)
      : toStr(depthRaw)
    const alternatesRaw = pick('alternate_greetings', 'alternateGreetings')
    const out: Dict = Object.assign({}, raw)
    out.name = toStr(pick('name', 'char_name', 'characterName'))
    out.system_prompt = toStr(pick('system_prompt', 'systemPrompt', 'override_system_prompt', 'system'))
    out.personality = toStr(pick('personality'))
    out.description = toStr(pick('description'))
    out.scenario = toStr(pick('scenario'))
    out.first_message = toStr(pick('first_message', 'first_mes', 'greeting'))
    out.message_example = toStr(
      pick('message_example', 'mes_example', 'example_dialogue', 'example_messages')
    )
    out.creatorcomment = toStr(pick('creatorcomment', 'creator_comment', 'creator_notes'))
    out.alternate_greetings = Array.isArray(alternatesRaw)
      ? alternatesRaw.map((item) => toStr(item))
      : []
    out.depth_prompt = depthPrompt
    return out
  }

  const DEFAULT_CHAR_DEFINE =
    '<% if (name) { %><<%- name %>>\n' +
    '<% if (system_prompt) { %>System: <%- system_prompt %>\n<% } %>' +
    'name: <%- name %>\n' +
    '<% if (personality) { %>personality: <%- personality %>\n<% } %>' +
    '<% if (description) { %>description: <%- description %>\n<% } %>' +
    '<% if (message_example) { %>example:\n<%- message_example %>\n<% } %>' +
    '<% if (depth_prompt) { %>System: <%- depth_prompt %>\n<% } %>' +
    '</<%- name %>>\n' +
    '<% } %>'

  const parseCharArgs = (args: unknown[]): { name: unknown; template: unknown; data: Dict } => {
    const name = args[0]
    let template: unknown = args[1]
    let data: Dict = {}
    if (isPlainObject(template)) {
      data = template
      template = undefined
    } else if (args.length >= 3 && isPlainObject(args[2])) {
      data = args[2]
    }
    return { name, template, data }
  }

  const getchar = async (...args: unknown[]): Promise<string> => {
    const { name, template, data } = parseCharArgs(args)
    const found = findChar(name)
    if (!found) {return ''}
    const rendered = normalizeChar(found)
    const templateText = typeof template === 'string' && template.trim()
      ? template
      : DEFAULT_CHAR_DEFINE
    const mergedData = Object.assign({}, rendered, data)
    try {
      return await evalTemplate(templateText, mergedData)
    } catch {
      return ''
    }
  }

  const getCharData = async (name?: unknown): Promise<Dict | null> => {
    const found = findChar(name)
    return found ? (clone(found) as Dict) : null
  }

  const extractPresetText = (source: unknown, name: unknown): string => {
    if (source == null) {return ''}
    if (typeof source === 'string') {
      if (name != null) {
        try {
          if (name instanceof RegExp) {
            name.lastIndex = 0
            return name.test(source) ? source : ''
          }
        } catch {
          return source
        }
        return source === String(name) ? source : source
      }
      return source
    }
    if (Array.isArray(source)) {
      const items = source.filter(isPlainObject)
      if (name != null) {
        const hit = items.find((item) =>
          name instanceof RegExp
            ? (() => { name.lastIndex = 0; return name.test(String(item.name ?? item.identifier ?? '')) })()
            : String(item.name ?? item.identifier ?? '') === String(name)
        )
        return hit ? extractPresetText(hit, null) : ''
      }
      return items
        .filter((item) => item.enabled !== false)
        .map((item) => extractPresetText(item, null))
        .filter(Boolean)
        .join('\n')
    }
    if (isPlainObject(source)) {
      if (name != null) {
        let key: string | undefined
        if (name instanceof RegExp) {
          key = Object.keys(source).find((item) => {
            name.lastIndex = 0
            return name.test(item)
          })
        } else {
          key = String(name)
        }
        if (key !== undefined && Object.prototype.hasOwnProperty.call(source, key)) {
          return extractPresetText(source[key], null)
        }
        if (Array.isArray(source.prompts)) {
          return extractPresetText(source.prompts, name)
        }
        return ''
      }
      if (Array.isArray(source.prompts)) {
        return extractPresetText(source.prompts, null)
      }
      if (typeof source.content === 'string') {return source.content}
      if (typeof source.prompt === 'string') {return source.prompt}
      const values: string[] = []
      for (const key of Object.keys(source)) {
        const text = extractPresetText(source[key], null)
        if (text) {values.push(text)}
      }
      return values.join('\n')
    }
    return String(source)
  }

  const getpreset = async (name?: unknown, data?: unknown): Promise<string> => {
    const source =
      context_.preset ??
      context_.presets ??
      (context_ as Dict).presetPrompts ??
      (context_ as Dict).prompts
    const text = extractPresetText(source, name)
    if (!text) {return ''}
    try {
      return await evalTemplate(text, isPlainObject(data) ? data : {})
    } catch {
      return text
    }
  }

  const chatRole = (item: Dict): string => {
    const raw = item.role ?? item.role_name ?? item.sender
    if (typeof raw === 'string' && raw) {return raw.toLowerCase()}
    if (item.is_user === true) {return 'user'}
    if (item.is_system === true) {return 'system'}
    if (item.is_char === true || item.is_assistant === true) {return 'assistant'}
    if (typeof item.is_user === 'boolean') {return item.is_user ? 'user' : 'assistant'}
    return ''
  }

  const chatContent = (item: Dict): string => {
    const value = item.content ?? item.mes ?? item.message ?? item.text ?? ''
    return typeof value === 'string' ? value : value == null ? '' : String(value)
  }

  const getChatMessage = (idx: unknown, role?: unknown): string => {
    let index = Number(idx)
    if (!Number.isInteger(index)) {return ''}
    if (index < 0) {index = chat.length + index}
    if (index < 0 || index >= chat.length) {return ''}
    const item = chat[index]
    const roleFilter = typeof role === 'string' && role && role !== 'any'
      ? role.toLowerCase()
      : ''
    if (roleFilter && chatRole(item) !== roleFilter) {return ''}
    return chatContent(item)
  }

  const getChatMessages = (...args: unknown[]): string[] => {
    const filterByRole = (list: Dict[], role: unknown): Dict[] => {
      const roleFilter = typeof role === 'string' && role && role !== 'any'
        ? role.toLowerCase()
        : ''
      return roleFilter ? list.filter((item) => chatRole(item) === roleFilter) : list
    }
    if (!args.length) {return chat.map(chatContent)}
    let selected: Dict[] = []
    if (args.length === 1) {
      const count = Math.trunc(Number(args[0]))
      if (!Number.isFinite(count) || count <= 0) {return []}
      selected = chat.slice(-count)
    } else if (args.length === 2 && typeof args[1] === 'string') {
      const count = Math.trunc(Number(args[0]))
      if (!Number.isFinite(count) || count <= 0) {return []}
      selected = filterByRole(chat, args[1]).slice(-count)
    } else {
      let start = Number(args[0])
      let end = Number(args[1])
      const role = args[2]
      if (!Number.isFinite(start) || !Number.isFinite(end)) {return []}
      if (start < 0) {start = chat.length + start}
      if (end < 0) {end = chat.length + end}
      if (start > end) {return []}
      const from = Math.max(0, start)
      const to = Math.min(chat.length - 1, end)
      if (from > to) {return []}
      selected = filterByRole(chat.slice(from, to + 1), role)
    }
    return selected.map(chatContent)
  }

  const matchChatMessages = (pattern: unknown, options?: unknown): boolean => {
    const opts = asDict(options)
    const startRaw = opts.start == null ? -2 : Number(opts.start)
    const endRaw = opts.end == null ? chat.length - 1 : Number(opts.end)
    const list = getChatMessages(startRaw, endRaw, opts.role)
    const test = (value: string): boolean => {
      if (pattern instanceof RegExp) {
        pattern.lastIndex = 0
        return pattern.test(value)
      }
      return value.includes(String(pattern ?? ''))
    }
    const patterns = Array.isArray(pattern) ? pattern : [pattern]
    const and = opts.and === true
    return and
      ? patterns.every((item) => (typeof item === 'string' || item instanceof RegExp) && list.some((text) => test(text)))
      : patterns.some((item) => (typeof item === 'string' || item instanceof RegExp) && list.some((text) => test(text)))
  }

  const substituteParams = (text: unknown): string => {
    const charName = String(char.name || context_.characterName || '')
    const userName = String(user.name || context_.userName || '')
    const groupNames = Array.isArray(group)
      ? group
          .map((item) => (isPlainObject(item) ? String(item.name || '') : ''))
          .filter(Boolean)
          .join('、')
      : ''
    return String(text ?? '')
      .replace(/\{\{\s*char\s*\}\}/gi, charName)
      .replace(/\{\{\s*user\s*\}\}/gi, userName)
      .replace(/\{\{\s*group\s*\}\}/gi, groupNames)
      .replace(/\{\{\s*time\s*\}\}/gi, new Date().toLocaleTimeString())
      .replace(/\{\{\s*date\s*\}\}/gi, new Date().toLocaleDateString())
      .replace(/\{\{\s*newline\s*\}\}/gi, '\n')
      .replace(/\{\{\s*random::([^}]+)\}\}/gi, (_match, options: string) => {
        const list = String(options).split(',').map((item) => item.trim()).filter(Boolean)
        return list.length ? list[Math.floor(Math.random() * list.length)] : ''
      })
  }

  const qrSource = asDict(context_.quickReplies ?? context_.quick_replies)
  const getQuickReplyData = (name: unknown): Dict | null => {
    if (!Object.keys(qrSource).length) {return null}
    if (name instanceof RegExp) {
      const key = Object.keys(qrSource).find((item) => {
        name.lastIndex = 0
        return name.test(item)
      })
      return key ? clone(qrSource[key]) as Dict : null
    }
    const key = String(name ?? '')
    return Object.prototype.hasOwnProperty.call(qrSource, key)
      ? (clone(qrSource[key]) as Dict)
      : null
  }
  const getQuickReply = async (
    name: unknown,
    label?: unknown,
    _data?: unknown
  ): Promise<string> => {
    const set = getQuickReplyData(name)
    if (!set) {return ''}
    const entries = Array.isArray(set.entries)
      ? set.entries
      : Array.isArray(set)
        ? set
        : Array.isArray(set.quickReplies)
          ? set.quickReplies
          : []
    const target = entries.find((item) => {
      if (!isPlainObject(item)) {return false}
      const labelValue = String(item.label ?? item.name ?? item.scriptName ?? '')
      if (label instanceof RegExp) {
        label.lastIndex = 0
        return label.test(labelValue)
      }
      return labelValue === String(label ?? '')
    })
    return target ? String((target as Dict).message ?? (target as Dict).content ?? '') : ''
  }

  // ── 注入 / 激活 / 定义 / 工具 ────────────────────────────────────

  const injections: Dict[] = []
  const activatedRegexes: Dict[] = []
  const activatedWorldInfo: Dict[] = []

  const injectPrompt = (
    key: unknown,
    prompt?: unknown,
    order?: unknown,
    sticky?: unknown,
    uid?: unknown
  ): undefined => {
    let keyValue = key
    let promptValue = prompt
    let orderValue = order
    let stickyValue = sticky
    let uidValue = uid
    if (isPlainObject(key)) {
      const obj = key
      keyValue = obj.key
      promptValue = obj.prompt ?? obj.content
      orderValue = obj.order
      stickyValue = obj.sticky
      uidValue = obj.uid
    }
    injections.push({
      key: String(keyValue ?? ''),
      prompt: String(promptValue ?? ''),
      order: orderValue == null ? 100 : Number(orderValue),
      sticky: stickyValue == null ? 0 : Number(stickyValue),
      uid: String(uidValue ?? ''),
    })
    return undefined
  }

  const getPromptsInjected = (key: unknown, postprocess?: unknown): string => {
    const keyValue = String(key ?? '')
    let text = injections
      .filter((item) => String(item.key ?? '') === keyValue)
      .map((item) => String(item.prompt ?? ''))
      .join('\n')
    if (Array.isArray(postprocess)) {
      for (const raw of postprocess) {
        if (!isPlainObject(raw)) {continue}
        const search = raw.search
        const replace = String(raw.replace ?? '')
        if (search instanceof RegExp) {
          text = text.replace(search, replace)
        } else if (typeof search === 'string' && search) {
          text = text.split(search).join(replace)
        }
      }
    }
    return text
  }

  const hasPromptsInjected = (key: unknown): boolean =>
    injections.some((item) => String(item.key ?? '') === String(key ?? ''))

  const activateRegex = (pattern: unknown, replace: unknown, opts?: unknown): undefined => {
    activatedRegexes.push({
      pattern,
      replace,
      opts: isPlainObject(opts) ? Object.assign({}, opts) : {},
    })
    return undefined
  }

  const defines: Dict = {}
  const define = (name: unknown, value: unknown, merge?: unknown): unknown => {
    const key = String(name ?? '')
    if (!key) {return undefined}
    let next: unknown = value
    if (merge && typeof defines[key] === 'object' && defines[key] && isPlainObject(value)) {
      next = mergeDeep(defines[key], value)
    }
    defines[key] = next
    if (typeof next === 'function') {
      const fn = next as (...args: unknown[]) => unknown
      api[key] = function (this: unknown, ...args: unknown[]): unknown {
        return fn.apply(currentContext || api, args)
      }
    } else {
      api[key] = next
    }
    return next
  }

  const execute = (_cmd: unknown): string => ''

  const saveVariables = async (): Promise<boolean> => true

  let variableSchema: unknown = null
  const setVariableSchema = (schema: unknown): void => {
    variableSchema = schema
  }

  const api: Dict = {
    get variables() {
      return merged()
    },
    get initialVariables() {
      return scopes.initial
    },
    defines,
    getvar,
    setvar,
    getLocalVar: (key: unknown, opts?: unknown) => getScopedVar('local', key, opts),
    getGlobalVar: (key: unknown, opts?: unknown) => getScopedVar('global', key, opts),
    getMessageVar,
    setLocalVar: (key: unknown, value: unknown, opts?: unknown) =>
      setScopedVar('local', key, value, opts),
    setGlobalVar: (key: unknown, value: unknown, opts?: unknown) =>
      setScopedVar('global', key, value, opts),
    setMessageVar,
    incvar,
    decvar,
    incLocalVar: (key: unknown, delta?: unknown, opts?: unknown) =>
      numeric(key, delta, opts, 1, 'local'),
    incGlobalVar: (key: unknown, delta?: unknown, opts?: unknown) =>
      numeric(key, delta, opts, 1, 'global'),
    incMessageVar: (key: unknown, delta?: unknown, opts?: unknown) =>
      numeric(key, delta, opts, 1, 'message'),
    decLocalVar: (key: unknown, delta?: unknown, opts?: unknown) =>
      numeric(key, delta, opts, -1, 'local'),
    decGlobalVar: (key: unknown, delta?: unknown, opts?: unknown) =>
      numeric(key, delta, opts, -1, 'global'),
    decMessageVar: (key: unknown, delta?: unknown, opts?: unknown) =>
      numeric(key, delta, opts, -1, 'message'),
    unsetvar,
    delvar,
    delLocalVar: (key: unknown, index?: unknown, opts?: unknown) =>
      delScopedVar('local', key, index, opts),
    delGlobalVar: (key: unknown, index?: unknown, opts?: unknown) =>
      delScopedVar('global', key, index, opts),
    delMessageVar: (key: unknown, index?: unknown, opts?: unknown) =>
      delScopedVar('message', key, index, opts),
    insvar,
    insertLocalVar: (key: unknown, value: unknown, index?: unknown, opts?: unknown) =>
      insertScopedVar('local', key, value, index, opts),
    insertGlobalVar: (key: unknown, value: unknown, index?: unknown, opts?: unknown) =>
      insertScopedVar('global', key, value, index, opts),
    insertMessageVar: (key: unknown, value: unknown, index?: unknown, opts?: unknown) =>
      insertScopedVar('message', key, value, index, opts),
    hasvar,
    patchVariables,
    jsonPatch: jsonPatchApply,
    parseJSON: parseJson,
    setVariableSchema,
    getVariableSchema: () => variableSchema,
    getwi,
    getWorldInfo: getwi,
    getWorldInfoData,
    getWorldInfoActivatedData,
    getEnabledWorldInfoEntries,
    selectActivatedEntries,
    activewi,
    activateWorldInfo: activewi,
    activateWorldInfoByKeywords,
    getchar,
    getChara: getchar,
    getCharData,
    getpreset,
    getPresetPrompt: getpreset,
    getqr: getQuickReply,
    getQuickReply,
    getQuickReplyData,
    getChatMessage,
    getChatMessages,
    matchChatMessages,
    substituteParams,
    getContext: () => ({
      char: String(char.name || context_.characterName || ''),
      user: String(user.name || context_.userName || ''),
      messages: chat.length,
      chatId: String(context_.chatId || ''),
      characterId: context_.characterId == null ? 0 : context_.characterId,
      lastMessageId: context_.lastMessageId != null ? context_.lastMessageId : chat.length - 1,
      model: context_.model == null ? '' : String(context_.model),
    }),
    injectPrompt,
    getPromptsInjected,
    hasPromptsInjected,
    activateRegex,
    evalTemplate,
    define,
    execute,
    saveVariables,
    getuser: () => clone(user),
    getgroup: () => clone(group),
  }

  // 上游模板自带 lodash/faker；不注入会让 `_.get(...)` 直接 ReferenceError。
  // 这里提供常用子集（不是完整实现，覆盖模板里的读取/遍历场景）。
  type ListIter = (item: unknown, index: number, list: unknown[]) => unknown
  const iteratee = (fn: unknown): ((value: unknown) => unknown) => {
    if (typeof fn === 'function') {return fn as (value: unknown) => unknown}
    if (typeof fn === 'string' || Array.isArray(fn)) {
      return (value: unknown) => {
        let cur: unknown = value
        for (const key of toPath(fn) || []) {
          if (cur == null) {return undefined}
          cur = (cur as Dict)[key]
        }
        return cur
      }
    }
    return (value: unknown) => value
  }
  const lodashShim = {
    get: (obj: unknown, path: unknown, def?: unknown): unknown => {
      const pathParts = toPath(path) || []
      let cur: unknown = obj
      for (const key of pathParts) {
        if (cur == null) {return def}
        cur = (cur as Dict)[key]
      }
      return cur === undefined ? def : cur
    },
    set: (obj: unknown, path: unknown, value: unknown): unknown => {
      const pathParts = toPath(path) || []
      if (isPlainObject(obj) || Array.isArray(obj)) {setPath(obj, pathParts, value)}
      return obj
    },
    has: (obj: unknown, path: unknown): boolean => hasPath(obj, toPath(path) || []),
    clone: (value: unknown) => clone(value),
    cloneDeep: (value: unknown) => clone(value),
    isEmpty: (value: unknown): boolean => {
      if (value == null) {return true}
      if (Array.isArray(value) || typeof value === 'string') {return value.length === 0}
      if (typeof value === 'object') {return Object.keys(value).length === 0}
      return false
    },
    isArray: Array.isArray,
    isObject: (value: unknown): value is Dict => isPlainObject(value),
    keys: (value: unknown): string[] =>
      value && typeof value === 'object' ? Object.keys(value) : [],
    values: (value: unknown): unknown[] =>
      value && typeof value === 'object' ? Object.values(value) : [],
    map: (list: unknown, fn: ListIter): unknown[] => (Array.isArray(list) ? list.map(fn) : []),
    filter: (list: unknown, fn: ListIter): unknown[] =>
      Array.isArray(list) ? list.filter(fn) : [],
    find: (list: unknown, fn: ListIter): unknown =>
      Array.isArray(list) ? list.find(fn) : undefined,
    forEach: (list: unknown, fn: ListIter): void => {
      if (Array.isArray(list)) {list.forEach(fn)}
    },
    merge: (target: Dict, ...sources: unknown[]): Dict => {
      for (const src of sources) {
        if (!src || typeof src !== 'object') {continue}
        mergeInto(target, src)
      }
      return target
    },
    assign: (target: Dict, ...sources: unknown[]): Dict => {
      for (const src of sources) {
        if (!src || typeof src !== 'object') {continue}
        Object.assign(target, src)
      }
      return target
    },
    defaults: (target: Dict, ...sources: unknown[]): Dict => {
      for (const src of sources) {
        if (!src || typeof src !== 'object') {continue}
        for (const key of Object.keys(src)) {
          if (target[key] === undefined) {target[key] = (src as Dict)[key]}
        }
      }
      return target
    },
    unset: (obj: unknown, path: unknown): boolean => {
      const parts = toPath(path) || []
      if (!parts.length || obj == null || typeof obj !== 'object') {return true}
      let cur: unknown = obj
      for (let i = 0; i < parts.length - 1; i++) {
        if (cur == null || typeof cur !== 'object') {return true}
        cur = (cur as Dict)[parts[i]]
      }
      if (cur && typeof cur === 'object') {
        const last = parts[parts.length - 1]
        if (Array.isArray(cur)) {
          const idx = Number(last)
          if (Number.isInteger(idx)) {cur.splice(idx, 1)}
        } else {
          delete (cur as Dict)[last]
        }
      }
      return true
    },
    pick: (obj: unknown, ...args: unknown[]): Dict => {
      const out: Dict = {}
      if (!obj || typeof obj !== 'object') {return out}
      const keys = args.length === 1 && Array.isArray(args[0])
        ? args[0]
        : args
      for (const key of keys as unknown[]) {
        const parts = toPath(key) || []
        if (!parts.length || !hasPath(obj, parts)) {continue}
        let value: unknown = obj
        for (const part of parts) {
          value = value == null ? undefined : (value as Dict)[part]
        }
        setPath(out, parts, value)
      }
      return out
    },
    omit: (obj: unknown, ...args: unknown[]): Dict => {
      if (!obj || typeof obj !== 'object') {return {}}
      const out: Dict = {...(obj as Dict)}
      const keys = args.length === 1 && Array.isArray(args[0]) ? args[0] : args
      for (const key of keys as unknown[]) {
        for (const part of toPath(key) || []) {
          delete out[part]
        }
        if (typeof key === 'string') {delete out[key]}
      }
      return out
    },
    mapValues: (obj: unknown, fn: unknown): Dict => {
      const out: Dict = {}
      if (!obj || typeof obj !== 'object') {return out}
      const call = iteratee(fn)
      for (const key of Object.keys(obj)) {
        out[key] = call((obj as Dict)[key])
      }
      return out
    },
    mapKeys: (obj: unknown, fn: unknown): Dict => {
      const out: Dict = {}
      if (!obj || typeof obj !== 'object') {return out}
      const call = iteratee(fn)
      for (const key of Object.keys(obj)) {
        out[String(call((obj as Dict)[key]))] = (obj as Dict)[key]
      }
      return out
    },
    keyBy: (list: unknown, fn: unknown): Dict => {
      const out: Dict = {}
      if (!Array.isArray(list)) {return out}
      const call = iteratee(fn)
      for (const item of list) {
        out[String(call(item))] = item
      }
      return out
    },
    groupBy: (list: unknown, fn: unknown): Dict => {
      const out: Dict = {}
      if (!Array.isArray(list)) {return out}
      const call = iteratee(fn)
      for (const item of list) {
        const key = String(call(item))
        const bucket = out[key]
        if (Array.isArray(bucket)) {bucket.push(item)}
        else {out[key] = [item]}
      }
      return out
    },
    countBy: (list: unknown, fn: unknown): Dict => {
      const out: Dict = {}
      if (!Array.isArray(list)) {return out}
      const call = iteratee(fn)
      for (const item of list) {
        const key = String(call(item))
        out[key] = (Number(out[key]) || 0) + 1
      }
      return out
    },
    fromPairs: (pairs: unknown): Dict => {
      const out: Dict = {}
      if (!Array.isArray(pairs)) {return out}
      for (const pair of pairs) {
        if (Array.isArray(pair) && pair.length >= 2) {out[String(pair[0])] = pair[1]}
      }
      return out
    },
    toPairs: (obj: unknown): unknown[] =>
      obj && typeof obj === 'object'
        ? Object.entries(obj as Dict).map(([key, value]) => [key, value])
        : [],
    invert: (obj: unknown): Dict => {
      const out: Dict = {}
      if (!obj || typeof obj !== 'object') {return out}
      for (const [key, value] of Object.entries(obj as Dict)) {
        out[String(value)] = key
      }
      return out
    },
    some: (list: unknown, fn?: unknown): boolean => {
      const items = Array.isArray(list) ? list : []
      const call = iteratee(fn)
      return items.some((item) => (fn === undefined ? Boolean(item) : Boolean(call(item))))
    },
    every: (list: unknown, fn?: unknown): boolean => {
      const items = Array.isArray(list) ? list : []
      const call = iteratee(fn)
      return items.every((item) => Boolean(call(item)))
    },
    reduce: (list: unknown, fn: unknown, seed?: unknown): unknown => {
      const items = Array.isArray(list) ? list : []
      if (typeof fn !== 'function') {return seed}
      if (seed === undefined) {
        return items.reduce((acc, item, index) => (fn as (...a: unknown[]) => unknown)(acc, item, index, items))
      }
      return items.reduce((acc, item, index) => (fn as (...a: unknown[]) => unknown)(acc, item, index, items), seed)
    },
    findIndex: (list: unknown, fn: unknown): number => {
      const items = Array.isArray(list) ? list : []
      const call = iteratee(fn)
      return items.findIndex((item) => Boolean(call(item)))
    },
    includes: (collection: unknown, value: unknown): boolean => {
      if (typeof collection === 'string') {return collection.includes(String(value))}
      return Array.isArray(collection) && collection.includes(value)
    },
    size: (value: unknown): number => {
      if (value == null) {return 0}
      if (typeof value === 'string' || Array.isArray(value)) {return value.length}
      if (typeof value === 'object') {return Object.keys(value).length}
      return 0
    },
    sum: (list: unknown): number =>
      Array.isArray(list)
        ? list.reduce((acc, item) => acc + (Number(item) || 0), 0)
        : 0,
    sumBy: (list: unknown, fn: unknown): number => {
      if (!Array.isArray(list)) {return 0}
      const call = iteratee(fn)
      return list.reduce((acc, item) => acc + (Number(call(item)) || 0), 0)
    },
    min: (list: unknown): unknown => {
      if (!Array.isArray(list) || !list.length) {return undefined}
      return list.reduce((a, b) => (Number(a) <= Number(b) ? a : b))
    },
    max: (list: unknown): unknown => {
      if (!Array.isArray(list) || !list.length) {return undefined}
      return list.reduce((a, b) => (Number(a) >= Number(b) ? a : b))
    },
    sortBy: (list: unknown, fn: unknown): unknown[] => {
      if (!Array.isArray(list)) {return []}
      const call = iteratee(fn)
      return list
        .map((item, index) => ({item, key: call(item), index}))
        .sort((a, b) => {
          if (a.key === b.key) {return a.index - b.index}
          return a.key == null ? -1 : b.key == null ? 1 : a.key < b.key ? -1 : 1
        })
        .map((entry) => entry.item)
    },
    uniq: (list: unknown): unknown[] =>
      Array.isArray(list) ? Array.from(new Set(list)) : [],
    uniqBy: (list: unknown, fn: unknown): unknown[] => {
      if (!Array.isArray(list)) {return []}
      const call = iteratee(fn)
      const seen = new Set<string>()
      const out: unknown[] = []
      for (const item of list) {
        const key = JSON.stringify(call(item))
        if (seen.has(key)) {continue}
        seen.add(key)
        out.push(item)
      }
      return out
    },
    flatten: (list: unknown): unknown[] =>
      Array.isArray(list)
        ? list.reduce<unknown[]>((acc, item) => acc.concat(Array.isArray(item) ? item : [item]), [])
        : [],
    flattenDeep: (list: unknown): unknown[] => {
      const walk = (items: unknown[]): unknown[] =>
        items.reduce<unknown[]>(
          (acc, item) => acc.concat(Array.isArray(item) ? walk(item) : [item]),
          []
        )
      return Array.isArray(list) ? walk(list) : []
    },
    compact: (list: unknown): unknown[] =>
      Array.isArray(list) ? list.filter(Boolean) : [],
    chunk: (list: unknown, size: number): unknown[] => {
      if (!Array.isArray(list)) {return []}
      const width = Math.max(1, Math.floor(Number(size) || 1))
      const out: unknown[] = []
      for (let i = 0; i < list.length; i += width) {out.push(list.slice(i, i + width))}
      return out
    },
    head: (list: unknown): unknown => (Array.isArray(list) ? list[0] : undefined),
    first: (list: unknown): unknown => (Array.isArray(list) ? list[0] : undefined),
    last: (list: unknown): unknown =>
      Array.isArray(list) && list.length ? list[list.length - 1] : undefined,
    nth: (list: unknown, index: number): unknown => {
      if (!Array.isArray(list)) {return undefined}
      const idx = Number(index) < 0 ? list.length + Number(index) : Number(index)
      return list[idx]
    },
    take: (list: unknown, count = 1): unknown[] =>
      Array.isArray(list) ? list.slice(0, Math.max(0, Number(count) || 0)) : [],
    drop: (list: unknown, count = 1): unknown[] =>
      Array.isArray(list) ? list.slice(Math.max(0, Number(count) || 0)) : [],
    join: (list: unknown, separator = ','): string =>
      Array.isArray(list) ? list.join(String(separator)) : '',
    split: (text: unknown, separator?: unknown, limit?: number): string[] => {
      const parts = separator == null
        ? String(text ?? '').split('')
        : String(text ?? '').split(String(separator))
      return limit == null ? parts : parts.slice(0, Number(limit))
    },
    trim: (text: unknown): string => String(text ?? '').trim(),
    toLower: (text: unknown): string => String(text ?? '').toLowerCase(),
    toUpper: (text: unknown): string => String(text ?? '').toUpperCase(),
    startsWith: (text: unknown, target: unknown): boolean =>
      String(text ?? '').startsWith(String(target ?? '')),
    endsWith: (text: unknown, target: unknown): boolean =>
      String(text ?? '').endsWith(String(target ?? '')),
    isString: (value: unknown): value is string => typeof value === 'string',
    isNumber: (value: unknown): value is number => typeof value === 'number',
    isBoolean: (value: unknown): value is boolean => typeof value === 'boolean',
    isNil: (value: unknown): boolean => value == null,
    isNull: (value: unknown): boolean => value === null,
    isUndefined: (value: unknown): boolean => value === undefined,
    isFunction: (value: unknown): boolean => typeof value === 'function',
    isPlainObject,
    eq: (a: unknown, b: unknown): boolean => a === b || (a !== a && b !== b),
    random: (lower = 0, upper = 1, floating = false): number => {
      const lo = Number(lower) || 0
      const hi = upper === undefined || upper === 1 ? (upper ?? 1) : Number(upper)
      if (floating) {return lo + Math.random() * (hi - lo)}
      return Math.floor(lo + Math.random() * (hi - lo + 1))
    },
    clamp: (number: number, lower: number, upper: number): number =>
      Math.min(Math.max(Number(number), Number(lower)), Number(upper)),
    round: (number: number, precision = 0): number => {
      const factor = Math.pow(10, Number(precision) || 0)
      return Math.round(Number(number) * factor) / factor
    },
    range: (start: number, end?: number, step = 1): number[] => {
      const from = end === undefined ? 0 : Number(start)
      const to = end === undefined ? Number(start) : Number(end)
      const stepValue = Number(step) || 1
      const out: number[] = []
      if (stepValue > 0) {for (let i = from; i < to; i += stepValue) {out.push(i)}}
      else {for (let i = from; i > to; i += stepValue) {out.push(i)}}
      return out
    },
    times: (count: number, fn?: unknown): unknown[] => {
      const n = Math.max(0, Math.floor(Number(count) || 0))
      const items = Array.from({length: n}, (_, index) => index)
      if (typeof fn === 'function') {
        return items.map((index) => (fn as (i: number) => unknown)(index))
      }
      return items
    },
    toString: (value: unknown): string => (value == null ? '' : String(value)),
    noop: (): void => undefined,
  }

  const fakerShim = {
    person: {
      firstName: () => '林',
      lastName: () => '小雨',
      fullName: () => '林小雨',
    },
    name: {
      firstName: () => '林',
      lastName: () => '小雨',
      fullName: () => '林小雨',
    },
    random: {
      arrayElement: (list: unknown[]) =>
        Array.isArray(list) && list.length
          ? list[Math.floor(Math.random() * list.length)]
          : undefined,
      arrayElements: (list: unknown[], opts?: { min?: number; max?: number }) => {
        if (!Array.isArray(list)) {return []}
        const min = Math.max(0, Number(opts?.min) || 0)
        const max = Math.max(min, Number(opts?.max) || list.length)
        const count = Math.min(
          list.length,
          min + Math.floor(Math.random() * (max - min + 1))
        )
        return [...list].sort(() => Math.random() - 0.5).slice(0, count)
      },
    },
    helpers: {
      arrayElement: (list: unknown[]) =>
        Array.isArray(list) && list.length
          ? list[Math.floor(Math.random() * list.length)]
          : undefined,
      shuffle: <T>(list: T[]): T[] =>
        Array.isArray(list) ? [...list].sort(() => Math.random() - 0.5) : [],
    },
    internet: {
      email: () => 'user' + Math.floor(Math.random() * 10000) + '@example.com',
      userName: () => 'user_' + Math.floor(Math.random() * 10000),
      url: () => 'https://example.com/' + Math.floor(Math.random() * 1000),
      domainName: () => 'example.com',
    },
    phone: {
      number: () => '13' + Math.floor(100000000 + Math.random() * 899999999),
    },
    company: {
      name: () => '星河科技有限公司',
      catchPhrase: () => '让想象落地',
    },
    date: {
      recent: (days = 1) => new Date(Date.now() - Math.random() * days * 86400000),
      soon: (days = 1) => new Date(Date.now() + Math.random() * days * 86400000),
      past: (years = 1) => new Date(Date.now() - Math.random() * years * 365 * 86400000),
      future: (years = 1) => new Date(Date.now() + Math.random() * years * 365 * 86400000),
      between: (from: Date | string, to: Date | string) => {
        const start = new Date(from).getTime()
        const end = new Date(to).getTime()
        return new Date(start + Math.random() * Math.max(0, end - start))
      },
      month: () => String(1 + Math.floor(Math.random() * 12)).padStart(2, '0'),
      weekday: () => ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'][Math.floor(Math.random() * 7)],
    },
    datatype: {
      boolean: () => Math.random() < 0.5,
      number: (opts?: { min?: number; max?: number }) => {
        const min = Number(opts?.min) || 0
        const max = Number(opts?.max) || 100
        return min + Math.random() * (max - min)
      },
    },
    number: {
      int: (opts?: { min?: unknown; max?: unknown }) => {
        const min = Number(opts && opts.min) || 0
        const max = Number(opts && opts.max)
        const top = Number.isFinite(max) && max > min ? max : min + 100
        return Math.floor(min + Math.random() * (top - min))
      },
      float: (opts?: { min?: number; max?: number; fractionDigits?: number }) => {
        const min = Number(opts?.min) || 0
        const max = Number(opts?.max) || 1
        const digits = Number(opts?.fractionDigits) || 2
        return Number((min + Math.random() * (max - min)).toFixed(Math.max(0, digits)))
      },
    },
    string: {
      uuid: () =>
        'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
          const r = (Math.random() * 16) | 0
          return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
        }),
      alphanumeric: (length = 10) => {
        const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
        return Array.from({length: Math.max(0, Number(length) || 0)}, () =>
          chars[Math.floor(Math.random() * chars.length)]
        ).join('')
      },
      alpha: (length = 10) => {
        const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
        return Array.from({length: Math.max(0, Number(length) || 0)}, () =>
          chars[Math.floor(Math.random() * chars.length)]
        ).join('')
      },
      numeric: (length = 10) => {
        let out = ''
        const n = Math.max(0, Number(length) || 0)
        for (let i = 0; i < n; i++) {out += String(Math.floor(Math.random() * 10))}
        return out
      },
    },
    lorem: {
      word: () => ['风', '雨', '夜', '光', '影', '梦', '雪', '花'][Math.floor(Math.random() * 8)],
      words: (count = 3) => {
        const words = ['风', '雨', '夜', '光', '影', '梦', '雪', '花']
        return Array.from({length: Math.max(0, Number(count) || 0)}, () =>
          words[Math.floor(Math.random() * words.length)]
        ).join(' ')
      },
      sentence: () => '夜色渐深，风从远方的山谷吹来。',
      sentences: (count = 2) =>
        Array.from({length: Math.max(0, Number(count) || 0)}, () =>
          '夜色渐深，风从远方的山谷吹来。'
        ).join(' '),
      paragraph: () => '夜色渐深，风从远方的山谷吹来。窗外的灯火一盏盏亮起，像散落的星辰。',
      paragraphs: (count = 2) =>
        Array.from({length: Math.max(0, Number(count) || 0)}, () =>
          '夜色渐深，风从远方的山谷吹来。窗外的灯火一盏盏亮起，像散落的星辰。'
        ).join('\n\n'),
    },
    location: {
      city: () => '滨莲市',
      streetAddress: () => '中央区 1 号',
      state: () => '临海州',
      country: () => '中国',
      zipCode: () => '100000',
    },
    address: {
      city: () => '滨莲市',
      streetAddress: () => '中央区 1 号',
      state: () => '临海州',
      country: () => '中国',
      zipCode: () => '100000',
    },
    color: {
      human: () => ['红色', '蓝色', '绿色', '金色', '紫色', '白色'][Math.floor(Math.random() * 6)],
      rgb: () =>
        'rgb(' + [0, 0, 0].map(() => Math.floor(Math.random() * 256)).join(',') + ')',
    },
    music: {
      genre: () => '古典',
      songName: () => '夜曲',
    },
  }

  const runner = runtime.render
  for (const cell of cells) {
    const id = String(cell?.id || '')
    try {
      const ctx = makeContext()
      currentContext = ctx
      const output = await runner(String(cell?.text || ''), ctx)
      results[id] = output
    } catch (error) {
      errors.push({
        cellId: id,
        message: error instanceof Error ? error.message : String(error),
      })
      results[id] = ''
    } finally {
      currentContext = null
    }
  }
  ;(parent as Window).postMessage(
    {
      __flyaiTemplate: 1,
      id: payload.id,
      type: 'done',
      cells: results,
      ops,
      errors,
      stats: { ms: Date.now() - started, count: cells.length },
    },
    '*'
  )
  }

  window.addEventListener('message', (event) => {
    const data = (event as MessageEvent).data as (RunnerPayload & { __flyaiTemplateRequest?: number }) | null
    if (!data || data.__flyaiTemplateRequest !== 1) {return}
    run(data).catch((error) => {
      ;(parent as Window).postMessage(
        {
          __flyaiTemplate: 1,
          id: data.id,
          type: 'error',
          cells: {},
          ops: [],
          errors: [
            { message: error instanceof Error ? error.message : String(error) },
          ],
          stats: { ms: 0, count: 0 },
        },
        '*'
      )
    })
  })
}
/* eslint-enable no-new-func */

const RUNNER_SOURCE = `(${sandboxMain.toString()})();`

/** 测试用：验证嵌入 iframe 的源码在独立作用域里仍可执行。 */
export const __sandboxRunnerSource = RUNNER_SOURCE

const sandboxDoc = (): string => `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; img-src data:; style-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'">
</head>
<body>
<script>window.__ejsRuntime = ${EJS_RUNTIME_SOURCE};</script>
<script>${RUNNER_SOURCE}</script>
</body>
</html>`

let sequence = 0

const sanitizeOp = (value: unknown): TemplateOp | null => {
  if (!value || typeof value !== 'object') {return null}
  const raw = value as Record<string, unknown>
  const op = typeof raw.op === 'string' ? raw.op : ''
  const path = typeof raw.path === 'string' ? raw.path : ''
  if (!op || !path) {return null}
  return {
    op,
    path,
    ...(typeof raw.scope === 'string' ? { scope: raw.scope } : {}),
    ...(raw.value === undefined ? {} : { value: raw.value }),
    ...(typeof raw.delta === 'number' ? { delta: raw.delta } : {}),
  }
}

/** 在沙箱 iframe 中执行一批模板单元格；超时/失败时拒绝。 */
export const runTemplateCells = (
  cells: TemplateCell[],
  context: TemplateContext = {}
): Promise<TemplateRunResult> => {
  if (cells.length === 0) {
    return Promise.resolve({ cells: {}, ops: [], errors: [], stats: { ms: 0, count: 0 } })
  }
  if (typeof document === 'undefined' || !document.body) {
    return Promise.reject(new Error('当前环境没有 DOM，无法执行模板'))
  }
  const totalMs = Math.max(200, Number(context.limits?.totalMs || DEFAULT_TOTAL_MS))
  const requestId = `tpl-${Date.now().toString(36)}-${(sequence += 1)}`
  const iframe = document.createElement('iframe')
  iframe.setAttribute('sandbox', 'allow-scripts')
  iframe.setAttribute('aria-hidden', 'true')
  iframe.style.display = 'none'
  iframe.srcdoc = sandboxDoc()

  return new Promise<TemplateRunResult>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      window.removeEventListener('message', onMessage)
      window.clearTimeout(timer)
      iframe.remove()
    }
    const finish = (fn: () => void): void => {
      if (settled) {return}
      settled = true
      cleanup()
      fn()
    }
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== iframe.contentWindow) {return}
      const data = event.data as Record<string, unknown> | null
      if (!data || data.__flyaiTemplate !== 1 || data.id !== requestId) {return}
      finish(() => {
        if (data.type !== 'done') {
          const errors = Array.isArray(data.errors) ? data.errors : []
          const message = errors.length
            ? String((errors[0] as Record<string, unknown>)?.message || '模板执行失败')
            : '模板执行失败'
          reject(new Error(message))
          return
        }
        const output = data.cells && typeof data.cells === 'object'
          ? (data.cells as Record<string, string>)
          : {}
        const ops = Array.isArray(data.ops)
          ? data.ops
              .slice(0, 500)
              .map(sanitizeOp)
              .filter((item): item is TemplateOp => item !== null)
          : []
        const errors = Array.isArray(data.errors)
          ? data.errors.slice(0, 50).map((item) => {
              const record = (item && typeof item === 'object' ? item : {}) as Record<
                string,
                unknown
              >
              return {
                ...(typeof record.cellId === 'string' ? { cellId: record.cellId } : {}),
                message: String(record.message || '模板执行失败'),
              }
            })
          : []
        const stats = (data.stats && typeof data.stats === 'object'
          ? data.stats
          : {}) as Record<string, unknown>
        resolve({
          cells: output,
          ops,
          errors,
          stats: {
            ms: Number(stats.ms || 0),
            count: Number(stats.count || 0),
          },
        })
      })
    }
    const timer = window.setTimeout(() => {
      finish(() => reject(new Error('模板执行超时')))
    }, totalMs)
    window.addEventListener('message', onMessage)
    document.body.appendChild(iframe)
    iframe.onload = () => {
      try {
        iframe.contentWindow?.postMessage(
          {
            __flyaiTemplateRequest: 1,
            id: requestId,
            cells: cells.slice(0, MAX_CELLS),
            context,
          },
          '*'
        )
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))))
      }
    }
  })
}
