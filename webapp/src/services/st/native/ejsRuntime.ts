/**
 * 沙箱内的 `window.EjsTemplate`：把 `ejs.ts` 的自包含运行时包装成酒馆助手
 * （ST-Prompt-Template）对外暴露的接口。
 *
 * 卡内运行时实际使用：
 *
 * ```js
 * const compiled = await EjsTemplate.compileTemplate(template, { options }, locals)
 * return await compiled.call(locals, locals)
 * ```
 *
 * 因此 `compileTemplate` 返回可调用的函数，并把 locals 合并进模板上下文。
 * 变量写入只留在模板执行期，不回写会话。
 */

import { EJS_RUNTIME_SOURCE } from '../ejs.js'

const FEATURES_DEFAULTS = `{
    enabled: true,
    generate_enabled: true,
    generate_loader_enabled: false,
    inject_loader_enabled: false,
    render_enabled: true,
    render_loader_enabled: false,
    code_blocks_enabled: true,
    raw_message_evaluation_enabled: false,
    filter_message_enabled: true,
    depth_limit: -1,
    autosave_enabled: false,
    preload_worldinfo_enabled: false,
    with_context_disabled: false,
    debug_enabled: false,
    invert_enabled: false,
    compile_workers: false,
    sandbox: false,
    cache_enabled: 0,
    cache_size: 64,
    cache_hasher: 'h64ToString'
  }`

/**
 * 生成 `window.EjsTemplate` 的脚本源码（不含 `<script>` 标签）。
 * 调用方负责在 shim 与原生快照之后、卡内 module 脚本之前注入。
 */
export const buildEjsTemplateSource = (): string =>
  '(function(){\n' +
  '  var runtime = ' +
  EJS_RUNTIME_SOURCE +
  ';\n' +
  String.raw`  var DEFAULTS = ` +
  FEATURES_DEFAULTS +
  String.raw`;
  var features = {};
  for (var defaultKey in DEFAULTS) features[defaultKey] = DEFAULTS[defaultKey];
  var hasOwn = Object.prototype.hasOwnProperty;
  function isObject(value){
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }
  function isFn(value){ return typeof value === 'function'; }
  function clone(value){
    if (value === undefined || value === null || typeof value !== 'object') return value;
    try { return JSON.parse(JSON.stringify(value)); } catch (e) { return undefined; }
  }
  function mergeInto(target, source){
    if (!source || typeof source !== 'object') return target;
    if (Array.isArray(source)){
      var outArr = Array.isArray(target) ? target : [];
      for (var ai = 0; ai < source.length; ai += 1){
        var av = source[ai];
        if (av === undefined) continue;
        if (av && typeof av === 'object') outArr[ai] = mergeInto(outArr[ai], av);
        else outArr[ai] = clone(av);
      }
      return outArr;
    }
    var out = isObject(target) ? target : {};
    for (var key in source){
      if (!hasOwn.call(source, key)) continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      var sv = source[key];
      if (sv === undefined) continue;
      if (sv && typeof sv === 'object') out[key] = mergeInto(out[key], sv);
      else out[key] = clone(sv);
    }
    return out;
  }
  function deepMerge(target, source){
    return mergeInto(isObject(target) || Array.isArray(target) ? clone(target) : {}, source);
  }
  function helper(){
    return globalThis.TavernHelper || globalThis.tavernHelper || null;
  }
  function hostState(){
    return globalThis.__FLYAI_ST_NATIVE__ || {};
  }
  function hostContext(){
    try {
      var st = globalThis.SillyTavern;
      if (st && isFn(st.getContext)) return st.getContext() || {};
    } catch (e) {}
    return {};
  }
  function readGlobalVariables(){
    var out = {};
    try {
      var api = helper();
      if (api && isFn(api.getGlobalVariables)){
        var value = api.getGlobalVariables();
        if (value && typeof value === 'object') return clone(value);
      }
    } catch (e) {}
    try {
      if (isFn(globalThis.getGlobalVariables)){
        var direct = globalThis.getGlobalVariables();
        if (direct && typeof direct === 'object') return clone(direct);
      }
    } catch (e) {}
    try {
      var ctx = hostContext();
      var ext = ctx.extensionSettings && ctx.extensionSettings.variables;
      if (ext && ext.global && typeof ext.global === 'object') return clone(ext.global);
    } catch (e) {}
    try {
      var apiGlobal = helper();
      if (apiGlobal && isFn(apiGlobal.getVariables)){
        var viaType = apiGlobal.getVariables({ type: 'global' });
        if (viaType && typeof viaType === 'object') return clone(viaType);
      }
    } catch (e) {}
    try {
      var ctxGlobal = hostContext();
      if (ctxGlobal && isFn(ctxGlobal.getVariables)){
        var ctxViaType = ctxGlobal.getVariables({ type: 'global' });
        if (ctxViaType && typeof ctxViaType === 'object') return clone(ctxViaType);
      }
    } catch (e) {}
    try {
      var state = hostState();
      var settings = state.extensions && state.extensions.settings;
      if (settings && settings.variables && settings.variables.global){
        return clone(settings.variables.global);
      }
    } catch (e) {}
    return out;
  }
  function readChatVariables(){
    var out = {};
    try {
      var api = helper();
      if (api && isFn(api.getAllVariables)){
        var all = api.getAllVariables();
        if (all && typeof all === 'object') mergeInto(out, clone(all));
      }
      if (api && isFn(api.getVariables) && !Object.keys(out).length){
        var chatVars = api.getVariables({ type: 'chat' });
        if (chatVars && typeof chatVars === 'object') mergeInto(out, clone(chatVars));
      }
    } catch (e) {}
    try {
      var ctx = hostContext();
      var meta = ctx.chatMetadata;
      if (meta && isObject(meta.variables)) mergeInto(out, clone(meta.variables));
    } catch (e) {}
    return out;
  }
  function chatList(){
    var state = hostState();
    if (Array.isArray(state.chat)) return state.chat;
    var ctx = hostContext();
    return Array.isArray(ctx.chat) ? ctx.chat : [];
  }
  function pickMessageVars(message, index){
    if (!message || typeof message !== 'object') return null;
    var candidates = [];
    if (message.variables !== undefined) candidates.push(message.variables);
    if (message.data !== undefined) candidates.push(message.data);
    if (message.extra && typeof message.extra === 'object'){
      if (message.extra.variables !== undefined) candidates.push(message.extra.variables);
      if (message.extra.data !== undefined) candidates.push(message.extra.data);
      if (message.extra.stat_data !== undefined) candidates.push({ stat_data: message.extra.stat_data });
    }
    if (message.stat_data !== undefined) candidates.push({ stat_data: message.stat_data });
    for (var i = 0; i < candidates.length; i += 1){
      var value = candidates[i];
      if (Array.isArray(value)){
        var swipe = message.swipe_id != null ? Number(message.swipe_id) : 0;
        value = value[swipe] || value[0];
      }
      if (value && typeof value === 'object'){
        if (value.variables && typeof value.variables === 'object') value = value.variables;
        return value;
      }
    }
    // 最后尝试宿主提供的 message 变量接口
    try {
      var api = helper();
      if (api && isFn(api.getVariables)){
        var viaHelper = api.getVariables({ type: 'message', message_id: index });
        if (viaHelper && typeof viaHelper === 'object') return viaHelper;
      }
    } catch (e) {}
    return null;
  }
  var initialVariables = {};
  try {
    var initialSource = globalThis.__FLYAI_TEMPLATE_INITIAL__;
    if (!isObject(initialSource)){
      var initialState = hostState();
      var initialCtx = hostContext();
      initialSource = initialState.initialVariables ||
        (initialState.template && initialState.template.initial) ||
        (initialCtx.chatMetadata && initialCtx.chatMetadata.template_vars &&
          initialCtx.chatMetadata.template_vars.initial) ||
        null;
    }
    if (isObject(initialSource)) mergeInto(initialVariables, clone(initialSource));
  } catch (e) {}
  var defines = {};
  function allVariables(end){
    var out = {};
    mergeInto(out, clone(initialVariables));
    mergeInto(out, readGlobalVariables());
    mergeInto(out, readChatVariables());
    var chat = chatList();
    var limit = typeof end === 'number' && isFinite(end) ? Math.floor(end) : chat.length - 1;
    if (limit > chat.length - 1) limit = chat.length - 1;
    if (limit < 0) limit = chat.length - 1;
    for (var i = 0; i <= limit; i += 1){
      var vars = pickMessageVars(chat[i], i);
      if (vars && typeof vars === 'object') mergeInto(out, vars);
    }
    return out;
  }
  async function prepareContext(extra, lastMessageId){
    var host = hostState();
    var ctx = hostContext();
    var maxId = typeof lastMessageId === 'number' && isFinite(lastMessageId)
      ? Math.floor(lastMessageId)
      : undefined;
    var variables = allVariables(maxId === undefined ? Infinity : maxId);
    var base = {};
    for (var key in variables){
      if (hasOwn.call(variables, key)) base[key] = clone(variables[key]);
    }
    base.variables = variables;
    var chat = chatList();
    base.char = String(host.characterName || ctx.name2 || '');
    base.user = String(host.userName || ctx.name1 || '');
    base.charName = base.char;
    base.userName = base.user;
    base.chatId = String(host.chatId || ctx.chatId || '');
    base.characterId = host.characterId == null ? 0 : host.characterId;
    base.lastMessageId = maxId === undefined ? chat.length - 1 : maxId;
    base.defines = defines;
    base.initialVariables = initialVariables;
    base.define = define;
    base.parseJSON = parseJSON;
    base.jsonPatch = jsonPatch;
    for (var defineKey in defines){
      if (hasOwn.call(defines, defineKey)) base[defineKey] = defines[defineKey];
    }
    if (extra && typeof extra === 'object' && !Array.isArray(extra)){
      if (isObject(extra.variables)){
        mergeInto(base.variables, clone(extra.variables));
        for (var varKey in extra.variables){
          if (hasOwn.call(extra.variables, varKey)){
            base[varKey] = clone(extra.variables[varKey]);
          }
        }
      }
      for (var extraKey in extra){
        if (!hasOwn.call(extra, extraKey) || extraKey === 'variables') continue;
        base[extraKey] = extra[extraKey];
      }
    }
    return base;
  }
  async function compileTemplate(code, options, locals){
    var opts = options && typeof options === 'object' ? options : {};
    var ejsOptions = opts.options && typeof opts.options === 'object' ? opts.options : {};
    var customEscape = isFn(opts.escaper)
      ? opts.escaper
      : (isFn(opts.escape)
        ? opts.escape
        : (isFn(ejsOptions.escape) ? ejsOptions.escape : null));
    var prepared = await prepareContext(locals);
    var template = String(code == null ? '' : code);
    function compiled(context){
      var merged = {};
      for (var key in prepared){
        if (hasOwn.call(prepared, key)) merged[key] = prepared[key];
      }
      if (customEscape) merged.__escape = customEscape;
      if (context && typeof context === 'object'){
        for (var contextKey in context){
          if (hasOwn.call(context, contextKey)) merged[contextKey] = context[contextKey];
        }
      }
      if (customEscape) merged.__escape = customEscape;
      return runtime.render(template, merged);
    }
    return compiled;
  }
  async function evalTemplate(code, context, options){
    var compiled = await compileTemplate(code, options, context);
    return compiled(context);
  }
  async function getSyntaxErrorInfo(code, maxLines){
    var template = String(code == null ? '' : code);
    try {
      runtime.compile(template);
      return '';
    } catch (error) {
      var rawMessage = error && error.message ? String(error.message) : String(error);
      var errorName = error && error.name ? String(error.name) : '';
      var message = errorName && rawMessage.indexOf(errorName + ':') !== 0
        ? errorName + ': ' + rawMessage
        : rawMessage;
      var limit = typeof maxLines === 'number' && maxLines > 0 ? Math.floor(maxLines) : 4;
      var lines = template.split('\n');
      if (lines.length > 1 && limit > 0){
        // 只附带最多 maxLines 行的源码片段，避免把整段长模板塞进错误提示
        var snippet = lines.slice(0, limit).join('\n');
        return message + '\n' + snippet;
      }
      return message;
    }
  }
  function parseJSON(text){
    if (typeof text !== 'string') return text;
    var raw = text.trim();
    if (!raw) return text;
    try { return JSON.parse(raw); } catch (e) {}
    var body = raw
      .replace(/^\x60{3}(?:json|JSON)?\s*/, '')
      .replace(/\s*\x60{3}$/, '')
      .trim();
    try { return JSON.parse(body); } catch (e) {}
    var start = body.search(/[[{]/);
    if (start > 0) body = body.slice(start);
    var last = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'));
    if (last >= 0) body = body.slice(0, last + 1);
    var cleaned = body.replace(/,\s*([}\]])/g, '$1');
    try { return JSON.parse(cleaned); } catch (e) {}
    try { return JSON.parse(cleaned.replace(/'/g, '"')); } catch (e) {}
    return text;
  }
  function pointerParts(pointer){
    if (typeof pointer !== 'string') return null;
    if (pointer === '') return [];
    if (!pointer.startsWith('/')) return null;
    return pointer.slice(1).split('/').map(function(part){
      return part.replace(/~1/g, '/').replace(/~0/g, '~');
    });
  }
  function jsonPatch(dest, change){
    var root = clone(dest === undefined ? {} : dest);
    var ops = Array.isArray(change) ? change : [];
    for (var i = 0; i < ops.length; i += 1){
      var raw = ops[i];
      if (!isObject(raw)) continue;
      var op = String(raw.op || '').toLowerCase();
      var parts = pointerParts(raw.path);
      if (!parts) continue;
      if (op === 'add' || op === 'replace'){
        var value = clone(raw.value);
        if (!parts.length){ root = value; continue; }
        var parent = root;
        for (var p = 0; p < parts.length - 1; p += 1){
          if (!parent || typeof parent !== 'object'){ parent = undefined; break; }
          if (!hasOwn.call(parent, parts[p])){
            if (op === 'replace'){ parent = undefined; break; }
            parent[parts[p]] = {};
          }
          parent = parent[parts[p]];
        }
        if (!parent || typeof parent !== 'object') continue;
        var last = parts[parts.length - 1];
        if (Array.isArray(parent)){
          var index = last === '-' ? parent.length : Number(last);
          if (!isFinite(index) || index < 0) continue;
          if (op === 'replace'){
            if (index < parent.length) parent[index] = value;
          } else {
            parent.splice(Math.min(index, parent.length), 0, value);
          }
        } else {
          parent[last] = value;
        }
      } else if (op === 'remove'){
        if (!parts.length){ root = {}; continue; }
        var parentR = root;
        for (var pr = 0; pr < parts.length - 1; pr += 1){
          if (!parentR || typeof parentR !== 'object'){ parentR = undefined; break; }
          parentR = parentR[parts[pr]];
        }
        if (!parentR || typeof parentR !== 'object') continue;
        var lastR = parts[parts.length - 1];
        if (Array.isArray(parentR)){
          var idxR = Number(lastR);
          if (isFinite(idxR) && idxR >= 0 && idxR < parentR.length) parentR.splice(idxR, 1);
        } else {
          delete parentR[lastR];
        }
      } else if (op === 'copy' || op === 'move'){
        var fromParts = pointerParts(raw.from);
        if (!fromParts) continue;
        var source = root;
        for (var f = 0; f < fromParts.length; f += 1){
          if (!source || typeof source !== 'object'){ source = undefined; break; }
          source = source[fromParts[f]];
        }
        if (source === undefined) continue;
        var copied = clone(source);
        if (op === 'move' && fromParts.length){
          var fromParent = root;
          for (var fm = 0; fm < fromParts.length - 1; fm += 1){
            if (!fromParent || typeof fromParent !== 'object'){ fromParent = undefined; break; }
            fromParent = fromParent[fromParts[fm]];
          }
          if (fromParent && typeof fromParent === 'object'){
            var fromLast = fromParts[fromParts.length - 1];
            if (Array.isArray(fromParent)){
              var fromIdx = Number(fromLast);
              if (isFinite(fromIdx) && fromIdx >= 0 && fromIdx < fromParent.length){
                fromParent.splice(fromIdx, 1);
              }
            } else {
              delete fromParent[fromLast];
            }
          }
        }
        if (!parts.length){ root = copied; continue; }
        var parentC = root;
        for (var pc = 0; pc < parts.length - 1; pc += 1){
          if (!parentC || typeof parentC !== 'object'){ parentC = undefined; break; }
          if (!hasOwn.call(parentC, parts[pc])) parentC[parts[pc]] = {};
          parentC = parentC[parts[pc]];
        }
        if (!parentC || typeof parentC !== 'object') continue;
        var lastC = parts[parts.length - 1];
        if (Array.isArray(parentC)){
          var idxC = lastC === '-' ? parentC.length : Number(lastC);
          if (isFinite(idxC) && idxC >= 0){
            parentC.splice(Math.min(idxC, parentC.length), 0, copied);
          }
        } else {
          parentC[lastC] = copied;
        }
      }
    }
    return root;
  }
  function define(name, value, merge){
    var key = String(name == null ? '' : name);
    if (!key) return undefined;
    var next = value;
    if (merge && defines[key] && typeof defines[key] === 'object' && value && typeof value === 'object'){
      next = deepMerge(defines[key], value);
    }
    defines[key] = next;
    return next;
  }
  async function saveVariables(){
    try {
      var api = helper();
      if (api && isFn(api.saveVariables)) { await api.saveVariables(); return true; }
      var ctx = hostContext();
      if (ctx && isFn(ctx.saveMetadata)) { ctx.saveMetadata(); return true; }
    } catch (e) {}
    return true;
  }
  async function refreshWorldInfo(){
    try {
      var api = helper();
      if (api && isFn(api.refreshWorldInfo)) return await api.refreshWorldInfo();
      var ctx = hostContext();
      if (ctx && isFn(ctx.reloadWorldInfo)) return await ctx.reloadWorldInfo();
    } catch (e) {}
    return true;
  }
  function getFeatures(){
    return clone(features);
  }
  function setFeatures(patch){
    if (patch && typeof patch === 'object'){
      for (var key in patch){
        if (hasOwn.call(features, key)) features[key] = patch[key];
      }
    }
  }
  function resetFeatures(){
    features = {};
    for (var key in DEFAULTS) features[key] = DEFAULTS[key];
  }
  window.EjsTemplate = {
    compileTemplate: compileTemplate,
    evalTemplate: evalTemplate,
    evaltemplate: evalTemplate,
    prepareContext: prepareContext,
    allVariables: allVariables,
    getSyntaxErrorInfo: getSyntaxErrorInfo,
    getFeatures: getFeatures,
    setFeatures: setFeatures,
    resetFeatures: resetFeatures,
    saveVariables: saveVariables,
    refreshWorldInfo: refreshWorldInfo,
    parseJSON: parseJSON,
    jsonPatch: jsonPatch,
    defines: defines,
    initialVariables: initialVariables
  };
})();`
