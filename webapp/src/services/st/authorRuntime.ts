/**
 * 酒馆助手（TavernHelper / JS-Slash-Runner）兼容运行时（P1：状态面板）。
 *
 * 卡内 ``extensions.tavern_helper.scripts`` 原本运行在酒馆助手的 about:srcdoc
 * iframe 里，依赖宿主 document、MVU 全局、事件总线与一组 TavernHelper API。
 * 这里把面板 HTML 与一份“消息镜像”放进同一个沙箱 iframe，再注入轻量兼容层，
 * 让作者脚本能在自己的文档里找到 ``#chat`` / ``.mes[mesid]`` / ``[data-yzdj]``
 * 并正常渲染。
 *
 * 服务端只下发脚本正文；执行完全在无同源权限的 iframe 内，读不到登录态。
 * 脚本对变量的写入通过 postMessage 交回宿主（P2 再接持久化）。
 */

import { inflateSync } from 'fflate'
import type { Message } from '../chat/types.js'
import type {
  CardWriteContext,
  StAuthorPayload,
  StAuthorScript,
} from '../flyai/types.js'
import {
  CARD_APP_PROTOCOL_VERSION,
  CARD_MSG_ERROR,
  CARD_MSG_READY,
  CARD_MSG_RESIZE,
  escapeForScript,
} from './cardApp.js'
import JQUERY_SOURCE from './vendor/jquery-3.6.0.min.js?raw'
import LODASH_SOURCE from './vendor/lodash-4.18.1.min.js?raw'
import ZOD_SOURCE from './vendor/zod-4.6.7.min.js?raw'
import ST_CORE_SOURCE from './compat/stCore.js?raw'
import { buildEjsTemplateSource } from './native/ejsRuntime.js'
import {
  buildNativeImportMapEntries,
  ST_NATIVE_SNAPSHOT_SOURCE,
} from './native/stNative.js'

/** 宿主 → 卡：变量/消息快照更新 */
export const AUTHOR_MSG_VARS = 'flyai-author-vars'
/** 卡 → 宿主：MVU 变量写入意图 */
export const AUTHOR_MSG_WRITE = 'flyai-author-write'
/** 宿主 → 卡：变量是否真正落盘 `{id, ok, stat_data?, error?}` */
export const AUTHOR_MSG_WRITE_RESULT = 'flyai-author-write-result'
/** 卡 → 宿主：作者脚本想填入输入框的文本（不直接发送） */
export const AUTHOR_MSG_COMPOSE = 'flyai-author-compose'
/** 卡 → 宿主：发送/继续/重生成等模型动作（宿主逐次确认） */
export const AUTHOR_MSG_ACTION = 'flyai-author-action'
/** 卡 → 宿主：世界书写回 */
export const AUTHOR_MSG_WRITE_WORLD = 'flyai-author-write-world'
/** 卡 → 宿主：角色副本字段写回 */
export const AUTHOR_MSG_WRITE_CHARACTER = 'flyai-author-write-character'
/** 宿主 → 卡：生成/聊天事件 */
export const AUTHOR_MSG_EVENT = 'flyai-author-event'
/** 卡 → 宿主：静默生成（手机短信/记忆整理），不进主聊天 */
export const AUTHOR_MSG_GENERATE = 'flyai-author-generate'
/** 宿主 → 卡：静默生成结果 */
export const AUTHOR_MSG_GENERATE_RESULT = 'flyai-author-generate-result'
/** 卡 → 宿主：手机主线摘要（供主聊天 EJS 的 DALPhoneMainline.read 使用） */
export const AUTHOR_MSG_PHONE_MAINLINE = 'flyai-author-phone-mainline'
/** 卡 → 宿主：临时提示词注入（剧情锚点/场记） */
export const AUTHOR_MSG_INJECT_PROMPTS = 'flyai-author-inject-prompts'
/** 卡 → 宿主：chatMetadata 持久化（地图/手札存档） */
export const AUTHOR_MSG_SAVE_METADATA = 'flyai-author-save-metadata'
/** 宿主 → 卡：chatMetadata 保存结果 */
export const AUTHOR_MSG_SAVE_METADATA_RESULT = 'flyai-author-save-metadata-result'
/** 卡 → 宿主：按消息 id 写回正文/隐藏/变量 */
export const AUTHOR_MSG_SAVE_MESSAGES = 'flyai-author-save-messages'
/** 宿主 → 卡：消息写回结果 */
export const AUTHOR_MSG_SAVE_MESSAGES_RESULT = 'flyai-author-save-messages-result'
/** 卡 → 宿主：主聊天生成（context.generate，可带 quiet_prompt） */
export const AUTHOR_MSG_GENERATE_MAIN = 'flyai-author-generate-main'
/** 宿主 → 卡：主聊天生成结果 */
export const AUTHOR_MSG_GENERATE_MAIN_RESULT = 'flyai-author-generate-main-result'
export const AUTHOR_MSG_GLOBAL_VARS = 'flyai-author-global-vars'
/** 卡 → 宿主：分层变量（character/preset/extension/script）写入 */
export const AUTHOR_MSG_SCOPE_VARS = 'flyai-author-scope-vars'

const MAX_MESSAGES = 200
const MAX_MESSAGE_CHARS = 8000

export type AuthorRuntimeMessage = {
  role: 'user' | 'assistant'
  text: string
  name?: string
  statData?: Record<string, unknown>
  /** MVU 信封其余字段（宿主快照提供时透传；缺省由 shim 补空对象） */
  displayData?: Record<string, unknown>
  deltaData?: Record<string, unknown>
  initializedLorebooks?: Record<string, unknown>
  /** 酒馆 message 多页问候：swipes 与当前 swipe_id */
  swipes?: string[]
  swipeId?: number
  swipeInfo?: Record<string, unknown>[]
  /** 酒馆 message.extra（开场标记等），卡内 getChatMessages 读回 */
  extra?: Record<string, unknown>
  /** 后端消息 id：setChatMessages 落库时定位 */
  id?: string
}

export type AuthorRuntimeOptions = {
  /** 当前要渲染的面板 HTML（展示侧正则替换后的结果） */
  html: string
  author: StAuthorPayload
  messages: AuthorRuntimeMessage[]
  /** 会话级 MVU stat_data */
  variables?: Record<string, unknown> | null
  /** 会话级 chatMetadata（作者脚本地图/手札存档） */
  chatMetadata?: Record<string, unknown> | null
  character?: { name?: string; description?: string; avatar?: string | null }
  externalMedia?: boolean
  /** 世界书/角色副本读取快照（st.write_context） */
  writeContext?: CardWriteContext
  /** 用户级全局变量（st_global_vars.json），跨会话持久化 */
  globalVariables?: Record<string, unknown> | null
  /** 会话分层变量首载（角色/预设/扩展/脚本） */
  scopedVariables?: Record<string, unknown> | null
  /** 会话/聊天标识；酒馆助手 context.chatId 需要 */
  sessionId?: string
  chatId?: string
  /** 玩家名；context.name1 需要 */
  userName?: string
  /** 是否允许写回（决定 confirm/Popup 与 helper 写入语义） */
  canWrite?: boolean
  /** 是否允许发送/继续/重生成 */
  canAct?: boolean
}

/** 卡内剧情清单：条目标题 → 酒馆世界书 uid（卡按 uid 核对启用状态）。 */
export type StoryUidMap = {
  byTitle: Record<string, number>
  owned: number[]
}

const STORY_CATALOG_BLOBS = 8
const STORY_CATALOG_MIN_BLOB = 2000

const catalogToUidMap = (catalog: unknown): StoryUidMap | null => {
  if (!catalog || typeof catalog !== 'object') {return null}
  const root = catalog as Record<string, unknown>
  if (!Array.isArray(root.OWNED_PLOT_UIDS)) {return null}
  const byTitle: Record<string, number> = {}
  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 6) {return}
    if (Array.isArray(node)) {
      node.forEach((item) => visit(item, depth + 1))
      return
    }
    const entry = node as Record<string, unknown>
    const uid = Number(entry.uid)
    const title = entry.entryComment
    if (
      Number.isFinite(uid) &&
      uid >= 0 &&
      typeof title === 'string' &&
      title &&
      byTitle[title] === undefined
    ) {
      byTitle[title] = uid
    }
    for (const key of Object.keys(entry)) {
      const value = entry[key]
      if (value && typeof value === 'object') {visit(value, depth + 1)}
    }
  }
  visit(root, 0)
  const owned: number[] = []
  for (const raw of root.OWNED_PLOT_UIDS) {
    const uid = Number(raw)
    if (Number.isFinite(uid) && uid >= 0 && !owned.includes(uid)) {owned.push(uid)}
  }
  return { byTitle, owned }
}

const decodeStoryCatalog = (blob: string): unknown => {
  try {
    const binary = globalThis.atob(blob)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return JSON.parse(new TextDecoder().decode(inflateSync(bytes)))
  } catch {
    return null
  }
}

/**
 * 部分酒馆卡把剧情条目 uid 目录以 base64+deflate 打包在脚本里。导入角色卡时
 * 酒馆世界书的原始 uid 已经丢失，行号又因空条目被跳过而漂移；这里从脚本正文
 * 里解出目录，按标题还原 uid，交给内嵌运行时映射世界书条目。
 */
const storyUidCache = new WeakMap<object, StoryUidMap | null>()

/** buildAuthorDoc 每次写回都可能重建文档；脚本内容不变时复用解码结果。 */
const storyUidMapForAuthor = (
  author: StAuthorPayload
): StoryUidMap | null => {
  const cached = storyUidCache.get(author)
  if (cached !== undefined) {return cached}
  const map = storyUidMapFromScripts(author.scripts)
  storyUidCache.set(author, map)
  return map
}

export const storyUidMapFromScripts = (
  scripts: readonly { content?: string | null }[] | null | undefined
): StoryUidMap | null => {
  if (!scripts || scripts.length === 0) {return null}
  for (const script of scripts) {
    const text = script && typeof script.content === 'string' ? script.content : ''
    if (!text || !text.includes('OWNED_PLOT_UIDS')) {continue}
    const marker = 'atob("'
    let at = text.indexOf(marker)
    let tried = 0
    while (at >= 0 && tried < STORY_CATALOG_BLOBS) {
      const start = at + marker.length
      const end = text.indexOf('"', start)
      if (end < 0) {break}
      const blob = text.slice(start, end)
      at = text.indexOf(marker, end + 1)
      if (blob.length < STORY_CATALOG_MIN_BLOB) {continue}
      tried += 1
      const map = catalogToUidMap(decodeStoryCatalog(blob))
      if (map && Object.keys(map.byTitle).length > 0) {return map}
    }
  }
  return null
}

/** 会话可见消息 → 作者运行时镜像；只保留文本与变量快照。 */
export const authorRuntimeMessages = (
  messages: readonly Message[]
): AuthorRuntimeMessage[] => {
  const out: AuthorRuntimeMessage[] = []
  const asObject = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined
  const mvuFields = (message: object): Partial<AuthorRuntimeMessage> => {
    const record = message as Record<string, unknown>
    const extra = asObject(record.stExtra)
    return {
      statData: asObject(record.statData ?? record.stat_data),
      displayData: asObject(
        record.displayData ?? record.display_data ?? extra?.display_data
      ),
      deltaData: asObject(record.deltaData ?? record.delta_data ?? extra?.delta_data),
      initializedLorebooks: asObject(
        record.initializedLorebooks ??
          record.initialized_lorebooks ??
          extra?.initialized_lorebooks
      ),
      ...(Array.isArray(record.swipes)
        ? { swipes: (record.swipes as unknown[]).map(String) }
        : {}),
      ...(typeof (record.swipeId ?? record.swipe_id) === 'number'
        ? { swipeId: Number(record.swipeId ?? record.swipe_id) }
        : {}),
      ...(Array.isArray(record.swipeInfo ?? record.swipe_info)
        ? {
            swipeInfo: (record.swipeInfo ?? record.swipe_info) as Record<
              string,
              unknown
            >[],
          }
        : {}),
    }
  }
  // 从尾部倒序收集到 MAX_MESSAGES 条即停：长会话流式更新时避免每次遍历全部历史。
  for (let index = messages.length - 1; index >= 0 && out.length < MAX_MESSAGES; index -= 1) {
    const message = messages[index]
    if (message.role === 'user') {
      out.push({
        id: message.id,
        role: 'user',
        text: message.content.slice(0, MAX_MESSAGE_CHARS),
        ...mvuFields(message),
        extra: message.stExtra,
      })
      continue
    }
    if (message.role !== 'assistant') {
      continue
    }
    const text = message.blocks
      .filter((block) => block.type === 'text')
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('')
    out.push({
      id: message.id,
      role: 'assistant',
      text: text.slice(0, MAX_MESSAGE_CHARS),
      name: message.speakerName,
      ...mvuFields(message),
      // 手机把楼层锚点写在 assistant 的 message.extra 里；丢了这个字段，
      // 刷新后 journal 无法 adopt 聊天文件，会一直停在 needsRead。
      extra: message.stExtra,
    })
  }
  return out.reverse()
}

/**
 * 作者脚本常把 `window.top` / `window.parent` 当成酒馆主窗口访问
 * （`window.top.addEventListener(...)`、`window.parent.SillyTavern...`）。
 * 沙箱 iframe 是 opaque origin，直接读这些属性会抛 SecurityError；Chrome 又
 * 不允许改写 `window.top`。这里在源码层面把可执行的顶层窗口访问改到
 * `window.__FLYAI_HOST__`（shim 提供的同文档代理），字符串/注释/模板字面量不动。
 */
export const adaptAuthorSource = (source: string): string => {
  // 方括号形式在字面量分割前先处理：`window["top"]` 的 key 是字符串，
  // 会在分词时被拆开。
  source = source.replace(
    /\b(window|self|globalThis)\s*(?:\?\.)?\[\s*(['"])(top|parent)\2\s*\]/g,
    'window.__FLYAI_HOST__'
  )
  const parts: { code: boolean; text: string }[] = []
  let code = ''
  let i = 0
  const flush = () => {
    if (code) {
      parts.push({ code: true, text: code })
      code = ''
    }
  }
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '/' && next === '/') {
      flush()
      let end = source.indexOf('\n', i)
      if (end < 0) {end = source.length}
      parts.push({ code: false, text: source.slice(i, end) })
      i = end
      continue
    }
    if (ch === '/' && next === '*') {
      flush()
      let end = source.indexOf('*/', i + 2)
      end = end < 0 ? source.length : end + 2
      parts.push({ code: false, text: source.slice(i, end) })
      i = end
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      flush()
      const quote = ch
      let j = i + 1
      while (j < source.length) {
        const c = source[j]
        if (c === '\\') {
          j += 2
          continue
        }
        if (c === quote) {
          j += 1
          break
        }
        // 模板字面量里的 ${...} 内部仍是代码；为保守起见整段不重写，
        // 作者脚本极少在模板表达式里访问 top/parent。
        j += 1
      }
      parts.push({ code: false, text: source.slice(i, j) })
      i = j
      continue
    }
    code += ch
    i += 1
  }
  flush()

  // 局部变量声明判定必须覆盖整段脚本：字符串/注释会把代码切成多片，
  // 若按单片刻判定，`const a=1, top=el('div'); ... top.appendChild(...)` 的
  // 后半片看不到声明，裸 top 会被误改写成宿主代理。
  const codeOnly = parts.filter((part) => part.code).map((part) => part.text).join('\n')
  const declaresLocal = [
    /\b(?:var|let|const|function)\s+(?:[\w$]+\s*)?\b(?:top|parent)\b/,
    /\b(?:var|let|const)\s+[^;\n]*?\b(?:top|parent)\s*=(?![=>])/,
    /\{[^}]*\b(?:top|parent)\b[^}]*\}\s*=/,
    /\bfunction\s*(?:[\w$]+\s*)?\([^)]*\b(?:top|parent)\b/,
    /(?:^|[^\w$.])\([^)]*\b(?:top|parent)\b[^)]*\)\s*=>/,
  ].some((pattern) => pattern.test(codeOnly))

  const rewrite = (text: string): string => {
    let out = text
    // window.top / window.parent / self.top / globalThis.parent（含可选链与空白）
    out = out.replace(
      /\b(window|self|globalThis)\s*(?:\?\.)?\.\s*(top|parent)\b/g,
      'window.__FLYAI_HOST__'
    )
    // 裸 top / parent：仅当脚本没有自己声明同名变量时改写。
    if (!declaresLocal) {
      out = out.replace(
        /(^|[^\w$.])(?:top|parent)\s*(?=[.[\]]|$)/g,
        '$1window.__FLYAI_HOST__'
      )
    }
    return out
  }

  return parts
    .map((part) => (part.code ? rewrite(part.text) : part.text))
    .join('')
}

/** 展示侧正则里的整页 HTML 应用：只改写内联脚本中的 top/parent 访问。 */
export const adaptHtmlScripts = (html: string): string =>
  html.replace(
    /<script\b([^>]*)>([\s\S]*?)<\/script>/gi,
    (all: string, attrs: string, body: string) =>
      /<script\b[^>]*\bsrc\s*=/i.test(all)
        ? all
        : `<script${attrs}>${adaptAuthorSource(body)}</script>`
  )

const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

const escapeScriptBody = (source: string): string =>
  source.replace(/<\/script/gi, '<\\/script')

/** 把卡内脚本里的 CDN import 映射到本地 shim，避免依赖外网。
 *
 * 很多卡（包括御主地界）不会写出完整 URL，而是先拼常量：
 *   const MVU_PATH = 'MagicalAstrogy/MagVarUpdate@' + MVU_SHA + '/artifact/bundle.js'
 *   'https://cdn.jsdelivr.net/gh/' + MVU_PATH
 * 所以除了字面量 URL，还要从 SHA 常量与 CDN 基础前缀还原出最终 URL。
 */
/**
 * 小手机（约会大作战）的 DALPhoneRuntime 需要真实酒馆的 `TavernHelper`、
 * `EjsTemplate` 以及 `/script.js`、`/scripts/world-info.js` 等原生模块，
 * 还会把请求发到 `/api/backends/chat-completions/generate`。这些在沙箱里都无法
 * 提供，所以用同一套接口的轻量实现覆盖：按手机预设拼系统提示 + 手机历史，再走
 * FlyAI 作者模型桥，回复统一包成 `<dal_phone_reply>` 供卡片解析。
 */
export const DAL_PHONE_RUNTIME_SOURCE = String.raw`
(function(){
  var PROTOCOL = '用当前联系人的口吻发消息，格式为 <dal_phone_reply><msg>一条消息</msg></dal_phone_reply>。每个 <msg> 是一个气泡，可用 sticker 属性发目录里的表情，可配文。不写旁白、动作或代码围栏。字面 <、>、& 转义为 &lt;、&gt;、&amp;。暂不回复就留空外层，打了字又删掉用 <typing/>。实收照片时按该次要求另附说明。';
  var RULES = '你正在扮演 {{char}}，通过手机与 {{user}} 私聊。只依据 {{char}} 本人亲历、当场目睹、{{user}} 已告知或公开传播的事实发言，不泄露场外秘密或他人私聊。结合联系人当前的所在地、在场、活动、心情及对玩家关系，用平时的口吻与长短句节奏自然回复；不替玩家发消息。';
  function text(value){
    return typeof value === 'string' ? value : (value == null ? '' : String(value));
  }
  function fill(value, char, user){
    return text(value).replace(/\{\{char\}\}/g, char).replace(/\{\{user\}\}/g, user);
  }
  function escapeXml(value){
    return text(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function historyMessages(args){
    var list = Array.isArray(args.phoneMessages) ? args.phoneMessages : [];
    return list.map(function(item){
      return {
        role: item && item.role === 'assistant' ? 'assistant' : 'user',
        content: text(item && (item.content != null ? item.content : item.text))
      };
    }).filter(function(item){ return item.content; });
  }
  function currentUser(args){
    var outgoing = Array.isArray(args.outgoing) ? args.outgoing : [];
    if (outgoing.length) {
      return outgoing.map(function(item){ return text(item && item.text); })
        .filter(Boolean).join('\n');
    }
    return text(args.currentInput);
  }
  function buildMessages(args){
    args = args || {};
    var contact = args.contact || {};
    var char = text(contact.name);
    var user = text(contact.userName);
    var sources = {
      charDescription: text(contact.description),
      charPersonality: text(contact.personality),
      scenario: text(contact.scenario),
      personaDescription: text(contact.persona),
      dialogueExamples: text(contact.examples),
      contactMemo: text(contact.memo),
      mainlineReference: (Array.isArray(args.mainline) ? args.mainline : []).map(function(item){
        return text(item && (item.content != null ? item.content : item.text || item));
      }).filter(Boolean).join('\n')
    };
    var history = historyMessages(args);
    var lastUser = currentUser(args);
    var preset = args.preset && Array.isArray(args.preset.prompts) ? args.preset : null;
    var messages = [];
    var inserted = false;
    function pushHistory(){
      if (inserted) return;
      inserted = true;
      for (var i = 0; i < history.length; i += 1) messages.push(history[i]);
      if (lastUser) messages.push({ role: 'user', content: lastUser });
    }
    if (preset) {
      preset.prompts.forEach(function(prompt){
        if (!prompt || prompt.enabled === false) return;
        var source = prompt.source || (prompt.marker ? prompt.id : null);
        if (source === 'chatHistory') { pushHistory(); return; }
        var body = prompt.content;
        if (source && Object.prototype.hasOwnProperty.call(sources, source)) {
          body = sources[source];
        }
        if (source === 'replyProtocol' && !body) body = PROTOCOL;
        if (typeof body !== 'string' || !body.trim()) return;
        messages.push({
          role: prompt.role === 'user' ? 'user'
            : (prompt.role === 'assistant' ? 'assistant' : 'system'),
          content: fill(body, char, user)
        });
      });
    }
    if (!preset || !messages.length) {
      messages.push({ role: 'system', content: fill(RULES, char, user) });
      messages.push({ role: 'system', content: PROTOCOL });
    }
    if (!inserted) pushHistory();
    if (!messages.some(function(item){ return item.role === 'user' && item.content; })) {
      messages.push({ role: 'user', content: lastUser || '……' });
    }
    return messages;
  }
  function normalizeReply(value){
    var body = text(value);
    if (/<dal_phone_reply[\s>]/i.test(body)) return body;
    var plain = body.replace(/<[^>]+>/g, '').trim();
    return '<dal_phone_reply><msg>' + escapeXml(plain) + '</msg></dal_phone_reply>';
  }
  function generate(messages){
    var run = window.__flyaiGenerate;
    if (typeof run !== 'function') {
      return Promise.reject(new Error('FlyAI 作者模型接口不可用，请重新打开面板。'));
    }
    return run('phone', { messages: messages }).then(function(value){
      return { choices: [{ message: { role: 'assistant', content: normalizeReply(value) } }] };
    });
  }
  var runtime = {
    prepareFromHost: function(args){
      return Promise.resolve({ messages: buildMessages(args), sentPhotos: [] });
    },
    prepareMemoryFromHost: function(args){
      return Promise.resolve({
        messages: Array.isArray(args && args.messages) ? args.messages : []
      });
    },
    prepareSocialFromHost: function(args){
      return Promise.resolve({
        messages: Array.isArray(args && args.messages) ? args.messages : []
      });
    },
    sendPrepared: function(prepared, options){
      if (options && typeof options.guard === 'function') options.guard();
      return generate(prepared && Array.isArray(prepared.messages) ? prepared.messages : []);
    },
    responseText: function(value){
      if (typeof value === 'string') return value;
      var choice = value && value.choices && value.choices[0];
      if (choice) {
        return text(choice.message && choice.message.content != null
          ? choice.message.content : choice.text);
      }
      return text(value && (value.content || value.text));
    },
    capabilities: { phone: true, source: 'flyai-author-bridge' }
  };
  window.DALPhoneRuntime = runtime;
  try {
    window.__DAL_PHONE_RUNTIME_SHA__ =
      '51f20c76a4d5f9a6d541e1ffc2613f0ba7962e8f9c5954053831a9f9577b0148';
  } catch (e) {}
})();
`

const buildImportMap = (
  source: string,
  extras?: Record<string, string>
): string => {
  const imports: Record<string, string> = { ...(extras ?? {}) }
  const mvu = `data:text/javascript,${encodeURIComponent(
    'export const Mvu = globalThis.Mvu; export default Mvu;'
  )}`
  // 卡会把 globalThis.registerMvuSchema 覆盖成这个导出函数（红楼批次115）。
  // 若转发时再动态取 globalThis，就会自己调自己无限递归；必须在模块求值
  // 时先抓住原始实现。
  const zod = `data:text/javascript,${encodeURIComponent(
    'const impl = globalThis.registerMvuSchema; ' +
      'export const registerMvuSchema = (...a) => ' +
      '(typeof impl === "function" ? impl : globalThis.registerMvuSchema)(...a);'
  )}`
  const add = (url: string, target: string) => {
    if (url && !imports[url]) {
      imports[url] = target
    }
  }
  // 1) 字面量完整 URL
  for (const match of source.matchAll(/["'](https?:\/\/[^\s"']+)["']/g)) {
    const url = match[1]
    if (/MagVarUpdate(?:@[^/]+)?\/artifact\/bundle|MVU-offline@[^/]+\/mvu_bundle_full/i.test(url)) {
      add(url, mvu)
    } else if (/\/mvu_zod\.js(?:[?#]|$)/i.test(url)) {
      add(url, zod)
    }
  }
  // 2) 拼接常量：CDN 基础前缀 + SHA + 固定路径
  const bases: string[] = []
  for (const match of source.matchAll(/["'](https?:\/\/[^"']+\/gh\/)["']/g)) {
    if (!bases.includes(match[1])) {
      bases.push(match[1])
    }
  }
  const shas: string[] = []
  for (const match of source.matchAll(
    /(?:const|let|var)\s+\w*(?:SHA|HASH|VERSION)\w*\s*=\s*["']([0-9a-f]{7,40})["']/gi
  )) {
    if (!shas.includes(match[1])) {
      shas.push(match[1])
    }
  }
  for (const base of bases) {
    for (const sha of shas) {
      add(`${base}MagicalAstrogy/MagVarUpdate@${sha}/artifact/bundle.js`, mvu)
      add(`${base}StageDog/tavern_resource@${sha}/dist/util/mvu_zod.js`, zod)
    }
  }
  if (Object.keys(imports).length === 0) {
    return ''
  }
  return `<script type="importmap">${JSON.stringify({ imports })}</script>`
}

const contentSecurityPolicy = (externalMedia: boolean): string =>
  [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' data: blob: https://cdn.jsdelivr.net https://fastly.jsdelivr.net https://gcore.jsdelivr.net https://testingcf.jsdelivr.net https://cdn.statically.io https://raw.githack.com https://cdnjs.cloudflare.com https://unpkg.com https://code.jquery.com",
    "style-src 'unsafe-inline' https: data:",
    `img-src data: blob:${externalMedia ? ' https:' : ''}`,
    `media-src data: blob:${externalMedia ? ' https:' : ''}`,
    'font-src data: https:',
    "connect-src 'none'",
    // 手札舆图/约会大作战地图是卡内嵌套 iframe（srcdoc 或 CDN 页面）
    `frame-src 'self' data: blob:${externalMedia ? ' https:' : ''}`,
    "worker-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')

const chatMarkup = (
  messages: readonly AuthorRuntimeMessage[],
  panelHtml: string
): string => {
  if (messages.length === 0) {
    return `<div id="chat"><div class="mes" mesid="0" data-is-user="false"><div class="mes_text">${panelHtml}</div></div></div>`
  }
  const parts = messages.map((message, index) => {
    const isLast = index === messages.length - 1
    // 消息正文只为作者脚本提供 DOM 文本，不直接展示（否则长对话会把整段
    // 聊天记录倒进状态面板）。用离屏 span 保留 textContent/innerText。
    const body = `<span class="flyai-mirror-text">${escapeHtml(message.text)}</span>${isLast ? panelHtml : ''}`
    return `<div class="mes" mesid="${index}" data-is-user="${
      message.role === 'user' ? 'true' : 'false'
    }"><div class="mes_text">${body}</div></div>`
  })
  return `<div id="chat">${parts.join('')}</div>`
}

type ShimOptions = {
  messages: readonly AuthorRuntimeMessage[]
  variables?: Record<string, unknown> | null
  chatMetadata?: Record<string, unknown> | null
  character?: { name?: string; description?: string; avatar?: string | null }
  writeContext?: CardWriteContext
  globalVariables?: Record<string, unknown> | null
  scopedVariables?: Record<string, unknown> | null
  sessionId?: string
  chatId?: string
  userName?: string
  canWrite?: boolean
  canAct?: boolean
  /** 卡内剧情清单的标题 → uid 映射（由脚本里的目录解出） */
  storyUidMap?: StoryUidMap | null
}

const buildShim = ({
  messages,
  variables,
  chatMetadata,
  character,
  writeContext,
  globalVariables,
  scopedVariables,
  sessionId,
  chatId,
  userName,
  canWrite,
  canAct,
  storyUidMap,
}: ShimOptions): string => {
  const messageData = JSON.stringify(messages)
  const chatVariables = JSON.stringify({
    stat_data:
      variables && typeof variables === 'object' ? variables : {},
  })
  const chatMetadataData = JSON.stringify(
    chatMetadata && typeof chatMetadata === 'object' ? chatMetadata : {}
  )
  const characterData = JSON.stringify({
    name: character?.name ?? '',
    description: character?.description ?? '',
    avatar: character?.avatar ?? '',
  })
  const worldbookData = JSON.stringify({
    name: writeContext?.worldbook?.name ?? '',
    entries: writeContext?.worldbook?.entries ?? [],
    charWorldName: writeContext?.characterWorldName ?? '',
    character: writeContext?.character ?? {},
    scopedVariables:
      scopedVariables && typeof scopedVariables === 'object' ? scopedVariables : {},
  })
  return `(function(){
  var HOST = window.parent || window;
  try { Object.defineProperty(window, 'parent', { value: window, configurable: true }); } catch (e) {}
  try { Object.defineProperty(window, 'top', { value: window, configurable: true }); } catch (e) {}
  // 源码里对 window.top / window.parent 的访问会改写成 __FLYAI_HOST__；
  // 代理把 DOM/事件/酒馆对象转发到当前文档，postMessage 转到真实宿主。
  var hostProxy = window;
  try {
    hostProxy = new Proxy(window, {
      get: function(target, prop){
        if (prop === 'postMessage') {
          return function(data){ try { HOST.postMessage(data, '*'); } catch (e) {} };
        }
        if (prop === 'parent' || prop === 'top') return hostProxy;
        var value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
      set: function(target, prop, value){ target[prop] = value; return true; }
    });
  } catch (e) { hostProxy = window; }
  window.__FLYAI_HOST__ = hostProxy;
  var VERSION = ${CARD_APP_PROTOCOL_VERSION};
  var STCORE = globalThis.__FLYAI_ST_CORE__;
  var RESIZE = ${escapeForScript(CARD_MSG_RESIZE)};
  var READY = ${escapeForScript(CARD_MSG_READY)};
  var ERROR_EVENT = ${escapeForScript(CARD_MSG_ERROR)};
  var MSG_VARS = ${escapeForScript(AUTHOR_MSG_VARS)};
  var MSG_WRITE = ${escapeForScript(AUTHOR_MSG_WRITE)};
  var MSG_WRITE_RESULT = ${escapeForScript(AUTHOR_MSG_WRITE_RESULT)};
  var MSG_COMPOSE = ${escapeForScript(AUTHOR_MSG_COMPOSE)};
  var MSG_ACTION = ${escapeForScript(AUTHOR_MSG_ACTION)};
  var MSG_WRITE_WORLD = ${escapeForScript(AUTHOR_MSG_WRITE_WORLD)};
  var MSG_WRITE_CHARACTER = ${escapeForScript(AUTHOR_MSG_WRITE_CHARACTER)};
  var MSG_EVENT = ${escapeForScript(AUTHOR_MSG_EVENT)};
  var MSG_GENERATE = ${escapeForScript(AUTHOR_MSG_GENERATE)};
  var MSG_GENERATE_RESULT = ${escapeForScript(AUTHOR_MSG_GENERATE_RESULT)};
  var MSG_PHONE_MAINLINE = ${escapeForScript(AUTHOR_MSG_PHONE_MAINLINE)};
  var MSG_INJECT_PROMPTS = ${escapeForScript(AUTHOR_MSG_INJECT_PROMPTS)};
  var MSG_SAVE_METADATA = ${escapeForScript(AUTHOR_MSG_SAVE_METADATA)};
  var MSG_SAVE_METADATA_RESULT = ${escapeForScript(AUTHOR_MSG_SAVE_METADATA_RESULT)};
  var MSG_SAVE_MESSAGES = ${escapeForScript(AUTHOR_MSG_SAVE_MESSAGES)};
  var MSG_SAVE_MESSAGES_RESULT = ${escapeForScript(AUTHOR_MSG_SAVE_MESSAGES_RESULT)};
  var MSG_GENERATE_MAIN = ${escapeForScript(AUTHOR_MSG_GENERATE_MAIN)};
  var MSG_GENERATE_MAIN_RESULT = ${escapeForScript(AUTHOR_MSG_GENERATE_MAIN_RESULT)};
  var MSG_GLOBAL_VARS = ${escapeForScript(AUTHOR_MSG_GLOBAL_VARS)};
  var MSG_SCOPE_VARS = ${escapeForScript(AUTHOR_MSG_SCOPE_VARS)};
  var MESSAGES = JSON.parse(${escapeForScript(messageData)});
  // 酒馆 context().chat 必须是稳定、可原地修改的数组：扩展（小手机）会把
  // dal_phone_source 等楼层身份写进 message.extra/swipe_info，再靠 keys() 读回。
  // 如果每次 getContext() 都重新 map 一份，赋值会丢失，发送时报“剧情楼层尚未就绪”。
  var CHAT = [];
  var CHAT_VARIABLES = JSON.parse(${escapeForScript(chatVariables)});
  var CHARACTER = JSON.parse(${escapeForScript(characterData)});
  var WORLD = JSON.parse(${escapeForScript(worldbookData)});
  // 卡内剧情条目的原始 uid 目录（脚本里打包的 OWNED_PLOT_UIDS/entryComment）。
  // 导入时酒馆 uid 丢失，按它还原世界书条目的 uid，卡的启用核对才能通过。
  var STORY_UID_MAP = JSON.parse(${escapeForScript(
    JSON.stringify(storyUidMap || null)
  )});
  var WORLD_ENTRIES = Array.isArray(WORLD.entries) ? WORLD.entries : [];
  var CHARACTER_FIELDS = WORLD.character && typeof WORLD.character === 'object' ? WORLD.character : {};
  var SESSION_ID = ${escapeForScript(sessionId ?? '')};
  var CHAT_ID = ${escapeForScript(chatId ?? sessionId ?? '')};
  // 酒馆 chat_metadata.integrity：扩展用它识别同一聊天存档（约会大作战小手机）。
  // 宿主没有该字段，用稳定的会话 id 兜底，刷新后保持一致。
  function ensureChatIntegrity(meta){
    if (meta && typeof meta === 'object' && CHAT_ID &&
        (!meta.integrity || typeof meta.integrity !== 'string')) {
      meta.integrity = CHAT_ID;
    }
    return meta;
  }
  var USER_NAME = ${escapeForScript(userName ?? '')};
  var CAN_WRITE = ${canWrite === true};
  var CAN_ACT = ${canAct === true};
  function clone(value){
    try { return JSON.parse(JSON.stringify(value)); } catch (e) { return {}; }
  }
  function isPlainObject(value){
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }
  function emptyMvuData(){
    return { stat_data: {}, display_data: {}, delta_data: {}, initialized_lorebooks: {} };
  }
  // 把镜像消息（可能是宿主 statData 形状、MvuData 信封或 ST variables 数组）
  // 统一成楼层变量信封。缺失字段不伪造，toMvuData 再补空对象。
  function rawMessageMvuData(message){
    if (!isPlainObject(message)) return {};
    if (isPlainObject(message.data)) return message.data;
    if (isPlainObject(message.variables)) return message.variables;
    if (Array.isArray(message.variables) && message.variables.length) {
      var swipe = typeof message.swipe_id === 'number' ? message.swipe_id : 0;
      if (swipe < 0 || swipe >= message.variables.length) swipe = 0;
      if (isPlainObject(message.variables[swipe])) return message.variables[swipe];
    }
    var out = {};
    if (isPlainObject(message.statData)) out.stat_data = message.statData;
    else if (isPlainObject(message.stat_data)) out.stat_data = message.stat_data;
    var display = message.displayData !== undefined ? message.displayData : message.display_data;
    if (isPlainObject(display)) out.display_data = display;
    var delta = message.deltaData !== undefined ? message.deltaData : message.delta_data;
    if (isPlainObject(delta)) out.delta_data = delta;
    var init = message.initializedLorebooks !== undefined
      ? message.initializedLorebooks : message.initialized_lorebooks;
    if (isPlainObject(init)) out.initialized_lorebooks = init;
    return out;
  }
  function rawMessageHasMvu(message){
    if (!isPlainObject(message)) return false;
    if (isPlainObject(message.data)) return true;
    if (isPlainObject(message.variables)) return true;
    if (Array.isArray(message.variables) && message.variables.length) return true;
    return isPlainObject(message.statData) || isPlainObject(message.stat_data) ||
      isPlainObject(message.displayData) || isPlainObject(message.display_data) ||
      isPlainObject(message.deltaData) || isPlainObject(message.delta_data) ||
      isPlainObject(message.initializedLorebooks) || isPlainObject(message.initialized_lorebooks);
  }
  function messageMvuDataAt(index){
    if (index < 0 || index >= MESSAGES.length) return emptyMvuData();
    return toMvuData(rawMessageMvuData(MESSAGES[index]));
  }
  // ST 形状的聊天镜像：保持对象引用，供 ensureSourceIds / branchKeys 原地写入。
  function ensureChatMirror(){
    var total = MESSAGES.length;
    for (var i = 0; i < total; i += 1) {
      var message = MESSAGES[i] || {};
      var role = message.role === 'user' ? 'user'
        : (message.role === 'system' ? 'system' : 'assistant');
      var item = CHAT[i];
      var text = String(message.text == null ? '' : message.text);
      var envelope = rawMessageHasMvu(message) ? toMvuData(rawMessageMvuData(message)) : null;
      var swipeId = typeof message.swipeId === 'number' ? message.swipeId
        : (typeof message.swipe_id === 'number' ? message.swipe_id : 0);
      var swipes = Array.isArray(message.swipes) && message.swipes.length
        ? message.swipes.map(String)
        : [text];
      if (!item) {
        item = CHAT[i] = {
          message_id: i,
          id: message.id ? String(message.id) : '',
          name: String(message.name || (role === 'user' ? USER_NAME : CHARACTER.name)),
          is_user: role === 'user',
          is_system: role === 'system',
          mes: text,
          message: text,
          swipe_id: swipeId,
          swipes: swipes,
          extra: message.extra && typeof message.extra === 'object' ? clone(message.extra) : {},
          swipe_info: [],
          variables: envelope ? [envelope] : [{ stat_data: {} }]
        };
      } else {
        item.message_id = i;
        if (!item.id && message.id) item.id = String(message.id);
        if (message.name) item.name = String(message.name);
        item.is_user = role === 'user';
        item.is_system = role === 'system';
        item.mes = text;
        item.message = text;
        item.swipe_id = swipeId;
        item.swipes = swipes;
        if (!item.extra || typeof item.extra !== 'object') item.extra = {};
        if (message.extra && typeof message.extra === 'object') {
          // MESSAGES 是当前 iframe 的权威状态；setChatMessages 可能改写已有
          // extra（手机的楼层锚点 messageId/replyId），不能只补缺失键。
          item.extra = clone(message.extra);
        }
        if (!Array.isArray(item.swipe_info)) item.swipe_info = [];
        if (envelope) item.variables = [envelope];
      }
    }
    if (CHAT.length > total) CHAT.splice(total);
    return CHAT;
  }
  // 与卡片侧同一套：会话 chatMetadata 保留键持久化，刷新后恢复。
  function storage(kind){
    var metaKey = kind === 'session' ? '__flyai_storage_session' : '__flyai_storage_local';
    var data = null;
    var saveTimer = null;
    function ensure(){
      if (data) return data;
      var source = CHAT_METADATA && CHAT_METADATA[metaKey];
      data = source && typeof source === 'object' ? clone(source) : {};
      return data;
    }
    function flush(){
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      saveMetadata().catch(function(){});
    }
    function persist(immediate){
      if (!CHAT_METADATA || typeof CHAT_METADATA !== 'object') return;
      CHAT_METADATA[metaKey] = clone(ensure());
      // 合并高频 localStorage 写入；清理旧草稿立即落库。
      if (immediate) { flush(); return; }
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(function(){ saveTimer = null; flush(); }, 400);
    }
    try { window.addEventListener('pagehide', flush); } catch (e) {}
    return {
      getItem: function(k){ k = String(k); var d = ensure(); return Object.prototype.hasOwnProperty.call(d, k) ? d[k] : null; },
      setItem: function(k, v){ ensure()[String(k)] = String(v); persist(false); },
      removeItem: function(k){ delete ensure()[String(k)]; persist(true); },
      clear: function(){ data = {}; persist(true); },
      key: function(i){ return Object.keys(ensure())[i] || null; },
      get length(){ return Object.keys(ensure()).length; }
    };
  }
  try { Object.defineProperty(window, 'localStorage', { value: storage('local'), configurable: true }); } catch (e) {}
  try { Object.defineProperty(window, 'sessionStorage', { value: storage('session'), configurable: true }); } catch (e) {}
  // 沙箱内原生 indexedDB.open 抛 SecurityError；扩展只要探测到 indexedDB 存在就
  // 启用日志/媒体库，随后整个手机流程卡死。换成进程内桩，刷新后由聊天文件回读。
  try {
    if (STCORE.installIndexedDbShim) {
      STCORE.installIndexedDbShim(window, {
        load: function(){
          return CHAT_METADATA && CHAT_METADATA.__flyai_idb__;
        },
        save: function(data){
          if (!data || typeof data !== 'object') return;
          CHAT_METADATA.__flyai_idb__ = data;
          try { saveMetadata().catch(function(){}); } catch (e) {}
        }
      });
    }
  } catch (e) {}
  // 沙箱 iframe 里 navigator.locks.request 会抛 SecurityError；换成页面内串行桩
  try {
    var lockChains = {};
    Object.defineProperty(window.navigator, 'locks', {
      configurable: true,
      value: {
        request: function(name, options, callback){
          if (typeof options === 'function') { callback = options; options = null; }
          var key = String(name || '');
          var prev = lockChains[key] || Promise.resolve();
          var run = function(){
            return typeof callback === 'function'
              ? callback({ name: key, mode: 'exclusive' })
              : undefined;
          };
          var result = prev.then(run, run);
          lockChains[key] = result.then(function(){}, function(){});
          return result;
        },
        query: function(){ return Promise.resolve({ held: [], pending: [] }); }
      }
    });
  } catch (e) {}

  var listeners = {};
  function on(event, handler, once, first){
    if (typeof handler !== 'function') return;
    var key = String(event);
    var list = listeners[key] = listeners[key] || [];
    var item = { fn: handler, once: !!once };
    if (first) list.unshift(item); else list.push(item);
  }
  function off(event, handler){
    var key = String(event);
    var list = listeners[key];
    if (!list) return;
    if (!handler) { delete listeners[key]; return; }
    var next = [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].fn !== handler) next.push(list[i]);
    }
    listeners[key] = next;
  }
  function emit(event){
    var key = String(event);
    var args = Array.prototype.slice.call(arguments, 1);
    var list = (listeners[key] || []).slice();
    var results = [];
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      if (item.once) off(key, item.fn);
      // 同步调用：卡内监听器常依赖“emit 后立刻可读”；
      // 返回 Promise（all）供 eventEmitAndWait 等到异步处理器 resolve。
      try {
        var out = item.fn.apply(null, args);
        results.push(Promise.resolve(out).catch(function(e){ try { console.error(e); } catch (ignore) {} }));
      } catch (e) { try { console.error(e); } catch (ignore) {} }
    }
    return Promise.all(results);
  }
  function eventReturn(event, handler){
    on(event, handler, false, false);
    return { stop: function(){ off(event, handler); } };
  }
  var eventSource = {
    on: function(event, handler){ return eventReturn(event, handler); },
    once: function(event, handler){ on(event, handler, true, false); return { stop: function(){ off(event, handler); } }; },
    makeFirst: function(event, handler){ on(event, handler, false, true); return { stop: function(){ off(event, handler); } }; },
    makeLast: function(event, handler){ on(event, handler, false, false); return { stop: function(){ off(event, handler); } }; },
    off: function(event, handler){ off(event, handler); },
    removeListener: function(event, handler){ off(event, handler); },
    emit: emit,
    emitAndWait: emit
  };
  window.eventOn = function(event, handler){ return eventReturn(event, handler); };
  window.eventOnce = function(event, handler){
    on(event, handler, true, false);
    return { stop: function(){ off(event, handler); } };
  };
  window.eventOff = function(event, handler){ off(event, handler); };
  window.eventEmit = emit;
  window.eventEmitAndWait = emit;
  window.eventMakeFirst = function(event, handler){
    on(event, handler, false, true);
    return { stop: function(){ off(event, handler); } };
  };
  window.eventMakeLast = function(event, handler){
    on(event, handler, false, false);
    return { stop: function(){ off(event, handler); } };
  };
  // 酒馆助手的脚本按钮：getButtonEvent(name) 注册事件，同时把按钮挂到面板
  // 右下角；否则卡里的“随身手札”等入口没有可点击的宿主 UI。
  var customButtonEvents = {};
  window.getButtonEvent = function(name){
    var key = String(name || '');
    var eventName = 'flyai_script_button_' + key;
    if (!customButtonEvents[key]) {
      customButtonEvents[key] = true;
      try {
        var button = document.createElement('button');
        button.type = 'button';
        button.textContent = key;
        button.setAttribute('data-flyai-author-button', key);
        button.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;' +
          'padding:6px 12px;border-radius:999px;border:1px solid rgba(120,90,50,.45);' +
          'background:#fffaf0;color:#5b4630;font:13px/1.4 system-ui,sans-serif;' +
          'box-shadow:0 2px 8px rgba(0,0,0,.16);cursor:pointer;';
        button.addEventListener('click', function(){ emit(eventName); });
        (document.body || document.documentElement).appendChild(button);
      } catch (e) {}
    }
    return eventName;
  };
  window.eventRemoveListener = function(event, handler){ off(event, handler); };
  window.eventClearEvent = function(event){ off(event); };
  window.eventClearListener = function(handler){
    for (var key in listeners) off(key, handler);
  };
  window.eventClearAll = function(){ listeners = {}; };
  window.tavern_events = STCORE.tavernEvents;
  window.iframe_events = STCORE.iframeEvents;
  var MVU_EVENTS = {
    // 上游 exported.mvu.d.ts 的历史拼写就是 initiailized；旧的本地拼写作为别名兼容。
    VARIABLE_INITIALIZED: 'mag_variable_initiailized',
    VARIABLE_INITIALIZED_LEGACY: 'mag_variable_initialized',
    VARIABLE_UPDATE_STARTED: 'mag_variable_update_started',
    COMMAND_PARSED: 'mag_command_parsed',
    VARIABLE_UPDATE_ENDED: 'mag_variable_update_ended',
    BEFORE_MESSAGE_UPDATE: 'mag_before_message_update',
    SINGLE_VARIABLE_UPDATED: 'mag_variable_updated',
    VARIABLE_UPDATE_AVAILABLE: 'mag_variable_update_available',
    COMMAND_EXECUTED: 'mag_command_executed'
  };
  var MVU_SCHEMA = null;
  var extraAnalysisDepth = 0;
  var mvuInitialized = false;
  // 非 chat 作用域各自独立存储；避免 global/character/preset 读写串到 chat。
  var SCOPED_INITIAL = WORLD.scopedVariables && typeof WORLD.scopedVariables === 'object'
    ? WORLD.scopedVariables : {};
  var SCOPE_VARS = {
    character: isPlainObject(SCOPED_INITIAL.character) ? clone(SCOPED_INITIAL.character) : {},
    preset: isPlainObject(SCOPED_INITIAL.preset) ? clone(SCOPED_INITIAL.preset) : {},
    extension: isPlainObject(SCOPED_INITIAL.extension) ? clone(SCOPED_INITIAL.extension) : {},
    script: isPlainObject(SCOPED_INITIAL.script) ? clone(SCOPED_INITIAL.script) : {}
  };
  try {
    if (!Object.keys(SCOPE_VARS.character).length &&
        isPlainObject(CHARACTER_FIELDS) && isPlainObject(CHARACTER_FIELDS.variables)) {
      SCOPE_VARS.character = clone(CHARACTER_FIELDS.variables);
    }
  } catch (e) {}

  function lastIndex(){ return MESSAGES.length ? MESSAGES.length - 1 : 0; }
  function resolveMessageIndex(id){
    if (!MESSAGES.length) return -1;
    if (id === 'latest' || id === 'last' || id === undefined || id === null || id === '') {
      return MESSAGES.length - 1;
    }
    if (id === 'last_user') {
      for (var i = MESSAGES.length - 1; i >= 0; i -= 1) {
        if (MESSAGES[i].role === 'user') return i;
      }
      return -1;
    }
    if (id === 'last_char') {
      for (var j = MESSAGES.length - 1; j >= 0; j -= 1) {
        if (MESSAGES[j].role === 'assistant') return j;
      }
      return -1;
    }
    var n = Number(id);
    if (!isFinite(n) || n !== Math.floor(n)) return -1;
    if (n < 0) n = MESSAGES.length + n;
    if (n < 0 || n >= MESSAGES.length) return -1;
    return n;
  }
  function resolveId(id){
    var index = resolveMessageIndex(id);
    return index < 0 ? lastIndex() : index;
  }
  function messageAt(index){
    var message = MESSAGES[index];
    if (!message) return null;
    var text = String(message.text || '');
    return {
      message_id: index,
      message: text,
      mes: text,
      name: message.name || (message.role === 'user' ? '' : CHARACTER.name),
      is_user: message.role === 'user',
      is_system: false,
      swipes: Array.isArray(message.swipes) && message.swipes.length
        ? message.swipes.slice() : [text],
      swipe_id: typeof message.swipeId === 'number' ? message.swipeId : 0,
      data: messageMvuDataAt(index),
      extra: { variables: messageMvuDataAt(index) }
    };
  }
  window.getChatMessages = function(range, options){
    return STCORE.getChatMessages(
      MESSAGES,
      range == null ? -1 : range,
      options || {},
      { charName: CHARACTER.name, userName: USER_NAME }
    );
  };
  window.getCurrentMessageId = function(){ return lastIndex(); };
  window.getLastMessageId = function(){ return lastIndex(); };
  window.getLastMessage = function(){ return (MESSAGES[lastIndex()] || {}).text || ''; };

  function normalizeMvu(value){
    return STCORE.normalizeMvu(value);
  }
  function toMvuData(value){
    return STCORE.toMvuData(value);
  }
  function validateStatData(value){
    if (!MVU_SCHEMA || !isPlainObject(value)) return value;
    try {
      if (typeof MVU_SCHEMA.safeParse === 'function') {
        var result = MVU_SCHEMA.safeParse(value);
        if (result && result.success) {
          return isPlainObject(result.data) ? clone(result.data) : value;
        }
        if (result && result.success === false && typeof console !== 'undefined' && console.warn) {
          try { console.warn('flyai-mvu-schema-validation-failed', result.error || ''); } catch (e) {}
        }
        return value;
      }
      if (typeof MVU_SCHEMA.parse === 'function') {
        var parsed = MVU_SCHEMA.parse(value);
        if (parsed !== undefined) return isPlainObject(parsed) ? clone(parsed) : value;
      }
    } catch (e) {
      if (typeof console !== 'undefined' && console.warn) {
        try { console.warn('flyai-mvu-schema-validation-failed', e); } catch (ignore) {}
      }
    }
    return value;
  }
  function prepareMvu(value){
    var env = toMvuData(value);
    env.stat_data = validateStatData(env.stat_data);
    return env;
  }
  function messageVariables(index){
    var message = MESSAGES[index];
    if (message && message.statData && typeof message.statData === 'object') return message.statData;
    if (message && isPlainObject(message.stat_data)) return message.stat_data;
    return null;
  }
  function chatStat(){
    return CHAT_VARIABLES && CHAT_VARIABLES.stat_data && typeof CHAT_VARIABLES.stat_data === 'object'
      ? CHAT_VARIABLES.stat_data
      : {};
  }
  function chatMvuData(){ return toMvuData(CHAT_VARIABLES); }
  function ensureMvuInitialized(){
    if (mvuInitialized) return;
    mvuInitialized = true;
    var data = chatMvuData();
    emit(MVU_EVENTS.VARIABLE_INITIALIZED, clone(data));
    emit(MVU_EVENTS.VARIABLE_INITIALIZED_LEGACY, clone(data));
  }
  function emitMvuUpdateEvents(before, after){
    emit(MVU_EVENTS.SINGLE_VARIABLE_UPDATED, null, null, null, clone(after.stat_data || {}));
    emit(MVU_EVENTS.VARIABLE_UPDATE_ENDED, clone(after), clone(before));
  }
  // 生成结束后宿主推送新变量快照时，补齐上游的 MVU 生成链路事件：
  // VARIABLE_UPDATE_STARTED -> COMMAND_PARSED -> BEFORE_MESSAGE_UPDATE
  // -> SINGLE_VARIABLE_UPDATED -> VARIABLE_UPDATE_ENDED。
  function mvuChangedMessages(previousCount, incomingMessages){
    var changed = [];
    if (!incomingMessages || previousCount <= 0) return changed;
    var start = Math.max(0, previousCount - 1);
    for (var index = start; index < incomingMessages.length; index += 1) {
      var message = incomingMessages[index] || {};
      if (message.role !== 'assistant') continue;
      var old = MESSAGES[index];
      var nextText = String(message.text || '');
      if (old && old.role === 'assistant' && String(old.text || '') === nextText) continue;
      changed.push({ index: index, text: nextText });
    }
    return changed;
  }
  function emitMvuGenerationEvents(changed, beforeVariables, nextVariables){
    if (!changed.length) return;
    var hasStat = beforeVariables && beforeVariables.stat_data &&
      typeof beforeVariables.stat_data === 'object';
    for (var index = 0; index < changed.length; index += 1) {
      var item = changed[index];
      var commands = [];
      if (hasStat && item.text) {
        try {
          STCORE.parseMvuMessage(item.text, beforeVariables, validateStatData);
          commands = clone(STCORE._lastParsedCommands || []);
        } catch (e) {
          commands = [];
        }
      }
      emit(MVU_EVENTS.COMMAND_PARSED, clone(beforeVariables), commands, item.text);
    }
    CHAT_VARIABLES = nextVariables;
    for (var position = 0; position < changed.length; position += 1) {
      var entry = changed[position];
      emit(MVU_EVENTS.BEFORE_MESSAGE_UPDATE, {
        variables: clone(chatMvuData()),
        message_id: entry.index,
        swipe_id: 0,
        message_content: entry.text
      });
    }
  }

  var variableWriteSeq = 0;
  var pendingVariableWrites = {};
  // 本地刚写入、宿主还没确认时，忽略旧的 VARS 快照，避免把手机刚写进去的
  // dal_phone 回滚成父组件的旧状态。
  var chatWritesInFlight = 0;
  var chatWriteBase = null;
  var chatWriteFailed = false;
  function endChatVariableWrite(){
    if (chatWritesInFlight > 0) chatWritesInFlight -= 1;
    if (chatWritesInFlight > 0) return;
    if (chatWriteFailed && chatWriteBase) {
      CHAT_VARIABLES = chatWriteBase;
      emit(MVU_EVENTS.SINGLE_VARIABLE_UPDATED, null, null, null, clone(chatStat()));
    }
    chatWriteBase = null;
    chatWriteFailed = false;
  }
  function sendVariableWrite(payload, meta){
    var id = 'w' + (++variableWriteSeq);
    return new Promise(function(resolve, reject){
      var timer = setTimeout(function(){
        delete pendingVariableWrites[id];
        if (meta.scope === 'chat') {
          chatWriteFailed = true;
          endChatVariableWrite();
        } else if (typeof meta.rollback === 'function') {
          try { meta.rollback(); } catch (e) {}
        }
        reject(new Error('flyai-variable-write-timeout'));
      }, 15000);
      pendingVariableWrites[id] = {
        resolve: resolve,
        reject: reject,
        timer: timer,
        scope: meta.scope,
        rollback: meta.rollback
      };
      try {
        var message = {
          v: VERSION,
          type: MSG_WRITE,
          id: id
        };
        for (var key in payload) {
          if (Object.prototype.hasOwnProperty.call(payload, key)) message[key] = payload[key];
        }
        HOST.postMessage(message, '*');
      } catch (e) {
        clearTimeout(timer);
        delete pendingVariableWrites[id];
        if (meta.scope === 'chat') endChatVariableWrite();
        else if (typeof meta.rollback === 'function') {
          try { meta.rollback(); } catch (ignore) {}
        }
        reject(e);
      }
    });
  }
  // 手机把 dal_phone / dal_phone_config 写在 chat 变量里，随后立刻用
  // /api/chats/get 回读校验。如果宿主落盘失败（例如当前窗口没有可写回的
  // AI 楼层），本地乐观状态不能让校验误判为成功：写入必须等宿主确认。
  function requestChatVariableWrite(normalized, baseEnvelope){
    if (chatWritesInFlight === 0) {
      chatWriteBase = baseEnvelope ? clone(baseEnvelope) : clone(CHAT_VARIABLES);
      chatWriteFailed = false;
    }
    chatWritesInFlight += 1;
    return sendVariableWrite({
      scope: 'chat',
      stat_data: clone(normalized.stat_data),
      data: clone(normalized)
    }, { scope: 'chat' });
  }
  function requestMessageVariableWrite(index, normalized, backendId, rollback){
    return sendVariableWrite({
      scope: 'message',
      messageId: index,
      message_id: index,
      message_backend_id: backendId || '',
      stat_data: clone(normalized.stat_data),
      data: clone(normalized)
    }, { scope: 'message', rollback: rollback });
  }
  function settleVariableWrite(data){
    if (!data || data.id == null) return;
    var item = pendingVariableWrites[data.id];
    if (!item) return;
    delete pendingVariableWrites[data.id];
    clearTimeout(item.timer);
    if (item.scope === 'chat') {
      if (data.ok) {
        endChatVariableWrite();
        item.resolve();
        return;
      }
      chatWriteFailed = true;
      endChatVariableWrite();
      item.reject(new Error(String(data.error || 'flyai-variable-write-failed')));
      return;
    }
    if (data.ok) {
      item.resolve();
      return;
    }
    if (typeof item.rollback === 'function') {
      try { item.rollback(); } catch (e) {}
    }
    item.reject(new Error(String(data.error || 'flyai-variable-write-failed')));
  }

  function replaceChatMvuData(value){
    var normalized = prepareMvu(value);
    var before = chatMvuData();
    emit(MVU_EVENTS.VARIABLE_UPDATE_STARTED, clone(before));
    CHAT_VARIABLES = normalized;
    emitMvuUpdateEvents(before, normalized);
    return requestChatVariableWrite(normalized, before);
  }
  function replaceMessageMvuData(value, option){
    var index = resolveMessageIndex(option && option.message_id);
    if (index < 0) return Promise.reject(new Error('message-not-found'));
    var normalized = prepareMvu(value);
    var before = messageMvuDataAt(index);
    var target = MESSAGES[index];
    var cloneMaybe = function(value){
      return value === undefined ? undefined : clone(value);
    };
    var previous = {
      statData: cloneMaybe(target.statData),
      displayData: cloneMaybe(target.displayData),
      deltaData: cloneMaybe(target.deltaData),
      initializedLorebooks: cloneMaybe(target.initializedLorebooks),
      data: cloneMaybe(target.data),
      variables: cloneMaybe(target.variables),
      mirrorVars: CHAT[index] ? clone(CHAT[index].variables) : null
    };
    emit(MVU_EVENTS.VARIABLE_UPDATE_STARTED, clone(before));
    emit(MVU_EVENTS.BEFORE_MESSAGE_UPDATE, index, clone(target), clone(before), clone(normalized));
    target.statData = clone(normalized.stat_data);
    target.displayData = clone(normalized.display_data);
    target.deltaData = clone(normalized.delta_data);
    target.initializedLorebooks = clone(normalized.initialized_lorebooks);
    if (target.data !== undefined) target.data = clone(normalized);
    if (target.variables !== undefined) target.variables = [clone(normalized)];
    ensureChatMirror();
    if (CHAT[index]) CHAT[index].variables = [clone(normalized)];
    emitMvuUpdateEvents(before, normalized);
    var backendId = target.id ? String(target.id) : '';
    var rollback = function(){
      if (previous.statData === undefined) delete target.statData; else target.statData = previous.statData;
      if (previous.displayData === undefined) delete target.displayData; else target.displayData = previous.displayData;
      if (previous.deltaData === undefined) delete target.deltaData; else target.deltaData = previous.deltaData;
      if (previous.initializedLorebooks === undefined) delete target.initializedLorebooks;
      else target.initializedLorebooks = previous.initializedLorebooks;
      if (previous.data === undefined) delete target.data; else target.data = previous.data;
      if (previous.variables === undefined) delete target.variables; else target.variables = previous.variables;
      if (CHAT[index] && previous.mirrorVars !== null) CHAT[index].variables = previous.mirrorVars;
    };
    return requestMessageVariableWrite(index, normalized, backendId, rollback);
  }
  function replaceScopeMvuData(type, value){
    var normalized = prepareMvu(value);
    var before = type === 'global'
      ? { stat_data: clone(isPlainObject(GLOBAL_VARS) ? GLOBAL_VARS : {}) }
      : { stat_data: clone(SCOPE_VARS[type] || {}) };
    emit(MVU_EVENTS.VARIABLE_UPDATE_STARTED, clone(before));
    if (type === 'global') {
      GLOBAL_VARS = clone(normalized.stat_data);
      try {
        HOST.postMessage({ v: VERSION, type: MSG_GLOBAL_VARS, variables: clone(GLOBAL_VARS) }, '*');
      } catch (e) {}
    } else if (Object.prototype.hasOwnProperty.call(SCOPE_VARS, type)) {
      SCOPE_VARS[type] = clone(normalized.stat_data);
      try {
        HOST.postMessage({
          v: VERSION,
          type: MSG_SCOPE_VARS,
          scope: type,
          variables: clone(normalized.stat_data)
        }, '*');
      } catch (e) {}
    }
    emitMvuUpdateEvents(before, normalized);
    return Promise.resolve();
  }
  function mvuDataForOption(option){
    var type = option && option.type ? String(option.type) : 'chat';
    if (type === 'message') {
      var index = resolveMessageIndex(option && option.message_id);
      if (index < 0) return emptyMvuData();
      return messageMvuDataAt(index);
    }
    if (type === 'global') return toMvuData({ stat_data: clone(isPlainObject(GLOBAL_VARS) ? GLOBAL_VARS : {}) });
    if (type === 'character' || type === 'preset' || type === 'extension' || type === 'script') {
      return toMvuData({ stat_data: clone(SCOPE_VARS[type] || {}) });
    }
    return chatMvuData();
  }
  window.Mvu = {
    events: MVU_EVENTS,
    getMvuData: function(option){
      return clone(mvuDataForOption(option));
    },
    replaceMvuData: function(value, option){
      var type = option && option.type ? String(option.type) : 'chat';
      if (type === 'message') return replaceMessageMvuData(value, option);
      if (type === 'global' || type === 'character' || type === 'preset' ||
          type === 'extension' || type === 'script') {
        return replaceScopeMvuData(type, value);
      }
      return replaceChatMvuData(value);
    },
    getCurrentMvuData: function(){ return clone(chatMvuData()); },
    replaceCurrentMvuData: function(value){
      return window.Mvu.replaceMvuData(value, { type: 'chat' });
    },
    parseMessage: function(message, oldData){
      var before = toMvuData(oldData);
      var next = STCORE.parseMvuMessage(message, oldData, validateStatData);
      next = prepareMvu(next);
      emit(MVU_EVENTS.COMMAND_PARSED, next, clone(before), clone(STCORE._lastParsedCommands || []));
      return clone(next);
    },
    invokeExtraModelWithStrategy: function(options){
      try {
        var opts = options && typeof options === 'object' ? options : {};
        var messages = Array.isArray(opts.messages) ? opts.messages : [];
        if (!messages.length && typeof opts.prompt === 'string' && opts.prompt) {
          messages = [{ role: 'user', content: opts.prompt }];
        }
        if (!messages.length) return Promise.resolve(null);
        extraAnalysisDepth += 1;
        return Promise.resolve(generateRaw({
          purpose: String(opts.purpose || 'extra'),
          messages: messages,
          max_tokens: Number(opts.max_tokens || opts.maxTokens || 0) || undefined
        })).then(function(value){
          extraAnalysisDepth = Math.max(0, extraAnalysisDepth - 1);
          return value == null ? null : String(value);
        }, function(){
          extraAnalysisDepth = Math.max(0, extraAnalysisDepth - 1);
          return null;
        });
      } catch (e) {
        extraAnalysisDepth = Math.max(0, extraAnalysisDepth - 1);
        return Promise.resolve(null);
      }
    },
    isDuringExtraAnalysis: function(){ return extraAnalysisDepth > 0; }
  };
  window.registerMvuSchema = function(schema){
    MVU_SCHEMA = schema;
    window.__FLYAI_MVU_SCHEMA__ = schema;
    try {
      var current = normalizeMvu(CHAT_VARIABLES);
      var validated = validateStatData(current.stat_data);
      if (JSON.stringify(validated) !== JSON.stringify(current.stat_data)) {
        current.stat_data = validated;
        CHAT_VARIABLES = current;
      }
    } catch (e) {}
    return true;
  };
  // 酒馆助手的 getVariables/updateVariablesWith 面向“扁平变量表”，
  // 不是 MVU 的 {stat_data} 信封。手机存档（dal_phone / dal_phone_config）
  // 直接按顶层键读写，这里必须保持同一形状；global/character 等独立作用域
  // 各自返回自己的变量表，message 按上游返回楼层变量信封。
  function scopeFlatVariables(type){
    if (type === 'global') return clone(isPlainObject(GLOBAL_VARS) ? GLOBAL_VARS : {});
    if (type === 'chat') return clone(chatStat());
    if (Object.prototype.hasOwnProperty.call(SCOPE_VARS, type)) {
      return clone(SCOPE_VARS[type] || {});
    }
    return null;
  }
  function currentVariables(option){
    var type = option && option.type ? String(option.type) : 'chat';
    if (type === 'message') {
      var index = resolveMessageIndex(option && option.message_id);
      if (index < 0) return emptyMvuData();
      return clone(messageMvuDataAt(index));
    }
    var scope = scopeFlatVariables(type);
    return scope === null ? {} : scope;
  }
  function writeVariables(next, option){
    var type = option && option.type ? String(option.type) : 'chat';
    var value = next && typeof next === 'object' ? next : {};
    var envelope = isPlainObject(value.stat_data) ? clone(value) : { stat_data: clone(value) };
    if (type === 'message') {
      return window.Mvu.replaceMvuData(envelope, {
        type: 'message',
        message_id: option && option.message_id
      });
    }
    if (type === 'global' || type === 'character' || type === 'preset' ||
        type === 'extension' || type === 'script') {
      var flat = isPlainObject(value.stat_data) && type !== 'character' ? value.stat_data : value;
      return window.Mvu.replaceMvuData({ stat_data: clone(flat) }, { type: type });
    }
    return window.Mvu.replaceMvuData(envelope, { type: 'chat' });
  }
  function mergeMessageStatVariables(out){
    for (var i = 0; i < MESSAGES.length; i += 1) {
      var data = messageMvuDataAt(i);
      if (data && isPlainObject(data.stat_data) && Object.keys(data.stat_data).length) {
        out = STCORE.merge(out, data.stat_data, true);
      }
    }
    return out;
  }
  window.getAllVariables = function(){
    // 文档顺序：全局 → 角色 → 聊天 → 各楼消息（后者覆盖前者）。
    var out = {};
    out = STCORE.merge(out, clone(isPlainObject(GLOBAL_VARS) ? GLOBAL_VARS : {}), true);
    out = STCORE.merge(out, clone(SCOPE_VARS.character || {}), true);
    out = STCORE.merge(out, clone(chatStat()), true);
    return mergeMessageStatVariables(out);
  };
  window.getVariables = function(option){ return currentVariables(option); };
  window.replaceVariables = function(value, option){
    writeVariables(value, option);
    return Promise.resolve(value && typeof value === 'object' ? clone(value) : {});
  };
  window.updateVariablesWith = function(updater, option){
    var current = currentVariables(option);
    if (typeof updater !== 'function') return Promise.resolve(current);
    var out;
    try { out = updater(clone(current)); } catch (e) { return Promise.reject(e); }
    // 上游 updater 可以是 async；返回 undefined（原地修改、没 return）时
    // 绝不能当成 {} 写入，否则会整份清空变量。
    if (out && typeof out.then === 'function') {
      return out.then(function(next){
        if (next === undefined) return current;
        writeVariables(next, option);
        return next;
      });
    }
    if (out === undefined) return Promise.resolve(current);
    writeVariables(out, option);
    return Promise.resolve(out);
  };
  window.insertOrAssignVariables = function(value, option){
    var type = option && option.type ? String(option.type) : 'chat';
    var current = currentVariables(option);
    var patch = normalizeMvu(value).stat_data;
    if (type === 'message') {
      var nextMsg = toMvuData(current);
      nextMsg.stat_data = STCORE.merge(current.stat_data, patch, true);
      writeVariables(nextMsg, option);
      return Promise.resolve(clone(nextMsg));
    }
    var next = STCORE.merge(current, patch, true);
    writeVariables(next, option);
    return Promise.resolve(clone(next));
  };
  window.insertVariables = function(value, option){
    var type = option && option.type ? String(option.type) : 'chat';
    var current = currentVariables(option);
    var patch = normalizeMvu(value).stat_data;
    if (type === 'message') {
      var nextMsg = toMvuData(current);
      nextMsg.stat_data = STCORE.mergeKeep(current.stat_data, patch);
      writeVariables(nextMsg, option);
      return Promise.resolve(clone(nextMsg));
    }
    var next = STCORE.mergeKeep(current, patch);
    writeVariables(next, option);
    return Promise.resolve(clone(next));
  };
  window.deleteVariable = function(key, option){
    var type = option && option.type ? String(option.type) : 'chat';
    var current = currentVariables(option);
    if (type === 'message') {
      var nextMsg = toMvuData(current);
      var msgDeleted = STCORE.deletePath(nextMsg.stat_data, key);
      if (msgDeleted) writeVariables(nextMsg, option);
      return Promise.resolve({ variables: clone(nextMsg), delete_occurred: msgDeleted });
    }
    var deleted = STCORE.deletePath(current, key);
    if (deleted) writeVariables(current, option);
    return Promise.resolve({ variables: clone(current), delete_occurred: deleted });
  };
  window.getChatVariable = function(key){ return chatStat()[String(key)]; };
  window.setChatVariable = function(key, value){
    window.insertOrAssignVariables({ [String(key)]: value }, { type: 'chat' });
    return Promise.resolve(true);
  };
  window.getGlobalVariables = function(){ return clone(GLOBAL_VARS); };
  window.setGlobalVariable = function(key, value){
    GLOBAL_VARS[String(key)] = value;
    try {
      HOST.postMessage({ v: VERSION, type: MSG_GLOBAL_VARS, variables: clone(GLOBAL_VARS) }, '*');
    } catch (e) {}
    return Promise.resolve(true);
  };
  window.replaceGlobalVariables = function(value){
    GLOBAL_VARS = value && typeof value === 'object' ? clone(value) : {};
    try {
      HOST.postMessage({ v: VERSION, type: MSG_GLOBAL_VARS, variables: clone(GLOBAL_VARS) }, '*');
    } catch (e) {}
    return Promise.resolve(true);
  };
  window.setVariables = window.replaceVariables;

  // ── 世界书本地副本 ─────────────────────────────────────────────
  var WORLDBOOKS = {};
  function primaryWorldName(){
    return WORLD.charWorldName || WORLD.name || CHARACTER.name || 'FlyAI';
  }
  function characterWorldSlots(){
    try {
      var manifest = window.DALOpeningWorldbook;
      var slots = manifest && Array.isArray(manifest.slots) ? manifest.slots : [];
      var out = {};
      for (var i = 0; i < slots.length; i += 1) {
        var slot = slots[i] || {};
        if (slot.uid == null) continue;
        if (slot.title) out[String(slot.title)] = slot;
        // manifest 用 path 声明槽位时按文件名匹配（酒馆世界书同名规则）
        if (typeof slot.path === 'string') {
          var base = slot.path.split('/').pop() || '';
          if (base.slice(-3) === '.md') base = base.slice(0, -3);
          if (base && !out[base]) out[base] = slot;
        }
      }
      return out;
    } catch (e) { return {}; }
  }
  // 剧情清单：卡在脚本里打包的「标题 → 世界书 uid」目录（OWNED_PLOT_UIDS +
  // 节点 entryComment）。导入时原始 uid 丢失、行号漂移，卡按 uid 核对启用
  // 状态会报「回读核对不一致」，这里按标题还原 uid。
  var STORY_CATALOG_CACHE = null;
  function storyCatalog(){
    try {
      var direct = window.DALPanelStoryCatalog;
      if (direct && typeof direct === 'object' &&
          Array.isArray(direct.OWNED_PLOT_UIDS)) {
        return direct;
      }
    } catch (e) {}
    try {
      var seen = 0;
      for (var key in window) {
        if (!Object.prototype.hasOwnProperty.call(window, key)) continue;
        seen += 1;
        if (seen > 6000) break;
        var value;
        try { value = window[key]; } catch (e) { continue; }
        if (value && typeof value === 'object' && !Array.isArray(value) &&
            Array.isArray(value.OWNED_PLOT_UIDS)) {
          return value;
        }
      }
    } catch (e) {}
    return null;
  }
  function catalogUidMap(){
    if (STORY_CATALOG_CACHE) return STORY_CATALOG_CACHE;
    if (STORY_UID_MAP && typeof STORY_UID_MAP === 'object' &&
        STORY_UID_MAP.byTitle) {
      var ownedInjected = Array.isArray(STORY_UID_MAP.owned)
        ? STORY_UID_MAP.owned.slice() : [];
      STORY_CATALOG_CACHE = { byTitle: STORY_UID_MAP.byTitle, owned: ownedInjected };
      return STORY_CATALOG_CACHE;
    }
    var catalog = storyCatalog();
    if (!catalog) return null;
    var byTitle = {};
    function visit(node, depth){
      if (!node || typeof node !== 'object' || depth > 6) return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i += 1) visit(node[i], depth + 1);
        return;
      }
      var uid = Number(node.uid);
      var title = node.entryComment;
      if (isFinite(uid) && uid >= 0 && typeof title === 'string' && title &&
          byTitle[title] == null) {
        byTitle[title] = uid;
      }
      for (var key in node) {
        if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
        var value = node[key];
        if (value && typeof value === 'object') visit(value, depth + 1);
      }
    }
    visit(catalog, 0);
    var owned = [];
    var rawOwned = Array.isArray(catalog.OWNED_PLOT_UIDS)
      ? catalog.OWNED_PLOT_UIDS : [];
    for (var i = 0; i < rawOwned.length; i += 1) {
      var uid = Number(rawOwned[i]);
      if (isFinite(uid) && uid >= 0 && owned.indexOf(uid) < 0) owned.push(uid);
    }
    STORY_CATALOG_CACHE = { byTitle: byTitle, owned: owned };
    return STORY_CATALOG_CACHE;
  }
  function reservedWorldUids(named, catalog){
    var reserved = {};
    var key;
    for (key in named) {
      if (!Object.prototype.hasOwnProperty.call(named, key)) continue;
      if (named[key] && named[key].uid != null) {
        reserved[Number(named[key].uid)] = true;
      }
    }
    if (catalog) {
      for (key in catalog.byTitle) {
        if (!Object.prototype.hasOwnProperty.call(catalog.byTitle, key)) continue;
        reserved[Number(catalog.byTitle[key])] = true;
      }
      for (var i = 0; i < catalog.owned.length; i += 1) {
        reserved[catalog.owned[i]] = true;
      }
    }
    return reserved;
  }
  function worldbookFromCharacter(){
    return buildWorldbookFromRows(CHARACTER_FIELDS && Array.isArray(CHARACTER_FIELDS.table)
      ? CHARACTER_FIELDS.table : []);
  }
  function buildWorldbookFromRows(table){
    var named = characterWorldSlots();
    var catalog = catalogUidMap();
    var titleUids = catalog ? catalog.byTitle : null;
    var reserved = reservedWorldUids(named, catalog);
    var entries = {};
    // 先预置 manifest 槽位，角色书缺条目时 readSlots 仍有完整 uid 列表
    for (var key in named) {
      if (!Object.prototype.hasOwnProperty.call(named, key)) continue;
      var pre = named[key];
      if (!pre || pre.uid == null) continue;
      var preUid = Number(pre.uid);
      if (!isFinite(preUid) || entries[preUid]) continue;
      entries[preUid] = {
        uid: preUid,
        comment: String(pre.title || key),
        key: [],
        content: '',
        constant: !!pre.constant,
        disable: false,
        position: 0,
        depth: 4,
        order: 100,
        probability: 100
      };
    }
    for (var i = 0; i < table.length; i += 1) {
      var item = table[i] || {};
      var title = String(item.title == null ? '' : item.title);
      var slot = named[title];
      var content = String(item.content == null ? '' : item.content);
      var keys = Array.isArray(item.keys) ? item.keys.slice() : [];
      if (slot && slot.uid != null && entries[Number(slot.uid)]) {
        var target = entries[Number(slot.uid)];
        target.content = content;
        target.key = keys;
        target.depth = Number(item.depth == null ? 4 : item.depth);
        target.order = Number(item.insert_order == null ? 100 : item.insert_order);
        continue;
      }
      // uid 优先级：剧情目录原始 uid（按标题）> 已保存 uid > 顺序号兜底。
      var uid = null;
      if (titleUids && title && titleUids[title] != null) {
        uid = Number(titleUids[title]);
        if (!isFinite(uid)) uid = null;
      }
      if (uid == null && item.uid != null && item.uid !== '' &&
          isFinite(Number(item.uid))) {
        uid = Number(item.uid);
      }
      if (uid == null) {
        uid = i + 1;
        while (entries[uid] || reserved[uid]) uid += 1;
      } else if (entries[uid]) {
        var filled = entries[uid];
        if (!filled.content && content) {
          filled.content = content;
          filled.key = keys;
          filled.depth = Number(item.depth == null ? 4 : item.depth);
          filled.order = Number(item.insert_order == null ? 100 : item.insert_order);
        }
        continue;
      }
      entries[uid] = {
        uid: uid,
        comment: title || String(uid),
        key: keys,
        content: content,
        constant: !!item.pinned,
        disable: item.enabled === false,
        position: 0,
        depth: Number(item.depth == null ? 4 : item.depth),
        order: Number(item.insert_order == null ? 100 : item.insert_order),
        probability: 100
      };
    }
    if (catalog) {
      // 清单里没映射到标题的条目（扩展设定等）补禁用占位：卡启用后能回读
      for (var oi = 0; oi < catalog.owned.length; oi += 1) {
        var ownedUid = catalog.owned[oi];
        if (entries[ownedUid]) continue;
        entries[ownedUid] = {
          uid: ownedUid,
          comment: 'UID ' + ownedUid,
          key: [],
          content: '',
          constant: false,
          disable: true,
          position: 0,
          depth: 4,
          order: 100,
          probability: 100
        };
      }
    }
    return { entries: entries };
  }
  function worldbookOf(name){
    var key = String(name || primaryWorldName());
    var book = WORLDBOOKS[key];
    var hasEntries = book && book.entries && Object.keys(book.entries).length > 0;
    if (hasEntries) return book;
    if (key === primaryWorldName()) {
      // 会话世界书副本优先于角色卡原始 table
      if (Array.isArray(WORLD_ENTRIES) && WORLD_ENTRIES.length) {
        book = buildWorldbookFromRows(WORLD_ENTRIES);
      } else if (CHARACTER_FIELDS && Array.isArray(CHARACTER_FIELDS.table)) {
        book = worldbookFromCharacter();
      } else {
        book = book || { entries: {} };
      }
      WORLDBOOKS[key] = book;
    }
    return book || { entries: {} };
  }
  function worldbookEntries(data){
    return STCORE.worldbookHostEntries(data);
  }
  function saveWorldbook(name, data){
    if (!CAN_WRITE) return Promise.reject(new Error('flyai-card-read-only'));
    var key = String(name || primaryWorldName());
    var book;
    if (Array.isArray(data)) {
      book = STCORE.worldbookFromList(data, key);
    } else if (data && typeof data === 'object') {
      book = clone(data);
      if (!book.entries || typeof book.entries !== 'object') book.entries = {};
    } else {
      book = { entries: {} };
    }
    WORLDBOOKS[key] = book;
    var entries = worldbookEntries(book);
    if (entries.length) postWorld(entries);
    return Promise.resolve(clone(book));
  }
  window.getWorldbookNames = function(){
    var names = [];
    if (WORLD.charWorldName) names.push(WORLD.charWorldName);
    if (WORLD.name && names.indexOf(WORLD.name) < 0) names.push(WORLD.name);
    return names;
  };
  window.getCharWorldbookNames = function(){
    return { primary: WORLD.charWorldName || null, additional: [] };
  };
  window.getGlobalWorldbookNames = function(){ return []; };
  // 上游语义：未给聊天绑定世界书时返回 null。这里不能用“角色书/角色名”
  // 兜底，否则卡里的存在性判断会永远为真。
  window.getChatWorldbookName = function(){ return WORLD.name || null; };
  window.getWorldbook = function(name){ return clone(STCORE.worldbookEntryList(worldbookOf(name))); };
  window.updateWorldbookWith = function(name, updater){
    var current = STCORE.worldbookEntryList(worldbookOf(name));
    var next = typeof updater === 'function' ? updater(clone(current)) : current;
    if (!Array.isArray(next)) return Promise.resolve(clone(current));
    return saveWorldbook(name, next).then(function(){ return clone(STCORE.worldbookEntryList(WORLDBOOKS[String(name || primaryWorldName())])); });
  };
  window.updateWorldbook = window.updateWorldbookWith;
  window.replaceWorldbook = function(first, second){
    var name = typeof first === 'string' ? first : (WORLD.name || primaryWorldName());
    var data = typeof first === 'string' ? second : first;
    return saveWorldbook(name, Array.isArray(data) ? data : (data && data.entries ? data : []));
  };

  // 本地 worldinfo HTTP：与开场卡一致，手机/面板调用 /api/worldinfo/* 时
  // 不再直接联网（CSP 也不允许），返回本地副本。
  function jsonResponse(data){
    var text = JSON.stringify(data == null ? {} : data);
    try {
      return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json' } });
    } catch (e) {
      return { ok: true, status: 200, json: function(){ return Promise.resolve(data); }, text: function(){ return Promise.resolve(text); } };
    }
  }
  function worldinfoFetch(url, init){
    var path = String(url || '');
    if (path.indexOf('/api/worldinfo/') < 0) return null;
    var body = init && init.body;
    var data = {};
    try {
      if (typeof body === 'string') data = JSON.parse(body);
      else if (body && typeof body === 'object' && !(body instanceof ArrayBuffer)) data = body;
    } catch (e) {}
    if (path.indexOf('/api/worldinfo/get') >= 0) {
      return Promise.resolve(jsonResponse(worldbookOf(data.name)));
    }
    if (path.indexOf('/api/worldinfo/edit') >= 0 || path.indexOf('/api/worldinfo/create') >= 0) {
      var name = data.name || data.world || '';
      var payload = data.data || data.world_info || data;
      return saveWorldbook(name, payload).then(function(){ return jsonResponse({ ok: true }); });
    }
    if (path.indexOf('/api/worldinfo/delete') >= 0) {
      delete WORLDBOOKS[String(data.name || '')];
      return Promise.resolve(jsonResponse({ ok: true }));
    }
    return Promise.resolve(jsonResponse({}));
  }
  var nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
  // 酒馆聊天文件接口：约会大作战手机用它核对 chat_metadata 是否真的落盘。
  // 本地没有 jsonl 文件，按 ST 形状把当前聊天镜像 + CHAT_METADATA 拼回去。
  function chatFileData(){
    var mirror = ensureChatMirror();
    var metadata = clone(CHAT_METADATA);
    // 酒馆的 chat_metadata.variables 是扩展（小手机）存放 dal_phone 等存档的位置；
    // 宿主把聊天变量映射在 MVU stat_data 上，这里合并成同一份读侧快照。
    var flatVars = currentVariables({ type: 'chat' });
    var storedVars = metadata.variables && typeof metadata.variables === 'object'
      ? clone(metadata.variables) : {};
    // 当前变量（MVU stat_data）比 chat_metadata 里的旧副本新：手机发送后
    // 卡会用 /api/chats/get 回读 chat_metadata.variables 校验落盘，旧副本
    // 覆盖新值会让校验误判为未保存。以 flatVars 为准。
    metadata.variables = Object.assign(
      {},
      storedVars,
      flatVars && typeof flatVars === 'object' ? clone(flatVars) : {}
    );
    var out = [{
      user_name: USER_NAME,
      character_name: CHARACTER.name,
      create_date: '',
      chat_metadata: metadata
    }];
    for (var i = 0; i < mirror.length; i += 1) {
      var item = mirror[i] || {};
      var text = String(item.mes == null ? '' : item.mes);
      out.push({
        name: item.name || (item.is_user ? USER_NAME : CHARACTER.name),
        is_user: !!item.is_user,
        is_system: !!item.is_system,
        send_date: '',
        mes: text,
        extra: item.extra && typeof item.extra === 'object' ? clone(item.extra) : {},
        swipe_id: typeof item.swipe_id === 'number' ? item.swipe_id : 0,
        swipes: [text],
        swipe_info: Array.isArray(item.swipe_info) && item.swipe_info.length
          ? clone(item.swipe_info)
          : [{}],
        variables: Array.isArray(item.variables) && item.variables.length
          ? clone(item.variables)
          : [{}]
      });
    }
    return out;
  }
  // ST chat-completions 的响应形状。卡运行时（约会大作战手机）直接读
  // choices[0].message.content；stream:true 时合成为一段完整 SSE，P1 再接真实流。
  function chatCompletionResponse(text, data){
    var model = String((data && data.model) || '');
    var payload = {
      id: 'flyai-' + Date.now(),
      object: 'chat.completion',
      model: model,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: text },
        text: text,
        finish_reason: 'stop'
      }]
    };
    if (!data || data.stream !== true) return jsonResponse(payload);
    var chunk = function(delta, finish){
      return 'data: ' + JSON.stringify({
        id: payload.id,
        object: 'chat.completion.chunk',
        model: model,
        choices: [{ index: 0, delta: delta, finish_reason: finish || null }]
      }) + '\\n\\n';
    };
    var body = chunk({ role: 'assistant', content: text }, null) +
      chunk({}, 'stop') + 'data: [DONE]\\n\\n';
    if (typeof Response === 'function') {
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });
    }
    return jsonResponse(payload);
  }
  function chatApiFetch(url, init){
    var path = String(url || '');
    var data = {};
    try {
      var body = init && init.body;
      if (typeof body === 'string') data = JSON.parse(body);
      else if (body && typeof body === 'object') data = body;
    } catch (e) { data = {}; }
    if (path.indexOf('/api/backends/chat-completions/generate') >= 0) {
      var chatMessages = Array.isArray(data.messages) ? data.messages : [];
      var maxTokens = Number(data.max_tokens || data.max_completion_tokens || 0) || 0;
      return requestGenerate({
        purpose: 'phone',
        messages: chatMessages,
        maxTokens: maxTokens
      }).then(function(text){
        return chatCompletionResponse(text, data);
      });
    }
    if (path.indexOf('/api/backends/chat-completions/status') >= 0) {
      return Promise.resolve(jsonResponse([{
        id: 'flyai',
        name: 'FlyAI',
        object: 'model',
        owned_by: 'flyai'
      }]));
    }
    if (path.indexOf('/api/backends/chat-completions/process') >= 0 ||
        path.indexOf('/api/backends/chat-completions/bias') >= 0) {
      return Promise.resolve(jsonResponse({ ok: true }));
    }
    // 设置 / 扩展 / 预设 / tokenizer 的只读宿主面（P1）。
    if (path.indexOf('/api/settings/get') >= 0) {
      var nativeState = window.__FLYAI_ST_NATIVE__ || {};
      return Promise.resolve(jsonResponse({
        settings: clone(nativeState.oaiSettings || {}),
        power_user: clone(nativeState.powerUser || {}),
        world_names: (nativeState.worldInfo && nativeState.worldInfo.names) || [],
        preset_names: { openai: [] },
        koboldai_settings: [],
        koboldai_setting_names: []
      }));
    }
    if (path.indexOf('/api/settings/save') >= 0) {
      return Promise.resolve(jsonResponse({ ok: true }));
    }
    if (path.indexOf('/api/extensions/discover') >= 0) {
      return Promise.resolve(jsonResponse([
        { name: 'JS-Slash-Runner', type: 'local', enabled: true, version: '1.12.6' },
        { name: 'ST-Prompt-Template', type: 'local', enabled: true, version: '1.0.0' }
      ]));
    }
    if (path.indexOf('/api/extensions/version') >= 0) {
      return Promise.resolve(jsonResponse({}));
    }
    if (path.indexOf('/api/extensions/') >= 0) {
      return Promise.resolve(jsonResponse([]));
    }
    if (path.indexOf('/api/presets/') >= 0) {
      return Promise.resolve(jsonResponse(path.indexOf('/default') >= 0 ? [] : { ok: true }));
    }
    if (path.indexOf('/api/tokenizers/') >= 0) {
      var tokenText = '';
      if (Array.isArray(data.messages)) {
        tokenText = data.messages.map(function(item){
          return String((item && item.content) || '');
        }).join('\\n');
      } else if (typeof data.text === 'string') {
        tokenText = data.text;
      }
      if (path.indexOf('/encode') >= 0) {
        return Promise.resolve(jsonResponse(
          Array.from(tokenText).map(function(ch){ return ch.charCodeAt(0); })
        ));
      }
      if (path.indexOf('/decode') >= 0) {
        var tokenIds = Array.isArray(data.tokens) ? data.tokens : [];
        return Promise.resolve(jsonResponse(tokenIds.map(function(id){
          return String.fromCharCode(Number(id) || 0);
        }).join('')));
      }
      return Promise.resolve(jsonResponse({ count: Math.ceil(tokenText.length / 2) }));
    }
    if (path.indexOf('/api/chats/get') >= 0) {
      return Promise.resolve(jsonResponse(chatFileData()));
    }
    if (path.indexOf('/api/chats/save') >= 0) {
      var chat = data.chat;
      if (Array.isArray(chat) && chat[0] && chat[0].chat_metadata &&
          typeof chat[0].chat_metadata === 'object') {
        CHAT_METADATA = ensureChatIntegrity(clone(chat[0].chat_metadata));
        saveMetadata().catch(function(){});
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    }
    if (path.indexOf('/api/chats/rename') >= 0 ||
        path.indexOf('/api/chats/delete') >= 0) {
      // 酒馆聊天文件名只存在于 iframe 镜像里；返回成功避免卡内分支流程中断。
      return Promise.resolve(jsonResponse({ ok: true }));
    }
    if (path.indexOf('/api/users/me') >= 0) {
      return Promise.resolve(jsonResponse({
        handle: USER_NAME || 'flyai-user',
        name: USER_NAME || 'User',
        admin: false
      }));
    }
    if (path.indexOf('/api/files/sanitize-filename') >= 0) {
      var name = String(data.fileName || data.file_name || '');
      name = name.replace(/[\\\\/:*?"<>|]/g, '_').replace(/^\\s+|\\s+$/g, '');
      return Promise.resolve(jsonResponse({ fileName: name }));
    }
    return null;
  }
  window.fetch = function(input, init){
    var url = typeof input === 'string' ? input : (input && input.url ? String(input.url) : String(input));
    var local = worldinfoFetch(url, init);
    if (local) return local;
    var chatApi = chatApiFetch(url, init);
    if (chatApi) return chatApi;
    // 其余外网请求仍保持禁止（CSP connect-src 'none'）。
    if (nativeFetch) {
      try { return nativeFetch(input, init); } catch (e) { return Promise.reject(e); }
    }
    return Promise.reject(new TypeError('Failed to fetch'));
  };

  window.errorCatched = function(fn){
    return function(){
      try {
        var result = fn.apply(this, arguments);
        if (result && typeof result.then === 'function') {
          return result.then(function(value){ return value; }, function(err){
            try { console.error(err); } catch (ignore) {}
          });
        }
        return result;
      } catch (err) {
        try { console.error(err); } catch (ignore) {}
      }
    };
  };
  window.waitGlobalInitialized = function(name){
    var key = String(name);
    return new Promise(function(resolve){
      if (typeof window[key] !== 'undefined') { resolve(window[key]); return; }
      var started = Date.now();
      var timer = setInterval(function(){
        if (typeof window[key] !== 'undefined') {
          clearInterval(timer); resolve(window[key]); return;
        }
        if (Date.now() - started >= 10000) { clearInterval(timer); resolve(undefined); }
      }, 50);
    });
  };
  function postWorld(entries){
    var list = Array.isArray(entries) ? clone(entries) : [];
    try { HOST.postMessage({ v: VERSION, type: MSG_WRITE_WORLD, entries: list }, '*'); } catch (e) {}
    WORLD_ENTRIES = list;
    return Promise.resolve(clone(list));
  }
  window.getCharName = function(){ return CHARACTER.name; };
  window.getCurrentCharName = window.getCharName;
  window.getCharAvatar = function(){ return CHARACTER.avatar; };
  window.getCurrentPersonaName = function(){ return USER_NAME; };
  window.getCurrentPersonaId = function(){ return ''; };
  // 上游返回指定楼层「已渲染 DOM」的 jQuery 实例，卡内脚本会直接
  // .html() 读取或替换（典型：开场白表单把 [[开场白]] 占位符换成 UI）。
  // 作者运行时的 #chat 里已有同构的 .mes[mesid] > .mes_text 镜像，
  // 直接返回它，卡内注入的 UI 才会真正挂到可见 DOM 上；找不到时退化为
  // 携带镜像原文的游离节点，保证 .html() / indexOf 等用法不抛异常。
  window.retrieveDisplayedMessage = function(id){
    var index = Number(id);
    var el = null;
    if (isFinite(index) && index >= 0) {
      try {
        el = document.querySelector(
          '.mes[mesid="' + Math.floor(index) + '"] .mes_text'
        );
      } catch (e) {}
    }
    if (!el) {
      el = document.createElement('div');
      el.className = 'mes_text';
      var list = STCORE.getChatMessages(
        MESSAGES, [id], {}, { charName: CHARACTER.name, userName: USER_NAME }
      );
      el.textContent = list.length ? String(list[0].message || '') : '';
    }
    return typeof window.$ === 'function' ? window.$(el) : el;
  };

  var GLOBAL_VARS = JSON.parse(${escapeForScript(JSON.stringify(
    globalVariables && typeof globalVariables === 'object' ? globalVariables : {}
  ))});
  function variableStore(scope){
    var isGlobal = scope === 'global';
    function read(){ return isGlobal ? GLOBAL_VARS : chatStat(); }
    function write(next){
      if (isGlobal) { GLOBAL_VARS = next && typeof next === 'object' ? next : {}; return; }
      window.replaceVariables(next, { type: 'chat' });
    }
    return {
      get: function(key){ var v = read()[String(key)]; return v === undefined ? '' : v; },
      set: function(key, value){ var next = Object.assign({}, read()); next[String(key)] = value; write(next); return value; },
      has: function(key){ return Object.prototype.hasOwnProperty.call(read(), String(key)); },
      delete: function(key){ var next = Object.assign({}, read()); delete next[String(key)]; write(next); return ''; },
      inc: function(key, delta){ var n = Number(read()[String(key)] || 0) + (delta == null ? 1 : Number(delta)); var next = Object.assign({}, read()); next[String(key)] = n; write(next); return n; },
      dec: function(key, delta){ var n = Number(read()[String(key)] || 0) - (delta == null ? 1 : Number(delta)); var next = Object.assign({}, read()); next[String(key)] = n; write(next); return n; },
      add: function(key, delta){ return this.inc(key, delta); }
    };
  }
  var CHAT_METADATA = ensureChatIntegrity(${chatMetadataData});
  // accountStorage：跨刷新保留账号 handle 等少量用户级键；存进会话 chatMetadata，
  // 通过 saveMetadata 落库（容量小，不做大数据缓存）。
  function accountStorage(){
    function bag(){
      if (!CHAT_METADATA.account_storage || typeof CHAT_METADATA.account_storage !== 'object') {
        CHAT_METADATA.account_storage = {};
      }
      return CHAT_METADATA.account_storage;
    }
    return {
      getItem: function(key){
        var value = bag()[String(key)];
        return value == null ? null : String(value);
      },
      setItem: function(key, value){
        bag()[String(key)] = String(value);
        saveMetadata().catch(function(){});
        return String(value);
      },
      removeItem: function(key){
        delete bag()[String(key)];
        saveMetadata().catch(function(){});
      },
      clear: function(){
        CHAT_METADATA.account_storage = {};
        saveMetadata().catch(function(){});
      }
    };
  }

  // 手札 shell 以 srcdoc 嵌在作者 iframe 内。沙箱没有 allow-same-origin，
  // 它直接读 window.parent.HLMHandbookAdapter 会被浏览器拦截；在 srcdoc
  // 写入时注入一个 postMessage RPC 代理，保持卡内调用方式不变。
  function handbookBridgeSource(){
    return [
      '(function(){',
      'var pending={},seq=0;',
      'window.addEventListener("message",function(e){',
      'var d=e&&e.data;if(!d||d.type!=="flyai-handbook-rpc-result"||!d.id)return;',
      'var p=pending[d.id];if(!p)return;delete pending[d.id];',
      'if(d.ok)p.resolve(d.value);else p.reject(new Error(d.error||"rpc-failed"));',
      '});',
      'function call(method,args){return new Promise(function(resolve,reject){',
      'var id="rpc-"+(++seq);pending[id]={resolve:resolve,reject:reject};',
      'try{parent.postMessage({type:"flyai-handbook-rpc",id:id,method:method,args:args||[]},"*");}',
      'catch(err){delete pending[id];reject(err);}',
      '});}',
      'window.HLMHandbookAdapter={',
      'readContext:function(){return call("readContext",[]);},',
      'readBook:function(chatId){return call("readBook",[chatId]);},',
      'commitBook:function(book,expected){return call("commitBook",[book,expected]);},',
      'setPlotConstraint:function(content,expected){return call("setPlotConstraint",[content,expected]);},',
      'clearPlotConstraint:function(){return call("clearPlotConstraint",[]);}',
      '};',
      'window.__FLYAI_MAP_RUNTIME__=undefined;',
      '})();'
    ].join('');
  }
  function patchHandbookSrcdoc(html){
    var text = String(html == null ? '' : html);
    if (text.indexOf('HLMHandbookAdapter') < 0 &&
        text.indexOf('HLMMapRuntime') < 0) {
      return text;
    }
    text = text
      .replace(/window\\.parent\\.HLMHandbookAdapter/g, 'window.HLMHandbookAdapter')
      .replace(/window\\.parent\\.HLMMapRuntime/g, 'window.__FLYAI_MAP_RUNTIME__')
      .replace(/window\\.top\\.HLMMapRuntime/g, 'window.__FLYAI_MAP_RUNTIME__')
      .replace(/stateViewHost\\s*=\\s*window\\.parent\\s*\\|\\|\\s*window/g, 'stateViewHost=window');
    var script = '<script>' + handbookBridgeSource() + '</scr' + 'ipt>';
    var head = text.match(/<head[^>]*>/i);
    if (head && typeof head.index === 'number') {
      var at = head.index + head[0].length;
      return text.slice(0, at) + script + text.slice(at);
    }
    var body = text.match(/<body[^>]*>/i);
    if (body && typeof body.index === 'number') {
      var bat = body.index + body[0].length;
      return text.slice(0, bat) + script + text.slice(bat);
    }
    return script + text;
  }
  try {
    var iframeProto = window.HTMLIFrameElement && window.HTMLIFrameElement.prototype;
    var srcdocDesc = iframeProto && Object.getOwnPropertyDescriptor(iframeProto, 'srcdoc');
    if (srcdocDesc && srcdocDesc.set) {
      var patchedSet = function(value){
        return srcdocDesc.set.call(this, patchHandbookSrcdoc(value));
      };
      Object.defineProperty(iframeProto, 'srcdoc', {
        configurable: true,
        enumerable: srcdocDesc.enumerable,
        get: srcdocDesc.get,
        set: patchedSet
      });
    }
  } catch (e) {}
  window.SillyTavern = window.SillyTavern || {};
  window.getCharData = function(){
    var sourceExtensions = (CHARACTER_FIELDS.extensions && typeof CHARACTER_FIELDS.extensions === 'object')
      ? CHARACTER_FIELDS.extensions
      : CHARACTER.extensions;
    var extensions = (sourceExtensions && typeof sourceExtensions === 'object')
      ? clone(sourceExtensions)
      : {};
    return {
      name: CHARACTER.name,
      avatar: CHARACTER.avatar,
      description: CHARACTER.description,
      extensions: extensions,
      data: {
        name: CHARACTER.name,
        avatar: CHARACTER.avatar,
        description: CHARACTER.description,
        extensions: extensions
      }
    };
  };
  window.SillyTavern.getContext = function(){
    var sourceExtensions = (CHARACTER_FIELDS.extensions && typeof CHARACTER_FIELDS.extensions === 'object')
      ? CHARACTER_FIELDS.extensions
      : CHARACTER.extensions;
    var charExtensions = (sourceExtensions && typeof sourceExtensions === 'object')
      ? clone(sourceExtensions)
      : {};
    if (!charExtensions.tavern_helper) charExtensions.tavern_helper = { scripts: [] };
    return {
      characters: [{
        name: CHARACTER.name,
        avatar: CHARACTER.avatar,
        description: CHARACTER.description,
        data: {
          name: CHARACTER.name,
          avatar: CHARACTER.avatar,
          description: CHARACTER.description,
          extensions: charExtensions
        }
      }],
      characterId: 0,
      chatId: CHAT_ID,
      groupId: null,
      chat: ensureChatMirror(),
      chatMetadata: CHAT_METADATA,
      updateChatMetadata: updateChatMetadata,
      name1: USER_NAME,
      name2: CHARACTER.name,
      eventSource: eventSource,
      eventTypes: window.tavern_events,
      Mvu: window.Mvu,
      TavernHelper: window.TavernHelper,
      extensionSettings: { variables: { global: GLOBAL_VARS } },
      saveSettingsDebounced: function(){},
      saveMetadata: saveMetadata,
      variables: { global: variableStore('global'), local: variableStore('local') },
      mainApi: 'openai',
      getPresetManager: function(){ return null; },
      tagMap: {},
      getRequestHeaders: function(){ return {}; },
      messageFormatting: function(message, chName, isSystem, isUser){
        var text = String(message == null ? '' : message);
        text = text.replace(/\\{\\{char\\}\\}/gi, String(chName || CHARACTER.name || ''))
          .replace(/\\{\\{user\\}\\}/gi, String(USER_NAME || ''));
        return text
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/\\n/g, '<br>');
      },
      updateMessageBlock: function(messageId, message, options){
        var idx = Number(messageId);
        if (!isFinite(idx) || idx < 0 || idx >= MESSAGES.length) return;
        var text = message && typeof message === 'object'
          ? (message.mes != null ? message.mes : message.message)
          : message;
        if (text != null) {
          MESSAGES[idx].text = String(text);
          if (CHAT[idx]) CHAT[idx].mes = String(text);
        }
        ensureChatMirror();
        emit(window.tavern_events.MESSAGE_UPDATED, idx);
        return window.setChatMessages([{ message_id: idx, message: String(text == null ? '' : text) }]);
      },
      addOneMessage: function(message, options){
        var raw = message || {};
        var role = raw.is_user ? 'user' : (raw.is_system ? 'system' : 'assistant');
        return createChatMessages([{
          role: role,
          name: raw.name,
          message: raw.mes != null ? raw.mes : raw.message,
          extra: raw.extra,
          data: raw.variables && raw.variables[0] ? raw.variables[0] : raw.data
        }]);
      },
      accountStorage: accountStorage(),
      extensionPrompts: {},
      setExtensionPrompt: function(key, value, position, depth, scan, role){
        injectPrompts([{
          id: String(key || ''),
          content: String(value || ''),
          position: position,
          depth: depth,
          scan: scan,
          role: role
        }]);
      },
      loadWorldInfo: function(name){ return Promise.resolve(clone(worldbookOf(name))); },
      saveWorldInfo: function(name, data){ return saveWorldbook(name, data); },
      saveChat: saveChat,
      generate: contextGenerate,
      generateRaw: generateRaw,
      stopGenerationById: stopGenerationById,
      stopGeneration: function(){ emit(window.tavern_events.GENERATION_STOPPED); },
      getCurrentMessageId: function(){ return lastIndex(); }
    };
  };
  function getChatHistoryDetail(files){
    var out = {};
    var name = (CHAT_ID || 'chat') + '.jsonl';
    var list = ensureChatMirror().map(function(item, index){
      return {
        message_id: index,
        name: item.name,
        is_user: !!item.is_user,
        is_system: !!item.is_system,
        mes: String(item.mes || ''),
        swipe_id: typeof item.swipe_id === 'number' ? item.swipe_id : 0,
        extra: clone(item.extra || {}),
        swipe_info: Array.isArray(item.swipe_info) ? clone(item.swipe_info) : [],
        variables: Array.isArray(item.variables) ? clone(item.variables) : [{}]
      };
    });
    if (Array.isArray(files) && files.length) {
      for (var i = 0; i < files.length; i += 1) {
        var file = files[i] || {};
        out[String(file.file_name || name)] = list;
      }
    } else {
      out[name] = list;
    }
    return Promise.resolve(out);
  }
  function createChatMessages(messages, options){
    var list = Array.isArray(messages) ? messages : [messages];
    var created = [];
    var payload = [];
    var insertAt = MESSAGES.length;
    if (options && typeof options.insert_before === 'number' && isFinite(options.insert_before)) {
      insertAt = Math.max(0, Math.min(MESSAGES.length, Math.floor(options.insert_before)));
    }
    var base = insertAt;
    for (var i = 0; i < list.length; i += 1) {
      var raw = list[i] || {};
      var role = String(raw.role || 'user');
      var item = {
        message_id: MESSAGES.length,
        name: String(raw.name || (role === 'user' ? USER_NAME : CHARACTER.name)),
        is_user: role === 'user',
        is_system: role === 'system',
        mes: String(raw.message != null ? raw.message : (raw.mes != null ? raw.mes : '')),
        swipe_id: 0,
        extra: raw.extra && typeof raw.extra === 'object' ? clone(raw.extra) : {},
        variables: raw.data && typeof raw.data === 'object'
          ? [clone(raw.data)]
          : (Array.isArray(raw.variables) ? clone(raw.variables) : undefined)
      };
      var mirror = {
        role: role === 'user' ? 'user' : 'assistant',
        text: item.mes,
        name: item.name,
        extra: item.extra,
        statData: item.variables && item.variables[0] ? item.variables[0].stat_data : undefined
      };
      MESSAGES.splice(insertAt + i, 0, mirror);
      created.push(item);
      payload.push({
        role: role,
        name: item.name,
        message: item.mes,
        extra: item.extra,
        data: item.variables && item.variables[0] ? item.variables[0] : undefined,
        is_hidden: raw.is_hidden === true
      });
    }
    for (var c = 0; c < created.length; c += 1) {
      created[c].message_id = insertAt + c;
    }
    ensureChatMirror();
    emit(window.tavern_events.MESSAGE_SENT, insertAt + created.length - 1);
    if (!CAN_WRITE) return Promise.resolve(created);
    // 与卡片侧一致：先把新楼层落到宿主会话，再让 generate() 基于这段上下文生成。
    return requestMessagePatch([], payload, { insert_before: insertAt }).then(function(result){
      var rows = result && Array.isArray(result.created) ? result.created : [];
      for (var j = 0; j < rows.length; j += 1) {
        var row = rows[j] || {};
        if (created[j] && row.id) created[j].id = String(row.id);
        if (MESSAGES[base + j] && row.id) MESSAGES[base + j].id = String(row.id);
        if (CHAT[base + j] && row.id) CHAT[base + j].id = String(row.id);
      }
      return created;
    });
  }
  // 面板侧 setChatMessages：先改本地镜像，再按后端消息 id 落库。
  window.setChatMessages = function(changes, options){
    var list = Array.isArray(changes) ? changes : (changes ? [changes] : []);
    var patches = [];
    for (var i = 0; i < list.length; i += 1) {
      var change = list[i] || {};
      var id = Number(change.message_id);
      if (isFinite(id) && id < 0) id = MESSAGES.length + id;
      if (!isFinite(id) || id < 0 || id >= MESSAGES.length) continue;
      var target = MESSAGES[id];
      var patch = { id: String(target.id || '') };
      if (change.message != null || change.mes != null) {
        target.text = String(change.message != null ? change.message : change.mes);
        patch.message = target.text;
      }
      if (change.name != null) {
        target.name = String(change.name);
        patch.name = target.name;
      }
      if (change.role != null) {
        target.role = change.role === 'user' ? 'user' : 'assistant';
        patch.role = target.role;
      }
      if (change.is_hidden != null) patch.is_hidden = !!change.is_hidden;
      if (change.data && typeof change.data === 'object') {
        var env = isPlainObject(change.data.stat_data) ? change.data : { stat_data: change.data };
        target.statData = clone(isPlainObject(env.stat_data) ? env.stat_data : {});
        if (isPlainObject(env.display_data)) target.displayData = clone(env.display_data);
        if (isPlainObject(env.delta_data)) target.deltaData = clone(env.delta_data);
        if (isPlainObject(env.initialized_lorebooks)) {
          target.initializedLorebooks = clone(env.initialized_lorebooks);
        }
        patch.data = clone(change.data);
      }
      if (change.extra && typeof change.extra === 'object') {
        target.extra = clone(change.extra);
        patch.extra = clone(change.extra);
      }
      if (Array.isArray(change.swipes)) {
        target.swipes = change.swipes.map(String);
        patch.swipes = clone(change.swipes);
      }
      if (typeof change.swipe_id === 'number') {
        target.swipeId = change.swipe_id;
        patch.swipe_id = change.swipe_id;
        if (Array.isArray(target.swipes) && target.swipes[change.swipe_id] != null &&
            change.message == null && change.mes == null) {
          target.text = String(target.swipes[change.swipe_id]);
          patch.message = target.text;
        }
      }
      if (patch.id && Object.keys(patch).length > 1) patches.push(patch);
    }
    ensureChatMirror();
    emit(window.tavern_events.MESSAGE_UPDATED, lastIndex());
    if (patches.length) {
      return requestMessagePatch(patches).then(function(){ return undefined; });
    }
    return Promise.resolve();
  };
  window.deleteChatMessages = function(ids, options){
    var raw = (Array.isArray(ids) ? ids : [ids]).map(function(value){ return Number(value); }).filter(function(id){
      return isFinite(id) && (id < 0 ? MESSAGES.length + id : id) >= 0 && (id < 0 ? MESSAGES.length + id : id) < MESSAGES.length;
    }).map(function(id){ return id < 0 ? MESSAGES.length + id : id; });
    var list = raw.slice().sort(function(a, b){ return b - a; });
    var backendIds = [];
    for (var i = 0; i < list.length; i += 1) {
      var row = MESSAGES[list[i]];
      if (row && row.id) backendIds.push(String(row.id));
    }
    for (var j = 0; j < list.length; j += 1) {
      MESSAGES.splice(list[j], 1);
      CHAT.splice(list[j], 1);
    }
    ensureChatMirror();
    emit(window.tavern_events.MESSAGE_DELETED, list[list.length - 1]);
    if (!CAN_WRITE || backendIds.length === 0) return Promise.resolve();
    return requestMessagePatch([], [], { action: 'delete', ids: backendIds });
  };
  window.rotateChatMessages = function(begin, middle, end, options){
    begin = Number(begin); middle = Number(middle); end = Number(end);
    if (!(begin >= 0 && middle >= begin && end >= middle && end <= MESSAGES.length)) {
      return Promise.reject(new Error('invalid rotate range'));
    }
    var next = MESSAGES.slice(0, begin)
      .concat(MESSAGES.slice(middle, end), MESSAGES.slice(begin, middle), MESSAGES.slice(end));
    for (var i = 0; i < next.length; i += 1) MESSAGES[i] = next[i];
    MESSAGES.length = next.length;
    CHAT.length = 0;
    ensureChatMirror();
    if (!CAN_WRITE) return Promise.resolve();
    return requestMessagePatch([], [], { action: 'rotate', begin: begin, middle: middle, end: end });
  };
  // filter 是函数无法跨 postMessage：保留在沙箱侧，生成触发前重新求值，
  // 把当前通过的条目同步给宿主（未通过的 id 一并要求移除）。
  var injectedPromptRegistry = {};
  var injectedPromptOrder = [];
  function serializePrompt(prompt){
    if (!prompt || typeof prompt !== 'object') return null;
    var out = {};
    for (var key in prompt) {
      if (!Object.prototype.hasOwnProperty.call(prompt, key)) continue;
      if (key === 'filter' || typeof prompt[key] === 'function') continue;
      out[key] = clone(prompt[key]);
    }
    return out;
  }
  function evaluatePromptFilter(prompt){
    if (!prompt || typeof prompt !== 'object') return false;
    if (typeof prompt.filter !== 'function') return true;
    try {
      var ok = prompt.filter({
        id: prompt.id,
        position: prompt.position,
        depth: prompt.depth,
        role: prompt.role,
        content: prompt.content,
        prompt: clone(serializePrompt(prompt) || {})
      });
      return !!ok;
    } catch (e) {
      try { console.error(e); } catch (ignore) {}
      return false;
    }
  }
  function syncInjectedPrompts(removedIds){
    var out = [];
    var remove = removedIds || [];
    for (var i = 0; i < injectedPromptOrder.length; i += 1) {
      var id = injectedPromptOrder[i];
      var prompt = injectedPromptRegistry[id];
      if (!prompt) continue;
      if (evaluatePromptFilter(prompt)) {
        var serialized = serializePrompt(prompt);
        if (serialized) out.push(serialized);
      } else if (remove.indexOf(id) < 0) {
        remove.push(id);
      }
    }
    try {
      HOST.postMessage({ v: VERSION, type: MSG_INJECT_PROMPTS, prompts: out, remove: remove }, '*');
    } catch (e) {}
  }
  function injectPrompts(prompts, options){
    var list = Array.isArray(prompts) ? prompts : [];
    var ids = [];
    for (var i = 0; i < list.length; i += 1) {
      var prompt = list[i];
      if (!prompt || typeof prompt !== 'object') continue;
      var id = String(prompt.id || ('inject-' + (injectedPromptOrder.length + 1)));
      if (!Object.prototype.hasOwnProperty.call(injectedPromptRegistry, id)) {
        injectedPromptOrder.push(id);
      }
      injectedPromptRegistry[id] = prompt;
      ids.push(id);
    }
    syncInjectedPrompts();
    var deleted = false;
    function uninject(){
      if (deleted) return;
      deleted = true;
      uninjectPrompts(ids);
    }
    if (options && options.once) {
      on(window.tavern_events.GENERATION_ENDED, uninject, true, false);
      on(window.tavern_events.GENERATION_STOPPED, uninject, true, false);
      on(window.iframe_events.GENERATION_ENDED, uninject, true, false);
    }
    return { uninject: uninject };
  }
  function uninjectPrompts(ids){
    var list = Array.isArray(ids) ? ids.map(String) : [];
    for (var i = 0; i < list.length; i += 1) {
      delete injectedPromptRegistry[list[i]];
      var pos = injectedPromptOrder.indexOf(list[i]);
      if (pos >= 0) injectedPromptOrder.splice(pos, 1);
    }
    try { HOST.postMessage({ v: VERSION, type: MSG_INJECT_PROMPTS, prompts: [], remove: list }, '*'); } catch (e) {}
  }
  try {
    var injectTriggers = [
      window.tavern_events.GENERATION_STARTED,
      window.iframe_events.GENERATION_STARTED,
      window.tavern_events.GENERATION_AFTER_COMMANDS
    ];
    for (var injectTriggerIndex = 0; injectTriggerIndex < injectTriggers.length; injectTriggerIndex += 1) {
      on(injectTriggers[injectTriggerIndex], function(){ syncInjectedPrompts(); }, false, false);
    }
  } catch (e) {}

  var helper = window.TavernHelper || window.tavernHelper || {};
  helper.getVariables = window.getVariables;
  helper.setVariables = window.setVariables;
  helper.replaceVariables = window.replaceVariables;
  helper.updateVariablesWith = window.updateVariablesWith;
  helper.insertOrAssignVariables = window.insertOrAssignVariables;
  helper.insertVariables = window.insertVariables;
  helper.deleteVariable = window.deleteVariable;
  helper.deleteVariables = window.deleteVariable;
  helper.getAllVariables = window.getAllVariables;
  helper.getChatVariable = window.getChatVariable;
  helper.setChatVariable = window.setChatVariable;
  helper.getGlobalVariables = window.getGlobalVariables;
  helper.setGlobalVariable = window.setGlobalVariable;
  helper.replaceGlobalVariables = window.replaceGlobalVariables;
  helper.getChatMessages = window.getChatMessages;
  helper.createChatMessages = createChatMessages;
  helper.setChatMessages = window.setChatMessages;
  helper.deleteChatMessages = window.deleteChatMessages;
  helper.rotateChatMessages = window.rotateChatMessages;
  helper.getChatHistoryDetail = getChatHistoryDetail;
  helper.getCurrentMessageId = window.getCurrentMessageId;
  helper.getLastMessageId = window.getLastMessageId;
  helper.getWorldbookNames = window.getWorldbookNames;
  helper.getCharWorldbookNames = window.getCharWorldbookNames;
  helper.getGlobalWorldbookNames = window.getGlobalWorldbookNames;
  helper.getWorldbook = window.getWorldbook;
  helper.updateWorldbookWith = window.updateWorldbookWith;
  helper.updateWorldbook = window.updateWorldbook;
  helper.replaceWorldbook = window.replaceWorldbook;
  helper.getCharName = window.getCharName;
  helper.getCurrentCharName = window.getCurrentCharName;
  helper.getCharAvatar = window.getCharAvatar;
  helper.getCurrentPersonaName = window.getCurrentPersonaName;
  helper.getCurrentPersonaId = window.getCurrentPersonaId;
  helper.retrieveDisplayedMessage = window.retrieveDisplayedMessage;
  helper.getCurrentCharacterId = function(){ return CHARACTER.avatar || CHARACTER.name; };
  helper.getChatWorldbookName = window.getChatWorldbookName;
  helper.getCharacter = function(){ return clone(CHARACTER); };
  helper.getCharData = function(){ return window.getCharData(); };
  helper.getScriptId = function(){ return ''; };
  helper.getPresetNames = function(){ return []; };
  helper.triggerSlash = function(){ return window.triggerSlash.apply(window, arguments); };
  helper.substituteParams = function(){ return window.substituteParams.apply(window, arguments); };
  helper.substitudeMacros = function(){ return window.substituteParams.apply(window, arguments); };
  helper.eventOn = window.eventOn;
  helper.eventOnce = window.eventOnce;
  helper.eventOff = window.eventOff;
  helper.eventEmit = window.eventEmit;
  helper.eventEmitAndWait = window.eventEmitAndWait;
  helper.eventMakeFirst = window.eventMakeFirst;
  helper.eventMakeLast = window.eventMakeLast;
  helper.getButtonEvent = window.getButtonEvent;
  helper.eventRemoveListener = window.eventRemoveListener;
  helper.eventClearEvent = window.eventClearEvent;
  helper.eventClearListener = window.eventClearListener;
  helper.eventClearAll = window.eventClearAll;
  helper.getCharacterIds = function(){ return CHARACTER.avatar || CHARACTER.name ? [CHARACTER.avatar || CHARACTER.name] : []; };
  helper.getCharacterNames = function(){ return CHARACTER.name ? [CHARACTER.name] : []; };
  helper.initializeGlobal = function(name, value){ window[String(name)] = value; };
  helper.injectPrompts = injectPrompts;
  helper.uninjectPrompts = uninjectPrompts;
  window.injectPrompts = injectPrompts;
  window.uninjectPrompts = uninjectPrompts;
  window.TavernHelper = helper;
  window.tavernHelper = helper;
  // EJS 世界书条目会调用 globalThis.DALPhoneMainline.read()；作者面板里的
  // 手机模块会赋值该对象，这里包一层，把主线摘要同步给宿主 EJS 运行时。
  var mainlineValue = null;
  try {
    Object.defineProperty(window, 'DALPhoneMainline', {
      configurable: true,
      get: function(){ return mainlineValue; },
      set: function(value){
        if (value && typeof value.read === 'function') {
          var original = value.read;
          value.read = function(){
            return Promise.resolve(original.apply(value, arguments)).then(function(text){
              try {
                HOST.postMessage({ v: VERSION, type: MSG_PHONE_MAINLINE, text: String(text == null ? '' : text).slice(0, 131072) }, '*');
              } catch (e) {}
              return text;
            });
          };
        }
        mainlineValue = value;
      }
    });
  } catch (e) {}
  // 面板打开期间周期性刷新主线摘要（read 已被上面的 setter 包成“顺带上报”）
  try {
    var syncMainline = function(){
      try {
        if (mainlineValue && typeof mainlineValue.read === 'function') {
          Promise.resolve(mainlineValue.read()).catch(function(){});
        }
      } catch (e) {}
    };
    setTimeout(syncMainline, 3000);
    setInterval(syncMainline, 15000);
  } catch (e) {}

  window.toastr = {
    info: function(){}, success: function(){}, warning: function(){}, error: function(){}, clear: function(){}
  };
  try { window.alert = function(message){ try { HOST.postMessage({ v: VERSION, type: 'flyai-card-toast', level: 'info', text: String(message || '') }, '*'); } catch (e) {} }; } catch (e) {}
  try { window.confirm = function(){ return !!CAN_WRITE; }; } catch (e) {}
  try { window.Popup = window.Popup || {}; window.Popup.show = { confirm: function(){ return Promise.resolve(CAN_WRITE ? 1 : 0); } }; window.POPUP_RESULT = { AFFIRMATIVE: 1, CANCELLED: 0 }; } catch (e) {}
  try { window.prompt = function(){ return null; }; } catch (e) {}
  window.isEditMode = false;
  // 脚本在 body 末尾执行，DOM 已就绪；$(fn) 直接同步执行，
  // 避免 jQuery 的异步 ready 把“注册变量结构”推迟到 MVU ready 事件之后。
  try {
    var jq = window.jQuery;
    if (typeof jq === 'function' && typeof Proxy !== 'undefined') {
      var jqProxy = new Proxy(jq, {
        apply: function(target, thisArg, args){
          if (args.length === 1 && typeof args[0] === 'function') {
            try { args[0](target); } catch (e) { setTimeout(function(){ throw e; }, 0); }
            return target;
          }
          return target.apply(thisArg, args);
        }
      });
      window.$ = jqProxy;
      window.jQuery = jqProxy;
    }
  } catch (e) {}

  function postAction(action, text){
    try { HOST.postMessage({ v: VERSION, type: MSG_ACTION, action: action, text: text ? String(text) : '' }, '*'); } catch (e) {}
  }
  function splitSlashChain(text){
    var parts = [], current = '';
    for (var i = 0; i < text.length; i += 1) {
      var ch = text.charAt(i);
      if (ch === '\\\\' && text.charAt(i + 1) === '|') { current += '|'; i += 1; }
      else if (ch === '|') { parts.push(current); current = ''; }
      else current += ch;
    }
    parts.push(current);
    return parts;
  }
  window.triggerSlash = function(command){
    var parts = splitSlashChain(String(command == null ? '' : command));
    for (var i = 0; i < parts.length; i += 1) {
      var segment = parts[i].replace(/^\\s+/, '');
      if (!segment) continue;
      var match = /^\\/([A-Za-z_]+)\\b([\\s\\S]*)$/.exec(segment);
      if (!match) continue;
      var name = match[1].toLowerCase();
      var rest = match[2].replace(/^\\s+/, '');
      if (name === 'send') postAction('send', rest);
      else if (name === 'continue' || name === 'cont') postAction('continue');
      else if (name === 'regenerate' || name === 'regen') postAction('regenerate');
      else if (name === 'trigger') continue;
      else if (name === 'setvar' || name === 'setchatvar' || name === 'delvar' || name === 'delchatvar') {
        var eq = rest.indexOf('=');
        var key = (eq >= 0 ? rest.slice(0, eq) : rest).replace(/^\\s+|\\s+$/g, '');
        if (!key) continue;
        var current = normalizeMvu(window.Mvu.getMvuData({ type: 'chat' }));
        if (name === 'delvar' || name === 'delchatvar') delete current.stat_data[key];
        else {
          var raw = eq >= 0 ? rest.slice(eq + 1).replace(/^\\s+/, '') : '';
          var value = raw;
          try { value = JSON.parse(raw); } catch (e) {}
          current.stat_data[key] = value;
        }
        window.Mvu.replaceMvuData(current, { type: 'chat' });
      }
    }
    return '';
  };
  window.substituteParams = function(value){
    if (typeof value !== 'string') return value;
    return value.replace(/\\{\\{([^{}]+)\\}\\}/g, function(all, expr){
      var body = String(expr).replace(/^\\s+|\\s+$/g, '');
      var lower = body.toLowerCase();
      if (lower === 'char' || lower === 'charname') return CHARACTER.name;
      if (lower === 'lastmessage') return String((MESSAGES[lastIndex()] || {}).text || '');
      return all;
    });
  };
  window.substitudeMacros = window.substituteParams;

  var pendingGenerates = {};
  var externalGenerates = {};
  var generateSeq = 0;
  var pendingMetadata = {};
  var metadataSeq = 0;

  function saveMetadata(){
    var id = 'm' + (++metadataSeq);
    var saving = new Promise(function(resolve, reject){
      var timer = setTimeout(function(){
        delete pendingMetadata[id];
        reject(new Error('flyai-save-metadata-timeout'));
      }, 20000);
      pendingMetadata[id] = { resolve: resolve, reject: reject, timer: timer };
      try {
        HOST.postMessage({
          v: VERSION,
          type: MSG_SAVE_METADATA,
          id: id,
          metadata: CHAT_METADATA
        }, '*');
      } catch (e) {
        clearTimeout(timer);
        delete pendingMetadata[id];
        reject(e);
      }
    });
    // 小手机保存手机状态时只调 saveMetadata；顺带把消息 extra（楼层身份）落库。
    return saving.then(function(value){
      return persistChatExtras().then(
        function(){ return value; },
        function(){ return value; }
      );
    });
  }
  function settleMetadata(data){
    if (!data || data.id == null) return;
    var item = pendingMetadata[data.id];
    if (!item) return;
    delete pendingMetadata[data.id];
    clearTimeout(item.timer);
    if (data.ok) item.resolve(true);
    else item.reject(new Error(String(data.error || 'save-metadata-failed')));
  }
  var pendingMessages = {};
  var messagesSeq = 0;
  function requestMessagePatch(changes, creates, extra){
    var id = 'p' + (++messagesSeq);
    return new Promise(function(resolve, reject){
      var timer = setTimeout(function(){
        delete pendingMessages[id];
        reject(new Error('flyai-message-patch-timeout'));
      }, 20000);
      pendingMessages[id] = { resolve: resolve, reject: reject, timer: timer };
      try {
        var payload = {
          v: VERSION,
          type: MSG_SAVE_MESSAGES,
          id: id,
          changes: changes || [],
          creates: creates || []
        };
        if (extra && typeof extra === 'object') {
          for (var key in extra) {
            if (Object.prototype.hasOwnProperty.call(extra, key)) payload[key] = extra[key];
          }
        }
        HOST.postMessage(payload, '*');
      } catch (e) {
        clearTimeout(timer);
        delete pendingMessages[id];
        reject(e);
      }
    });
  }
  function settleMessages(data){
    if (!data || data.id == null) return;
    var item = pendingMessages[data.id];
    if (!item) return;
    delete pendingMessages[data.id];
    clearTimeout(item.timer);
    if (data.ok) item.resolve(data.result);
    else item.reject(new Error(String(data.error || 'patch-messages-failed')));
  }
  // 扩展原地写入 message.extra（如 dal_phone_source）后，通过 saveChat /
  // saveMetadata 落库；只提交变化过的 extra，避免每次保存都整表回写。
  var persistedExtras = {};
  function collectExtraPatches(){
    var mirror = ensureChatMirror();
    var patches = [];
    var staged = {};
    for (var i = 0; i < mirror.length; i += 1) {
      var item = mirror[i];
      if (!item || !item.id) continue;
      var extra = item.extra;
      if (!extra || typeof extra !== 'object') continue;
      var json;
      try { json = JSON.stringify(extra); } catch (e) { continue; }
      if (!json || json === '{}') continue;
      staged[item.id] = json;
      if (MESSAGES[i]) MESSAGES[i].extra = clone(extra);
      if (persistedExtras[item.id] === json) continue;
      patches.push({ id: String(item.id), extra: clone(extra) });
    }
    return { patches: patches, staged: staged };
  }
  function persistChatExtras(){
    if (!CAN_WRITE) return Promise.resolve(false);
    var job = collectExtraPatches();
    if (!job.patches.length) return Promise.resolve(false);
    var list = job.patches.length > 200
      ? job.patches.slice(job.patches.length - 200)
      : job.patches;
    return requestMessagePatch(list).then(function(){
      for (var id in job.staged) {
        if (Object.prototype.hasOwnProperty.call(job.staged, id)) {
          persistedExtras[id] = job.staged[id];
        }
      }
      return true;
    });
  }
  function saveChat(){
    return persistChatExtras().then(function(){ return true; }, function(){ return true; });
  }
  var pendingMainGenerates = {};
  var mainGenerateSeq = 0;
  function requestGenerateMain(quietPrompt){
    var id = 'g' + (++mainGenerateSeq);
    return new Promise(function(resolve, reject){
      var timer = setTimeout(function(){
        delete pendingMainGenerates[id];
        reject(new Error('flyai-generate-timeout'));
      }, 180000);
      pendingMainGenerates[id] = { resolve: resolve, reject: reject, timer: timer };
      try {
        HOST.postMessage({
          v: VERSION,
          type: MSG_GENERATE_MAIN,
          id: id,
          quiet_prompt: String(quietPrompt == null ? '' : quietPrompt),
          automatic_trigger: true
        }, '*');
      } catch (e) {
        clearTimeout(timer);
        delete pendingMainGenerates[id];
        reject(e);
      }
    });
  }
  function settleMainGenerate(data){
    if (!data || data.id == null) return;
    var item = pendingMainGenerates[data.id];
    if (!item) return;
    delete pendingMainGenerates[data.id];
    clearTimeout(item.timer);
    if (data.ok) item.resolve(true);
    else item.reject(new Error(String(data.error || 'generate-failed')));
  }
  function contextGenerate(type, options){
    if (options && typeof options === 'object' &&
        typeof options.quiet_prompt === 'string' && options.quiet_prompt) {
      return requestGenerateMain(options.quiet_prompt);
    }
    return window.__flyaiGenerate ? window.__flyaiGenerate(type, options) : Promise.resolve(false);
  }
  function updateChatMetadata(patch, reset){
    if (!patch || typeof patch !== 'object') return;
    var next = clone(patch);
    if (reset === true) {
      CHAT_METADATA = next;
    } else {
      // 酒馆语义：默认按顶层键合并，未提及的命名空间保持不变。
      Object.keys(next).forEach(function(key){ CHAT_METADATA[key] = next[key]; });
    }
    ensureChatIntegrity(CHAT_METADATA);
    var context = window.SillyTavern && window.SillyTavern.getContext
      ? window.SillyTavern.getContext() : null;
    if (context) context.chatMetadata = CHAT_METADATA;
  }
  function requestGenerate(payload, externalId){
    var id = 'g' + (++generateSeq);
    var ext = externalId ? String(externalId) : '';
    if (ext) externalGenerates[ext] = id;
    return new Promise(function(resolve, reject){
      var timer = setTimeout(function(){
        delete pendingGenerates[id];
        if (ext && externalGenerates[ext] === id) delete externalGenerates[ext];
        reject(new Error('flyai-author-generate-timeout'));
      }, 180000);
      pendingGenerates[id] = {
        resolve: resolve, reject: reject, timer: timer, externalId: ext
      };
      try {
        HOST.postMessage({
          v: VERSION,
          type: MSG_GENERATE,
          id: id,
          purpose: String((payload && payload.purpose) || 'phone'),
          messages: Array.isArray(payload && payload.messages) ? payload.messages : [],
          systemPrompt: String((payload && payload.systemPrompt) || ''),
          maxTokens: Number((payload && payload.maxTokens) || 0) || undefined
        }, '*');
      } catch (e) {
        clearTimeout(timer);
        delete pendingGenerates[id];
        if (ext && externalGenerates[ext] === id) delete externalGenerates[ext];
        reject(e);
      }
    });
  }
  function settleGenerate(data){
    if (!data || data.id == null) return;
    var item = pendingGenerates[data.id];
    if (!item) return;
    delete pendingGenerates[data.id];
    if (item.externalId && externalGenerates[item.externalId] === data.id) {
      delete externalGenerates[item.externalId];
    }
    clearTimeout(item.timer);
    if (data.ok) item.resolve(String(data.text || ''));
    else item.reject(new Error(String(data.error || 'generate-failed')));
  }
  window.__flyaiGenerate = function(type, options){
    var opts = options && typeof options === 'object' ? options : {};
    var messages = Array.isArray(opts.messages) ? opts.messages : [];
    var prompt = opts.quiet_prompt || opts.prompt || opts.text || '';
    if (!messages.length && prompt) messages = [{ role: 'user', content: String(prompt) }];
    return requestGenerate({
      purpose: opts.purpose || 'phone',
      messages: messages,
      systemPrompt: opts.systemPrompt || opts.system_prompt || '',
      maxTokens: opts.max_tokens || opts.maxTokens || 0
    });
  };

  function normalizeGenerateContent(value){
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      return value.map(function(item){
        if (typeof item === 'string') return item;
        if (item && typeof item.text === 'string') return item.text;
        return '';
      }).join('');
    }
    if (value && typeof value === 'object') {
      // TavernHelper 的提示词项可能是 {role, content: [{type:'text',text}]}
      try { return JSON.stringify(value); } catch (e) { return String(value); }
    }
    return '';
  }
  function generateRaw(request, maybeOptions){
    if (request && typeof request === 'object' &&
        (Array.isArray(request.ordered_prompts) || Array.isArray(request.messages))) {
      var list = Array.isArray(request.ordered_prompts)
        ? request.ordered_prompts
        : request.messages;
      var messages = list.map(function(item){
        var role = item && item.role ? String(item.role) : 'user';
        var content = item && item.content != null ? item.content : (item && item.text);
        return { role: role, content: normalizeGenerateContent(content) };
      }).filter(function(item){ return item.content; });
      var injects = Array.isArray(request.injects) ? request.injects
        : (maybeOptions && Array.isArray(maybeOptions.injects) ? maybeOptions.injects : []);
      for (var inj = 0; inj < injects.length; inj += 1) {
        var rawInject = injects[inj];
        if (typeof rawInject === 'function') {
          try { rawInject = rawInject(messages); } catch (e) { rawInject = null; }
        }
        if (!rawInject || typeof rawInject !== 'object') continue;
        var injectRole = rawInject.role ? String(rawInject.role) : 'system';
        var injectContent = rawInject.content != null
          ? rawInject.content
          : (rawInject.text != null ? rawInject.text : rawInject.message);
        var normalizedInject = normalizeGenerateContent(injectContent);
        if (normalizedInject) {
          messages.push({ role: injectRole, content: normalizedInject });
        }
      }
      var maxTokens = 0;
      if (request.custom_api && request.custom_api.max_tokens) {
        maxTokens = Number(request.custom_api.max_tokens) || 0;
      } else if (request.max_tokens) {
        maxTokens = Number(request.max_tokens) || 0;
      }
      // 卡内 custom_api 的 endpoint/key 不透传：作者脚本不能借宿主的网络
      // 把请求发到卡自带地址；这里统一走会话模型，并在宿主弹确认。
      return requestGenerate({
        purpose: String(request.purpose || 'handbook'),
        messages: messages,
        systemPrompt: '',
        maxTokens: maxTokens
      }, request.generation_id);
    }
    return window.__flyaiGenerate(request, maybeOptions);
  }
  function stopGenerationById(generationId){
    var ext = generationId == null ? '' : String(generationId);
    var local = externalGenerates[ext];
    if (!local) return false;
    var item = pendingGenerates[local];
    if (!item) return false;
    delete pendingGenerates[local];
    delete externalGenerates[ext];
    clearTimeout(item.timer);
    // 宿主目前没有逐次取消通道；拒绝前端 Promise 后，迟到的结果会被丢弃。
    item.reject(new Error('cancelled'));
    return true;
  }
  window.generateRaw = generateRaw;
  if (typeof window.generate !== 'function') {
    window.generate = function(request, options){ return generateRaw(request, options); };
  }
  if (helper) {
    helper.generateRaw = generateRaw;
    if (typeof helper.generate !== 'function') helper.generate = window.generate;
  }
  window.stopGenerationById = stopGenerationById;

  var iframeGenerationId = null;
  var iframeGenerationSeq = 0;
  window.addEventListener('message', function(event){
    var data = event && event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === MSG_WRITE_RESULT) { settleVariableWrite(data); return; }
    if (data.type === MSG_GENERATE_RESULT) { settleGenerate(data); return; }
    if (data.type === MSG_SAVE_METADATA_RESULT) { settleMetadata(data); return; }
    if (data.type === MSG_SAVE_MESSAGES_RESULT) { settleMessages(data); return; }
    if (data.type === MSG_GENERATE_MAIN_RESULT) { settleMainGenerate(data); return; }
    if (data.type === 'flyai-handbook-rpc' && event.source) {
      // 手札 shell 是嵌套 iframe（沙箱不给 allow-same-origin，不能直接读
      // 父窗口的 adapter），用 postMessage RPC 转发到本帧的 HLMHandbookAdapter。
      var source = event.source;
      var reply = function(ok, value, error){
        try {
          source.postMessage({
            type: 'flyai-handbook-rpc-result',
            id: data.id,
            ok: ok,
            value: value,
            error: error
          }, '*');
        } catch (e) {}
      };
      var adapter = window.HLMHandbookAdapter;
      var method = String(data.method || '');
      if (!adapter || typeof adapter[method] !== 'function') {
        reply(false, null, 'unsupported-method');
        return;
      }
      try {
        Promise.resolve(adapter[method].apply(adapter, Array.isArray(data.args) ? data.args : []))
          .then(function(value){ reply(true, value, null); },
                function(error){ reply(false, null, String((error && error.message) || error)); });
      } catch (e) {
        reply(false, null, String((e && e.message) || e));
      }
      return;
    }
    if (data.type === MSG_EVENT && typeof data.event === 'string') {
      emit(data.event, data.payload);
      if (data.event === 'GENERATION_STARTED') {
        iframeGenerationSeq += 1;
        iframeGenerationId = 'flyai-generation-' + iframeGenerationSeq;
        emit(window.iframe_events.GENERATION_REQUESTED, iframeGenerationId);
      } else if (data.event === 'GENERATION_ENDED' || data.event === 'GENERATION_STOPPED') {
        emit(window.iframe_events.GENERATION_ENDED, '', iframeGenerationId);
        iframeGenerationId = null;
      }
      return;
    }
    if (data.type !== MSG_VARS) return;
    var incomingMessages = Array.isArray(data.messages) ? data.messages : null;
    var changedMessages = mvuChangedMessages(MESSAGES.length, incomingMessages);
    if (data.variables && typeof data.variables === 'object' && chatWritesInFlight === 0) {
      var nextVariables = prepareMvu(data.variables);
      var beforeVariables = chatMvuData();
      var variablesChanged = JSON.stringify(nextVariables) !== JSON.stringify(beforeVariables);
      if (variablesChanged || changedMessages.length) {
        emit(MVU_EVENTS.VARIABLE_UPDATE_STARTED, clone(beforeVariables));
        if (changedMessages.length) {
          emitMvuGenerationEvents(changedMessages, beforeVariables, nextVariables);
        } else {
          CHAT_VARIABLES = nextVariables;
        }
        emitMvuUpdateEvents(beforeVariables, nextVariables);
      }
    }
    if (Array.isArray(data.messages)) {
      var previous = MESSAGES.length;
      MESSAGES = data.messages;
      var chat = document.getElementById('chat');
      if (chat && MESSAGES.length > previous) {
        for (var index = previous; index < MESSAGES.length; index += 1) {
          var message = MESSAGES[index] || {};
          var row = document.createElement('div');
          row.className = 'mes';
          row.setAttribute('mesid', String(index));
          row.setAttribute('data-is-user', message.role === 'user' ? 'true' : 'false');
          var body = document.createElement('div');
          body.className = 'mes_text';
          body.textContent = String(message.text || '');
          row.appendChild(body);
          chat.appendChild(row);
          if (message.role === 'user') {
            emit(window.tavern_events.USER_MESSAGE_RENDERED, index);
          } else {
            emit(window.tavern_events.CHARACTER_MESSAGE_RENDERED, index);
            emit(window.tavern_events.MESSAGE_RECEIVED, index, 'normal');
          }
        }
      }
      emit(window.tavern_events.MESSAGE_UPDATED, lastIndex());
    }
  });

  try {
    var composer = document.getElementById('send_textarea');
    if (composer) {
      composer.addEventListener('input', function(){
        try { HOST.postMessage({ v: VERSION, type: MSG_COMPOSE, text: String(composer.value || '') }, '*'); } catch (e) {}
      });
    }
  } catch (e) {}

  function report(){
    try {
      HOST.postMessage({
        v: VERSION,
        type: RESIZE,
        height: Math.max(120, document.documentElement.scrollHeight || 0)
      }, '*');
    } catch (e) {}
  }
  function reportError(value){
    var text = value && value.message ? value.message : String(value || '');
    if (!text) return;
    try { HOST.postMessage({ v: VERSION, type: ERROR_EVENT, level: 'error', text: text.slice(0, 300) }, '*'); } catch (e) {}
  }
  window.addEventListener('error', function(e){ reportError(e && (e.error || e.message)); });
  window.addEventListener('unhandledrejection', function(e){ reportError(e && e.reason); });
  if (window.ResizeObserver) {
    try { new ResizeObserver(report).observe(document.body); } catch (e) {}
  }
  window.addEventListener('load', function(){
    report();
    try { HOST.postMessage({ v: VERSION, type: READY }, '*'); } catch (e) {}
    ensureMvuInitialized();
  });
  if (document.readyState !== 'loading') {
    report();
    try { HOST.postMessage({ v: VERSION, type: READY }, '*'); } catch (e) {}
    try { setTimeout(function(){ ensureMvuInitialized(); }, 0); } catch (e) {}
  }
})();`
}

/** 组装作者运行时 iframe 的 srcDoc；没有脚本时返回空串。 */
export const buildAuthorDoc = (options: AuthorRuntimeOptions): string => {
  const scripts = (options.author.scripts ?? []).filter(
    (script): script is StAuthorScript =>
      !!script && typeof script.content === 'string' && script.content.trim().length > 0
  )
  if (scripts.length === 0) {
    return ''
  }
  // 每个脚本独立成一个 module：酒馆助手按脚本隔离作用域，卡里允许不同脚本
  // declares 同名顶层函数（红楼两个 MVU 脚本都有 hlmImportWatched）。
  // 拼进同一个 module 会因严格模式重复声明让整包脚本解析失败。
  const sources = scripts.map((script) => adaptAuthorSource(script.content))
  const source = sources.join('\n;\n')
  const shim = buildShim({
    messages: options.messages,
    variables: options.variables,
    chatMetadata: options.chatMetadata,
    character: options.character ?? options.author.character,
    writeContext: options.writeContext,
    globalVariables: options.globalVariables,
    scopedVariables: options.scopedVariables,
    sessionId: options.sessionId,
    chatId: options.chatId ?? options.sessionId,
    userName: options.userName,
    canWrite: options.canWrite,
    canAct: options.canAct,
    storyUidMap: storyUidMapForAuthor(options.author),
  })
  const importMap = buildImportMap(source, buildNativeImportMapEntries())
  const chineseFallback =
    '<div class="mes" mesid="0"><div class="mes_text"><div class="yzdj-boot">面板脚本未启动</div></div></div>'
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(
    options.externalMedia === true
  )}">
<style>
html,body{margin:0;padding:0;background:transparent;color:#1e2330;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.6;}
#chat{display:block;}
.mes{display:block;}
.mes_text{display:block;}
.flyai-mirror-text{position:absolute;left:-99999px;top:0;width:1px;height:1px;overflow:hidden;white-space:pre-wrap;}
#send_textarea{position:absolute;left:-9999px;top:0;width:1px;height:1px;opacity:0;}
#send_form,#extensionsMenu,#top-settings-holder{display:none;}
</style>
</head>
<body>
${chatMarkup(options.messages, options.html) || chineseFallback}
<textarea id="send_textarea" tabindex="-1" aria-hidden="true"></textarea>
<div id="send_form"></div>
<div id="extensionsMenu"></div>
<div id="top-settings-holder"></div>
<script>${JQUERY_SOURCE.replace(/<\/script/gi, '<\\/script')}</script>
<script>(function(){${LODASH_SOURCE.replace(
        /<\/script/gi,
        '<\\/script'
      )}\nif (typeof window._ === 'undefined') window._ = __lodashVendor;})();</script>
<script>${ZOD_SOURCE.replace(/<\/script/gi, '<\\/script')}</script>
<script>${escapeScriptBody(ST_CORE_SOURCE)}</script>
<script>${shim}</script>
<script>${escapeScriptBody(ST_NATIVE_SNAPSHOT_SOURCE)}</script>
<script>${escapeScriptBody(buildEjsTemplateSource())}</script>
${importMap}
${sources
  .map((body) => `<script type="module">${escapeScriptBody(body)}</script>`)
  .join('\n')}
<script type="module">${escapeScriptBody(
    // 原生宿主可用时让卡自带的运行时生效；缺失时保留卡特定覆盖做回退。
    `if (!(window.__FLYAI_NATIVE_HOST__ && window.DALPhoneRuntime)) {\n${DAL_PHONE_RUNTIME_SOURCE}\n}`
  )}</script>
</body>
</html>`
}
