/* 酒馆兼容层共享核心（纯 ES5，注入两个 iframe shim 之前）。
 *
 * cardApp.ts 和 authorRuntime.ts 的消息/变量/世界书/事件实现都从这里取，
 * 避免两个运行时继续分叉。这里不碰 DOM、不发请求，只做数据转换。
 */
(function () {
  'use strict';

  var ST = {};

  // ---- 消息范围 ----

  function toIndex(value, length) {
    var n = Number(value);
    if (!isFinite(n)) {return null;}
    if (n < 0) {n = length + n;}
    return n;
  }

  ST.resolveRange = function (range, length) {
    if (!length) {return [];}
    var text = range == null ? String(length - 1) : String(range).trim();
    text = text.replace(/\{\{\s*lastMessageId\s*\}\}/gi, String(length - 1));
    var m = text.match(/^(-?\d+)\s*-\s*(-?\d+)$/);
    var start;
    var end;
    if (m) {
      start = toIndex(m[1], length);
      end = toIndex(m[2], length);
    } else {
      start = toIndex(text, length);
      end = start;
    }
    if (start == null || end == null) {return [];}
    if (start > end) {
      var swap = start;
      start = end;
      end = swap;
    }
    start = Math.max(0, start);
    end = Math.min(length - 1, end);
    if (start > end) {return [];}
    var out = [];
    for (var i = start; i <= end; i += 1) {out.push(i);}
    return out;
  };

  ST.roleOf = function (raw) {
    if (!raw || typeof raw !== 'object') {return 'assistant';}
    if (raw.role === 'user' || raw.role === 'assistant' || raw.role === 'system') {return raw.role;}
    if (raw.is_user === true) {return 'user';}
    if (raw.is_system === true) {return 'system';}
    return 'assistant';
  };

  ST.messageText = function (raw) {
    if (!raw || typeof raw !== 'object') {return '';}
    if (raw.text != null) {return String(raw.text);}
    if (raw.mes != null) {return String(raw.mes);}
    if (raw.message != null) {return String(raw.message);}
    return '';
  };

  function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  /**
   * 楼层变量信封：上游 MVU 的 message.variables[swipe_id] 为
   * `{stat_data, display_data, delta_data, initialized_lorebooks, …}`。
   * 宿主旧快照只有 stat_data；这里保留已有字段并兼容 camelCase 镜像字段，
   * 避免 display_data / delta_data 在 getChatMessages().data 里丢失。
   */
  ST.messageData = function (raw) {
    if (!isObject(raw)) {return {};}
    var shared = ST.sharedMessageData && ST.sharedMessageData(raw);
    if (shared) {return shared;}
    if (isObject(raw.data)) {return raw.data;}
    // 卡内镜像把楼层变量放在 variables（{stat_data} 信封），与 authors 侧的
    // statData 是同一份数据；两种字段名都要认，否则 getChatMessages().data 恒为 {}。
    if (isObject(raw.variables)) {return raw.variables;}
    if (Array.isArray(raw.variables) && raw.variables.length) {
      var swipe = typeof raw.swipe_id === 'number' && isFinite(raw.swipe_id) ? raw.swipe_id : 0;
      if (swipe < 0 || swipe >= raw.variables.length) {swipe = 0;}
      var picked = raw.variables[swipe];
      if (isObject(picked)) {return picked;}
    }
    var out = {};
    if (isObject(raw.statData)) {out.stat_data = raw.statData;}
    else if (isObject(raw.stat_data)) {out.stat_data = raw.stat_data;}
    if (isObject(raw.displayData)) {out.display_data = raw.displayData;}
    else if (isObject(raw.display_data)) {out.display_data = raw.display_data;}
    if (isObject(raw.deltaData)) {out.delta_data = raw.deltaData;}
    else if (isObject(raw.delta_data)) {out.delta_data = raw.delta_data;}
    if (isObject(raw.initializedLorebooks)) {out.initialized_lorebooks = raw.initializedLorebooks;}
    else if (isObject(raw.initialized_lorebooks)) {out.initialized_lorebooks = raw.initialized_lorebooks;}
    return out;
  };

  ST.chatMessage = function (raw, index, opts, includeSwipes) {
    opts = opts || {};
    var role = ST.roleOf(raw, opts.charName);
    var text = ST.messageText(raw);
    var isHidden = raw && (raw.is_hidden === true || raw.hidden === true ||
      (raw.extra && raw.extra.is_hidden === true));
    var out = {
      message_id: index,
      name: (raw && raw.name) || (role === 'user' ? opts.userName : opts.charName) || '',
      role: role,
      is_hidden: !!isHidden,
      message: text,
      data: ST.messageData(raw),
      extra: raw && raw.extra && typeof raw.extra === 'object' ? raw.extra : {},
    };
    if (includeSwipes) {
      var swipes = raw && Array.isArray(raw.swipes) && raw.swipes.length
        ? raw.swipes.slice()
        : [text];
      var rawSwipeId = raw && typeof raw.swipe_id === 'number'
        ? raw.swipe_id
        : (raw && typeof raw.swipeId === 'number' ? raw.swipeId : 0);
      var swipeId = rawSwipeId;
      if (swipeId < 0 || swipeId >= swipes.length) {swipeId = 0;}
      var rawSwipesData = raw && Array.isArray(raw.swipes_data)
        ? raw.swipes_data
        : (raw && Array.isArray(raw.swipesData) ? raw.swipesData : null);
      var swipesData = rawSwipesData
        ? rawSwipesData.slice()
        : swipes.map(function (_, i) {
            return i === swipeId ? ST.messageData(raw) : {};
          });
      var rawSwipesInfo = raw && Array.isArray(raw.swipes_info)
        ? raw.swipes_info
        : (raw && Array.isArray(raw.swipeInfo) ? raw.swipeInfo : null);
      var swipesInfo = rawSwipesInfo
        ? rawSwipesInfo.slice()
        : swipes.map(function () { return {}; });
      out.swipe_id = swipeId;
      out.swipes = swipes;
      out.swipes_data = swipesData;
      out.swipes_info = swipesInfo;
    }
    return out;
  };

  ST.getChatMessages = function (chat, range, options, opts) {
    var list = Array.isArray(chat) ? chat : [];
    options = options || {};
    var role = options.role || 'all';
    var hideState = options.hide_state || 'all';
    var includeSwipes = options.include_swipes === true;
    if (Array.isArray(range)) {
      // 兼容旧调用：一次取多个楼层，按传入顺序返回
      var many = [];
      for (var a = 0; a < range.length; a += 1) {
        var part = ST.getChatMessages(list, range[a], options, opts);
        for (var b = 0; b < part.length; b += 1) {many.push(part[b]);}
      }
      return many;
    }
    var rangeText = range == null ? '' : String(range).trim();
    // TavernHelper 支持 'latest' / 'last' / 'last_user' / 'last_char'
    if (/^(latest|last|last_user|last_char)$/i.test(rangeText)) {
      var wantRole = /last_user/i.test(rangeText) ? 'user'
        : /last_char/i.test(rangeText) ? 'assistant' : '';
      for (var r = list.length - 1; r >= 0; r -= 1) {
        if (wantRole && ST.roleOf(list[r], opts && opts.charName) !== wantRole) {continue;}
        range = r;
        break;
      }
      if (typeof range !== 'number') {return [];}
    }
    var indexes = ST.resolveRange(range, list.length);
    var out = [];
    for (var i = 0; i < indexes.length; i += 1) {
      var index = indexes[i];
      var raw = list[index];
      if (!raw) {continue;}
      var item = ST.chatMessage(raw, index, opts, includeSwipes);
      if (role !== 'all' && item.role !== role) {continue;}
      if (hideState === 'hidden' && !item.is_hidden) {continue;}
      if (hideState === 'unhidden' && item.is_hidden) {continue;}
      out.push(item);
    }
    return out;
  };

  // ---- 变量路径 / 深合并 ----

  var UNSAFE_KEYS = { __proto__: true, constructor: true, prototype: true };

  function pathParts(path) {
    if (Array.isArray(path)) {return path.map(String).filter(Boolean);}
    return String(path == null ? '' : path).split('.').filter(Boolean);
  }

  ST.getPath = function (value, path) {
    var parts = pathParts(path);
    var cur = value;
    for (var i = 0; i < parts.length; i += 1) {
      if (UNSAFE_KEYS[parts[i]]) {return undefined;}
      if (cur == null || typeof cur !== 'object') {return undefined;}
      cur = cur[parts[i]];
    }
    return cur;
  };

  ST.setPath = function (value, path, next) {
    var parts = pathParts(path);
    if (!parts.length || UNSAFE_KEYS[parts[0]]) {return value;}
    var cur = value && typeof value === 'object' ? value : {};
    for (var i = 0; i < parts.length - 1; i += 1) {
      var key = parts[i];
      if (UNSAFE_KEYS[key]) {return value;}
      if (!cur[key] || typeof cur[key] !== 'object' || Array.isArray(cur[key])) {cur[key] = {};}
      cur = cur[key];
    }
    var last = parts[parts.length - 1];
    if (!UNSAFE_KEYS[last]) {cur[last] = next;}
    return value;
  };

  ST.deletePath = function (value, path) {
    var parts = pathParts(path);
    if (!parts.length || UNSAFE_KEYS[parts[0]]) {return false;}
    var cur = value;
    for (var i = 0; i < parts.length - 1; i += 1) {
      if (UNSAFE_KEYS[parts[i]]) {return false;}
      if (cur == null || typeof cur !== 'object') {return false;}
      cur = cur[parts[i]];
    }
    if (cur == null || typeof cur !== 'object') {return false;}
    var last = parts[parts.length - 1];
    if (UNSAFE_KEYS[last] || !Object.prototype.hasOwnProperty.call(cur, last)) {return false;}
    // oxlint-disable-next-line typescript/no-dynamic-delete
    delete cur[last];
    return true;
  };

  function clone(value) {
    if (value == null || typeof value !== 'object') {return value;}
    try { return JSON.parse(JSON.stringify(value)); } catch (e) { return value; }
  }

  function mergeInto(target, source, sourceWins) {
    if (!source || typeof source !== 'object') {return target;}
    for (var key in source) {
      if (!Object.prototype.hasOwnProperty.call(source, key) || UNSAFE_KEYS[key]) {continue;}
      var incoming = source[key];
      var existing = target[key];
      if (Array.isArray(incoming)) {
        target[key] = clone(incoming);
      } else if (incoming && typeof incoming === 'object') {
        var baseChild = existing && typeof existing === 'object' && !Array.isArray(existing)
          ? existing
          : {};
        if (sourceWins) {
          target[key] = mergeInto(baseChild, incoming, true);
        } else {
          target[key] = mergeInto(clone(incoming), baseChild, true);
        }
      } else if (sourceWins || !Object.prototype.hasOwnProperty.call(target, key)) {
        target[key] = incoming;
      }
    }
    return target;
  }

  ST.merge = function (base, source, sourceWins) {
    var out = base && typeof base === 'object' && !Array.isArray(base) ? clone(base) : {};
    return mergeInto(out, source, sourceWins !== false);
  };

  /** insertVariables：source 里已有值优先，不覆盖 base。 */
  ST.mergeKeep = function (base, source) {
    var out = clone(source && typeof source === 'object' ? source : {});
    return mergeInto(out, base, true);
  };

  // ---- MVU 数据信封 / 解析 ----

  ST.isPlainObject = function (value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  };

  ST.emptyMvuData = function () {
    return { stat_data: {}, display_data: {}, delta_data: {}, initialized_lorebooks: {} };
  };

  ST.normalizeMvu = function (value) {
    if (!ST.isPlainObject(value)) {return { stat_data: {} };}
    if (ST.isPlainObject(value.stat_data)) {return clone(value);}
    return { stat_data: clone(value) };
  };

  ST.toMvuData = function (value) {
    var env = ST.normalizeMvu(value);
    var out = clone(env);
    if (!ST.isPlainObject(out.stat_data)) {out.stat_data = {};}
    if (!ST.isPlainObject(out.display_data)) {out.display_data = {};}
    if (!ST.isPlainObject(out.delta_data)) {out.delta_data = {};}
    if (!ST.isPlainObject(out.initialized_lorebooks)) {out.initialized_lorebooks = {};}
    return out;
  };

  ST.resolveMessageIndex = function (length, id) {
    if (!length || length < 0) {return -1;}
    if (id === undefined || id === null || id === '' ||
        id === 'latest' || id === 'last') {
      return length - 1;
    }
    if (id === 'last_user' || id === 'last_char') {
      return -2; // 由调用方按消息角色解析
    }
    var n = Number(id);
    if (!isFinite(n) || n !== Math.floor(n)) {return -1;}
    if (n < 0) {n = length + n;}
    if (n < 0 || n >= length) {return -1;}
    return n;
  };

  function mvuUnsafe(key) {
    return key === '__proto__' || key === 'constructor' || key === 'prototype';
  }

  // 支持 `stat_data.a.b`、`/stat_data/a/b`、`a['b']` 等路径写法。
  function normalizeStatPath(raw) {
    var text = String(raw == null ? '' : raw).replace(/^\s+|\s+$/g, '');
    if (!text) {return [];}
    var bracketed = /^stat_data\[\s*(['"])([^'"]+)\1\s*\](?:\.?([\s\S]*))$/.exec(text);
    if (bracketed) {
      return [bracketed[2]].concat(bracketed[3] ? normalizeStatPath(bracketed[3]) : []);
    }
    text = text.replace(/^\/?stat_data(?=[./]|$)/, '');
    text = text.replace(/^\.+/, '');
    if (text.charAt(0) === '/') {
      return text.split('/').filter(function (part) { return part !== ''; })
        .map(function (part) {
          return part.replace(/~1/g, '/').replace(/~0/g, '~');
        });
    }
    var parts = [];
    var re = /([^.[\]]+)|\[\s*(?:'([^']*)'|"([^"]*)"|(\d+))\s*\]/g;
    var match;
    while ((match = re.exec(text))) {
      var part = match[1] !== undefined ? match[1]
        : (match[2] !== undefined ? match[2]
          : (match[3] !== undefined ? match[3] : match[4]));
      if (part !== undefined && part !== '') {parts.push(part);}
    }
    return parts;
  }

  function pathGet(root, parts) {
    var cur = root;
    for (var i = 0; i < parts.length; i += 1) {
      if (mvuUnsafe(parts[i])) {return undefined;}
      if (cur == null || typeof cur !== 'object') {return undefined;}
      cur = cur[parts[i]];
    }
    return cur;
  }

  function pathSet(root, parts, value, mode) {
    if (!parts.length) {return root;}
    var cur = root;
    for (var i = 0; i < parts.length - 1; i += 1) {
      var key = parts[i];
      if (mvuUnsafe(key)) {return root;}
      if (!cur[key] || typeof cur[key] !== 'object') {
        cur[key] = /^\d+$/.test(parts[i + 1]) ? [] : {};
      }
      cur = cur[key];
    }
    var last = parts[parts.length - 1];
    if (mvuUnsafe(last)) {return root;}
    if (mode === 'add' && Array.isArray(cur)) {
      if (last === '-') {cur.push(clone(value)); return root;}
      var idx = Number(last);
      if (String(idx) === last && idx >= 0 && idx <= cur.length) {
        cur.splice(idx, 0, clone(value));
        return root;
      }
      cur.push(clone(value));
      return root;
    }
    if (Array.isArray(cur)) {
      var arrIdx = Number(last);
      if (String(arrIdx) === last && arrIdx >= 0) {
        cur[arrIdx] = clone(value);
        return root;
      }
    }
    cur[last] = clone(value);
    return root;
  }

  function pathRemove(root, parts) {
    if (!parts.length) {return false;}
    var cur = root;
    for (var i = 0; i < parts.length - 1; i += 1) {
      if (mvuUnsafe(parts[i])) {return false;}
      if (cur == null || typeof cur !== 'object') {return false;}
      cur = cur[parts[i]];
    }
    if (!cur || typeof cur !== 'object') {return false;}
    var last = parts[parts.length - 1];
    if (mvuUnsafe(last)) {return false;}
    if (Array.isArray(cur)) {
      var idx = Number(last);
      if (String(idx) === last && idx >= 0 && idx < cur.length) {
        cur.splice(idx, 1);
        return true;
      }
      return false;
    }
    if (!Object.prototype.hasOwnProperty.call(cur, last)) {return false;}
    // oxlint-disable-next-line typescript/no-dynamic-delete
    delete cur[last];
    return true;
  }

  function splitJsArgs(raw) {
    var args = [];
    var cur = '';
    var quote = null;
    var depth = 0;
    for (var i = 0; i < raw.length; i += 1) {
      var ch = raw.charAt(i);
      if (quote) {
        cur += ch;
        if (ch === '\\') {
          if (i + 1 < raw.length) {cur += raw.charAt(i + 1); i += 1;}
          continue;
        }
        if (ch === quote) {quote = null;}
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        cur += ch;
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') {depth += 1; cur += ch; continue;}
      if (ch === ')' || ch === ']' || ch === '}') {depth -= 1; cur += ch; continue;}
      if (ch === ',' && depth === 0) {
        args.push(cur.replace(/^\s+|\s+$/g, ''));
        cur = '';
        continue;
      }
      cur += ch;
    }
    if (cur.replace(/^\s+|\s+$/g, '')) {args.push(cur.replace(/^\s+|\s+$/g, ''));}
    return args;
  }

  function parseJsLiteral(raw) {
    var text = String(raw == null ? '' : raw).replace(/^\s+|\s+$/g, '');
    if (!text) {return undefined;}
    try { return JSON.parse(text); } catch (e) { /* 继续按 JS 字面量解析 */ }
    var first = text.charAt(0);
    var last = text.charAt(text.length - 1);
    if ((first === "'" && last === "'") || (first === '"' && last === '"') ||
        (first === '`' && last === '`')) {
      return text.slice(1, -1)
        .replace(/\\(['"`\\])/g, '$1')
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t');
    }
    if (text === 'true') {return true;}
    if (text === 'false') {return false;}
    if (text === 'null') {return null;}
    if (text === 'undefined') {return undefined;}
    if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text)) {return Number(text);}
    // 容忍单引号/裸键的对象写法（MVU 命令里的常见 JSON5-ish 片段）。
    try {
      var converted = text
        .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
        .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, function (_all, inner) {
          return JSON.stringify(inner.replace(/\\'/g, "'"));
        });
      return JSON.parse(converted);
    } catch (e2) { /* 当作普通字符串 */ }
    return text;
  }

  function extractCommandCalls(text, name) {
    var results = [];
    var needle = '_.' + name;
    var from = 0;
    var pos;
    while ((pos = text.indexOf(needle, from)) >= 0) {
      from = pos + needle.length;
      if (pos > 0) {
        var prev = text.charAt(pos - 1);
        if (/[A-Za-z0-9_$]/.test(prev)) {continue;}
      }
      var k = from;
      while (k < text.length && /\s/.test(text.charAt(k))) {k += 1;}
      if (text.charAt(k) !== '(') {continue;}
      var start = k + 1;
      var depth = 1;
      var quote = null;
      var j = start;
      for (; j < text.length; j += 1) {
        var ch = text.charAt(j);
        if (quote) {
          if (ch === '\\') {j += 1; continue;}
          if (ch === quote) {quote = null;}
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {quote = ch; continue;}
        if (ch === '(') {depth += 1;}
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0) {break;}
        }
      }
      if (depth === 0) {
        results.push({ index: pos, raw: text.slice(start, j) });
        from = j + 1;
      }
    }
    return results;
  }

  function applyCommand(stat, name, rawArgs) {
    var args = splitJsArgs(rawArgs).map(parseJsLiteral);
    if (!args.length) {return stat;}
    if (name === 'set') {
      var setParts = normalizeStatPath(args[0]);
      if (setParts.length) {pathSet(stat, setParts, args[1], 'replace');}
      return stat;
    }
    if (name === 'add') {
      var addParts = normalizeStatPath(args[0]);
      if (!addParts.length) {return stat;}
      var current = pathGet(stat, addParts);
      if (Array.isArray(current)) {
        if (Array.isArray(args[1])) {
          for (var ai = 0; ai < args[1].length; ai += 1) {current.push(clone(args[1][ai]));}
        } else {
          current.push(clone(args[1]));
        }
      } else if (typeof current === 'number' && typeof args[1] === 'number') {
        pathSet(stat, addParts, current + args[1], 'replace');
      } else if (typeof current === 'string' && args[1] != null) {
        pathSet(stat, addParts, current + String(args[1]), 'replace');
      } else if (ST.isPlainObject(current) && ST.isPlainObject(args[1])) {
        pathSet(stat, addParts, ST.merge(current, args[1], true), 'replace');
      } else {
        pathSet(stat, addParts, args[1], 'replace');
      }
      return stat;
    }
    if (name === 'assign') {
      var assignPath = [];
      var assignValue;
      if (args.length >= 2) {
        assignPath = normalizeStatPath(args[0]);
        assignValue = args[1];
      } else {
        assignValue = args[0];
      }
      if (!ST.isPlainObject(assignValue) && !Array.isArray(assignValue)) {return stat;}
      if (!assignPath.length) {
        if (ST.isPlainObject(assignValue)) {
          var mergedRoot = ST.merge(stat, assignValue, true);
          var keys = Object.keys(stat);
          for (var ki = 0; ki < keys.length; ki += 1) {
            // oxlint-disable-next-line typescript/no-dynamic-delete
            delete stat[keys[ki]];
          }
          for (var rk in mergedRoot) {
            if (Object.prototype.hasOwnProperty.call(mergedRoot, rk)) {stat[rk] = mergedRoot[rk];}
          }
        }
        return stat;
      }
      var currentAssign = pathGet(stat, assignPath);
      var nextAssign = Array.isArray(assignValue)
        ? clone(assignValue)
        : ST.merge(ST.isPlainObject(currentAssign) ? currentAssign : {}, assignValue, true);
      pathSet(stat, assignPath, nextAssign, 'replace');
      return stat;
    }
    if (name === 'remove') {
      var removePath = normalizeStatPath(args[0]);
      if (!removePath.length) {return stat;}
      if (args.length >= 2) {
        var target = pathGet(stat, removePath);
        if (Array.isArray(target)) {
          var idx = -1;
          var wanted = JSON.stringify(args[1]);
          for (var ti = 0; ti < target.length; ti += 1) {
            if (JSON.stringify(target[ti]) === wanted) {idx = ti; break;}
          }
          if (idx < 0 && typeof args[1] === 'number' &&
              args[1] >= 0 && args[1] < target.length) {
            idx = args[1];
          }
          if (idx >= 0) {target.splice(idx, 1);}
        } else if (ST.isPlainObject(target)) {
          pathRemove(target, normalizeStatPath(args[1]));
        } else {
          pathRemove(stat, removePath);
        }
      } else {
        pathRemove(stat, removePath);
      }
      return stat;
    }
    return stat;
  }

  /**
   * Mvu.parseMessage(message, old_data)：从消息文本解析 `<JSONPatch>` 与
   * `_.set / _.add / _.assign / _.remove` 命令，返回新的 MvuData（不修改 old_data）。
   */
  ST.parseMvuMessage = function (message, oldData, validateStat) {
    var text = typeof message === 'string' ? message
      : (message && typeof message === 'object'
        ? String(message.message != null ? message.message
          : (message.mes != null ? message.mes
            : (message.text != null ? message.text : (message.content || ''))))
        : String(message == null ? '' : message));
    var next = ST.toMvuData(oldData);
    var stat = isPlainObjectClone(next.stat_data);
    var commands = [];
    var patchRe = /<JSONPatch>([\s\S]*?)<\/JSONPatch>/gi;
    var match;
    while ((match = patchRe.exec(text))) {
      try {
        var ops = JSON.parse(match[1]);
        if (Array.isArray(ops)) {
          for (var i = 0; i < ops.length; i += 1) {
            var op = ops[i] || {};
            var opName = String(op.op || '').toLowerCase();
            var parts = normalizeStatPath(op.path);
            if (!parts.length) {continue;}
            commands.push({ name: 'jsonpatch', path: op.path, op: opName });
            if (opName === 'add') {pathSet(stat, parts, op.value, 'add');}
            else if (opName === 'replace') {pathSet(stat, parts, op.value, 'replace');}
            else if (opName === 'remove') {pathRemove(stat, parts);}
          }
        }
      } catch (e) { /* 非法 patch 跳过 */ }
    }
    var names = ['set', 'add', 'assign', 'remove'];
    var calls = [];
    for (var ni = 0; ni < names.length; ni += 1) {
      var found = extractCommandCalls(text, names[ni]);
      for (var ci = 0; ci < found.length; ci += 1) {
        calls.push({ name: names[ni], index: found[ci].index, raw: found[ci].raw });
      }
    }
    calls.sort(function (a, b) { return a.index - b.index; });
    for (var cj = 0; cj < calls.length; cj += 1) {
      var call = calls[cj];
      commands.push({ name: call.name, raw: call.raw });
      stat = applyCommand(stat, call.name, call.raw);
    }
    if (typeof validateStat === 'function') {
      try {
        var validated = validateStat(stat);
        if (ST.isPlainObject(validated)) {stat = validated;}
      } catch (e) { /* 校验失败保留原值（由 validateStat 自己 warn） */ }
    }
    next.stat_data = isPlainObjectClone(stat);
    next.delta_data = ST.isPlainObject(next.delta_data) ? next.delta_data : {};
    next.display_data = ST.isPlainObject(next.display_data) ? next.display_data : {};
    next.initialized_lorebooks = ST.isPlainObject(next.initialized_lorebooks)
      ? next.initialized_lorebooks : {};
    ST._lastParsedCommands = commands;
    return next;
  };

  function isPlainObjectClone(value) {
    return ST.isPlainObject(value) ? clone(value) : {};
  }

  // ---- 世界书 ----

  function keysOf(entry) {
    if (entry && entry.strategy && Array.isArray(entry.strategy.keys)) {return entry.strategy.keys;}
    if (entry && Array.isArray(entry.key)) {return entry.key;}
    if (entry && typeof entry.key === 'string' && entry.key) {return [entry.key];}
    if (entry && Array.isArray(entry.keys)) {return entry.keys;}
    return [];
  }

  ST.worldbookEntryList = function (book) {
    var source = book;
    if (Array.isArray(book)) {source = { entries: book };}
    var entries = source && source.entries;
    var list = [];
    if (Array.isArray(entries)) {
      list = entries.slice();
    } else if (entries && typeof entries === 'object') {
      for (var uid in entries) {
        if (!Object.prototype.hasOwnProperty.call(entries, uid)) {continue;}
        list.push(entries[uid] || {});
      }
    }
    var out = [];
    for (var i = 0; i < list.length; i += 1) {
      var entry = list[i] || {};
      var keys = keysOf(entry);
      var name = entry.name || entry.title || entry.comment || keys[0] ||
        String(entry.uid == null ? i + 1 : entry.uid);
      var enabled = entry.enabled;
      if (typeof enabled !== 'boolean') {enabled = entry.disable !== true;}
      var constant = entry.constant;
      if (typeof constant !== 'boolean') {
        constant = entry.pinned === true || !!(entry.strategy && entry.strategy.type === 'constant');
      }
      var secondary = entry.secondary_keys || entry.keysecondary ||
        (entry.strategy && entry.strategy.keys_secondary && entry.strategy.keys_secondary.keys) || [];
      var logic = entry.selective_logic ||
        (entry.strategy && entry.strategy.keys_secondary && entry.strategy.keys_secondary.logic) ||
        'and_any';
      var position = entry.position;
      var positionType = entry.position_type || 'at_depth';
      var depth = entry.depth;
      var order = entry.order;
      var role = entry.role;
      if (position && typeof position === 'object') {
        positionType = position.type || 'at_depth';
        depth = position.depth;
        order = position.order;
        role = position.role;
      } else if (typeof entry.position === 'string') {
        positionType = entry.position_type ||
          (entry.position === 'depth' ? 'at_depth' : 'before');
      } else if (typeof entry.position === 'number') {
        positionType = ['before', 'after', 'ANTop', 'ANBottom',
          'at_depth', 'EMTop', 'EMBottom', 'outlet'][entry.position] || 'before';
      }
      var item = clone(entry);
      item.uid = Number(entry.uid == null ? i + 1 : entry.uid);
      item.name = String(name);
      item.enabled = enabled;
      item.constant = constant;
      item.keys = keys.map(String);
      item.key = keys.map(String);
      item.keysecondary = secondary.map(String);
      item.strategy = {
        type: entry.strategy && entry.strategy.type
          ? entry.strategy.type
          : (constant ? 'constant' : 'selective'),
        keys: keys.map(String),
        keys_secondary: {
          logic: logic,
          keys: secondary.map(String),
        },
        scan_depth: entry.strategy && entry.strategy.scan_depth != null
          ? entry.strategy.scan_depth
          : (entry.scanDepth != null ? entry.scanDepth : 'same_as_global'),
      };
      item.position = {
        type: positionType,
        role: role === 'user' || role === 'assistant' || role === 'system'
          ? role
          : (entry.role === 1 ? 'user' : entry.role === 2 ? 'assistant' : 'system'),
        depth: Number(depth == null ? 4 : depth),
        order: Number(order == null ? 100 : order),
      };
      item.content = String(entry.content == null ? '' : entry.content);
      item.probability = Number(entry.probability == null ? 100 : entry.probability);
      item.selective_logic = logic;
      item.case_sensitive = entry.case_sensitive === true || entry.caseSensitive === true;
      item.match_whole_words = entry.match_whole_words === true || entry.matchWholeWords === true;
      item.recursion = entry.recursion || {
        prevent_incoming: !!entry.preventRecursion,
        prevent_outgoing: !!entry.excludeRecursion,
        delay_until: entry.delayUntilRecursion === true
          ? null
          : (entry.delayUntilRecursion == null ? null : Number(entry.delayUntilRecursion)),
      };
      item.effect = entry.effect || {
        sticky: entry.sticky == null ? null : Number(entry.sticky),
        cooldown: entry.cooldown == null ? null : Number(entry.cooldown),
        delay: entry.delay == null ? null : Number(entry.delay),
      };
      item.extra = entry.extra || {};
      item.comment = String(entry.comment || item.name);
      item.disable = !item.enabled;
      out.push(item);
    }
    out.sort(function (a, b) { return a.uid - b.uid; });
    return out;
  };

  ST.worldbookFromList = function (list, name) {
    var entries = {};
    var source = Array.isArray(list) ? list : [];
    for (var i = 0; i < source.length; i += 1) {
      var entry = clone(source[i] || {});
      var uid = Number(entry.uid);
      if (!isFinite(uid) || uid < 0) {uid = i + 1;}
      while (entries[uid]) {uid += 1;}
      var keys = keysOf(entry);
      var strategy = entry.strategy || {};
      var position = entry.position && typeof entry.position === 'object' ? entry.position : {};
      var constant = entry.constant;
      if (typeof constant !== 'boolean') {constant = strategy.type === 'constant';}
      var enabled = entry.enabled;
      if (typeof enabled !== 'boolean') {enabled = entry.disable !== true;}
      entries[uid] = {
        uid: uid,
        comment: String(entry.name || entry.title || entry.comment || keys[0] || uid),
        content: String(entry.content == null ? '' : entry.content),
        key: keys.map(String),
        keysecondary: (strategy.keys_secondary && Array.isArray(strategy.keys_secondary.keys)
          ? strategy.keys_secondary.keys
          : (entry.keysecondary || entry.secondary_keys || [])).map(String),
        secondary_keys: (strategy.keys_secondary && Array.isArray(strategy.keys_secondary.keys)
          ? strategy.keys_secondary.keys
          : (entry.secondary_keys || entry.keysecondary || [])).map(String),
        selective_logic: entry.selective_logic ||
          (strategy.keys_secondary && strategy.keys_secondary.logic) || 'and_any',
        case_sensitive: entry.case_sensitive === true || entry.caseSensitive === true,
        match_whole_words: entry.match_whole_words === true || entry.matchWholeWords === true,
        constant: constant,
        disable: !enabled,
        enabled: enabled,
        selective: entry.selective !== false,
        scanDepth: strategy.scan_depth != null ? strategy.scan_depth : (entry.scanDepth == null ? null : entry.scanDepth),
        position: position.type === 'at_depth' ? 0 : 1,
        position_type: entry.position_type || position.type || 'before',
        positionType: entry.position_type || position.type || 'before',
        depth: Number(position.depth == null ? (entry.depth == null ? 4 : entry.depth) : position.depth),
        order: Number(position.order == null ? (entry.order == null ? 100 : entry.order) : position.order),
        role: position.role === 'user' ? 1 : position.role === 'assistant' ? 2 : 0,
        probability: Number(entry.probability == null ? 100 : entry.probability),
        recursion: entry.recursion || {
          prevent_incoming: !!entry.prevent_recursion,
          prevent_outgoing: !!entry.exclude_recursion,
          delay_until: entry.delay_until_recursion == null ? null : Number(entry.delay_until_recursion),
        },
        effect: entry.effect || {
          sticky: entry.sticky == null ? null : Number(entry.sticky),
          cooldown: entry.cooldown == null ? null : Number(entry.cooldown),
          delay: entry.delay == null ? null : Number(entry.delay),
        },
        extra: entry.extra || {},
      };
    }
    return { name: String(name || ''), entries: entries };
  };

  ST.worldbookHostEntries = function (book) {
    var list = ST.worldbookEntryList(book);
    return list.map(function (entry) {
      return {
        // 保留酒馆 uid：卡按 uid 读写条目，行号重排会让回读核对失败
        uid: typeof entry.uid === 'number' && isFinite(entry.uid)
          ? Number(entry.uid)
          : null,
        title: entry.name || entry.comment || String(entry.uid),
        content: entry.content || '',
        pinned: entry.constant === true,
        keys: (entry.strategy && entry.strategy.keys) || entry.key || [],
        position: entry.position && entry.position.type === 'at_depth' ? 'depth' : 'system',
        position_type: entry.position ? entry.position.type :
          (entry.position_type || 'before'),
        depth: entry.position ? entry.position.depth : 4,
        insert_order: entry.position ? entry.position.order : 100,
        role: entry.position ? entry.position.role : 'system',
        probability: entry.probability == null ? 100 : entry.probability,
        // 额外保真字段：后端 LoreEntry 目前会忽略，后续扩展
        enabled: entry.enabled !== false,
        constant: entry.constant === true,
        selective: entry.strategy ? entry.strategy.type !== 'constant' : true,
        keysecondary: entry.keysecondary || [],
        secondary_keys: entry.keysecondary || [],
        selective_logic: entry.selective_logic || 'and_any',
        scanDepth: entry.strategy ? entry.strategy.scan_depth : null,
        case_sensitive: entry.case_sensitive === true,
        match_whole_words: entry.match_whole_words === true,
        sticky: entry.effect ? entry.effect.sticky : null,
        cooldown: entry.effect ? entry.effect.cooldown : null,
        delay: entry.effect ? entry.effect.delay : null,
        prevent_recursion: !!(entry.recursion && entry.recursion.prevent_incoming),
        exclude_recursion: !!(entry.recursion && entry.recursion.prevent_outgoing),
        delay_until_recursion: entry.recursion ? entry.recursion.delay_until : null,
      };
    });
  };

  // ---- 事件常量 ----

  ST.tavernEvents = {
    APP_READY: 'app_ready', EXTRAS_CONNECTED: 'extras_connected', MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_SENT: 'message_sent', MESSAGE_RECEIVED: 'message_received', MESSAGE_EDITED: 'message_edited',
    MESSAGE_DELETED: 'message_deleted', MESSAGE_UPDATED: 'message_updated',
    MESSAGE_FILE_EMBEDDED: 'message_file_embedded', MESSAGE_REASONING_EDITED: 'message_reasoning_edited',
    MESSAGE_REASONING_DELETED: 'message_reasoning_deleted', MESSAGE_SWIPE_DELETED: 'message_swipe_deleted',
    MORE_MESSAGES_LOADED: 'more_messages_loaded', IMPERSONATE_READY: 'impersonate_ready',
    CHAT_CHANGED: 'chat_id_changed', GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
    GENERATION_STARTED: 'generation_started', GENERATION_STOPPED: 'generation_stopped',
    GENERATION_ENDED: 'generation_ended', SD_PROMPT_PROCESSING: 'sd_prompt_processing',
    EXTENSIONS_FIRST_LOAD: 'extensions_first_load', EXTENSION_SETTINGS_LOADED: 'extension_settings_loaded',
    SETTINGS_LOADED: 'settings_loaded', SETTINGS_UPDATED: 'settings_updated',
    MOVABLE_PANELS_RESET: 'movable_panels_reset', SETTINGS_LOADED_BEFORE: 'settings_loaded_before',
    SETTINGS_LOADED_AFTER: 'settings_loaded_after', CHATCOMPLETION_SOURCE_CHANGED: 'chatcompletion_source_changed',
    CHATCOMPLETION_MODEL_CHANGED: 'chatcompletion_model_changed', OAI_PRESET_CHANGED_BEFORE: 'oai_preset_changed_before',
    OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after', OAI_PRESET_EXPORT_READY: 'oai_preset_export_ready',
    OAI_PRESET_IMPORT_READY: 'oai_preset_import_ready', WORLDINFO_SETTINGS_UPDATED: 'worldinfo_settings_updated',
    WORLDINFO_UPDATED: 'worldinfo_updated', CHARACTER_EDITOR_OPENED: 'character_editor_opened',
    CHARACTER_EDITED: 'character_edited', CHARACTER_PAGE_LOADED: 'character_page_loaded',
    USER_MESSAGE_RENDERED: 'user_message_rendered', CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    FORCE_SET_BACKGROUND: 'force_set_background', CHAT_DELETED: 'chat_deleted', CHAT_CREATED: 'chat_created',
    GENERATE_BEFORE_COMBINE_PROMPTS: 'generate_before_combine_prompts',
    GENERATE_AFTER_COMBINE_PROMPTS: 'generate_after_combine_prompts', GENERATE_AFTER_DATA: 'generate_after_data',
    WORLD_INFO_ACTIVATED: 'world_info_activated', TEXT_COMPLETION_SETTINGS_READY: 'text_completion_settings_ready',
    CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
    CHARACTER_FIRST_MESSAGE_SELECTED: 'character_first_message_selected', CHARACTER_DELETED: 'characterDeleted',
    CHARACTER_DUPLICATED: 'character_duplicated', CHARACTER_RENAMED: 'character_renamed',
    CHARACTER_RENAMED_IN_PAST_CHAT: 'character_renamed_in_past_chat',
    SMOOTH_STREAM_TOKEN_RECEIVED: 'stream_token_received', STREAM_TOKEN_RECEIVED: 'stream_token_received',
    STREAM_REASONING_DONE: 'stream_reasoning_done', FILE_ATTACHMENT_DELETED: 'file_attachment_deleted',
    WORLDINFO_FORCE_ACTIVATE: 'worldinfo_force_activate', OPEN_CHARACTER_LIBRARY: 'open_character_library',
    ONLINE_STATUS_CHANGED: 'online_status_changed', IMAGE_SWIPED: 'image_swiped',
    CONNECTION_PROFILE_LOADED: 'connection_profile_loaded', CONNECTION_PROFILE_CREATED: 'connection_profile_created',
    CONNECTION_PROFILE_DELETED: 'connection_profile_deleted', CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
    TOOL_CALLS_PERFORMED: 'tool_calls_performed', TOOL_CALLS_RENDERED: 'tool_calls_rendered',
    CHARACTER_MANAGEMENT_DROPDOWN: 'charManagementDropdown', SECRET_WRITTEN: 'secret_written',
    SECRET_DELETED: 'secret_deleted', SECRET_ROTATED: 'secret_rotated', SECRET_EDITED: 'secret_edited',
    PRESET_CHANGED: 'preset_changed', PRESET_DELETED: 'preset_deleted', PRESET_RENAMED: 'preset_renamed',
    PRESET_RENAMED_BEFORE: 'preset_renamed_before', MAIN_API_CHANGED: 'main_api_changed',
    WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded', WORLDINFO_SCAN_DONE: 'worldinfo_scan_done',
    MEDIA_ATTACHMENT_DELETED: 'media_attachment_deleted'
  };

  ST.iframeEvents = {
    MESSAGE_IFRAME_RENDER_STARTED: 'message_iframe_render_started',
    MESSAGE_IFRAME_RENDER_ENDED: 'message_iframe_render_ended',
    GENERATION_REQUESTED: 'js_generation_requested',
    GENERATION_STARTED: 'js_generation_started',
    STREAM_TOKEN_RECEIVED_FULLY: 'js_stream_token_received_fully',
    STREAM_TOKEN_RECEIVED_INCREMENTALLY: 'js_stream_token_received_incrementally',
    GENERATION_ENDED: 'js_generation_ended'
  };

  // ---- 沙箱 IndexedDB 桩 ----
  // 不透明源 iframe 里 indexedDB.open 会抛 SecurityError。酒馆助手扩展常以
  // “indexedDB 存在”作为启用日志/媒体库的条件（约会大作战小手机），之后整个
  // 流程卡在 rejected promise 上。这里提供进程内实现（open/createObjectStore/
  // transaction/get/put/delete/clear 常用子集），数据只在当前 iframe 生命周期内
  // 有效；扩展刷新后会重新从聊天文件（chat_metadata.variables）回读权威状态。
  ST.installIndexedDbShim = function (win, options) {
    if (!win || !win.indexedDB) {return false;}
    var persist = options && typeof options === 'object' ? options : null;
    var databases = {};
    var loaded = false;
    var saveTimer = null;
    var nextId = 0;
    // 扩展（例如约会大作战手机）会把 journal 当成本机权威存储。进程内实现
    // 刷新即丢，所以允许宿主提供 load/save：把库内容落到 chat_metadata。
    // 首次 open 时才读，避免 shim 初始化早于会话状态初始化。
    function ensureLoaded() {
      if (loaded) {return;}
      loaded = true;
      if (!persist || typeof persist.load !== 'function') {return;}
      try {
        var data = persist.load();
        if (data && typeof data === 'object') {
          var parsed = JSON.parse(JSON.stringify(data));
          for (var dbName in parsed) {
            if (!Object.prototype.hasOwnProperty.call(parsed, dbName)) {continue;}
            var raw = parsed[dbName] && typeof parsed[dbName] === 'object' ? parsed[dbName] : {};
            var db = makeDatabase(String(dbName));
            db.version = Number(raw.version) || 0;
            var stores = raw.stores && typeof raw.stores === 'object' ? raw.stores : {};
            for (var storeName in stores) {
              if (!Object.prototype.hasOwnProperty.call(stores, storeName)) {continue;}
              db.stores[String(storeName)] =
                stores[storeName] && typeof stores[storeName] === 'object' ? stores[storeName] : {};
            }
            databases[String(dbName)] = db;
          }
        }
      } catch (e) { /* ignore */ }
    }
    function scheduleSave() {
      if (!persist || typeof persist.save !== 'function') {return;}
      if (saveTimer) {return;}
      var flush = function () {
        saveTimer = null;
        try {
          var text = JSON.stringify(databases, function (key, value) {
            if (value && typeof value === 'object') {
              if (typeof win.Blob === 'function' && value instanceof win.Blob) {return undefined;}
              if (typeof win.ArrayBuffer === 'function' && value instanceof win.ArrayBuffer) {
                return undefined;
              }
            }
            return value;
          });
          if (text) {persist.save(JSON.parse(text));}
        } catch (e) { /* ignore */ }
      };
      if (typeof win.setTimeout === 'function') {saveTimer = win.setTimeout(flush, 200);}
      else {flush();}
    }
    function defer(fn) {
      if (typeof win.setTimeout === 'function') {win.setTimeout(fn, 0);}
      else {fn();}
    }
    function abortError(message) {
      var err = new Error(message);
      try { err.name = 'UnknownError'; } catch (e) { /* ignore */ }
      return err;
    }
    function newRequest() {
      return {
        result: undefined,
        error: null,
        readyState: 'pending',
        onsuccess: null,
        onerror: null
      };
    }
    function succeed(req, value) {
      req.result = value;
      req.readyState = 'done';
      if (typeof req.onsuccess === 'function') {req.onsuccess({ target: req });}
    }
    function fail(req, err) {
      req.error = err;
      req.readyState = 'done';
      if (typeof req.onerror === 'function') {req.onerror({ target: req });}
    }
    function cloneValue(value) {
      if (value == null || typeof value !== 'object') {return value;}
      if (typeof win.Blob === 'function' && value instanceof win.Blob) {return value;}
      if (typeof win.ArrayBuffer === 'function' && value instanceof win.ArrayBuffer) {
        return value.slice(0);
      }
      try { return JSON.parse(JSON.stringify(value)); } catch (e) { return value; }
    }
    function storeMap(db, name) {
      if (!db.stores[name]) {db.stores[name] = {};}
      return db.stores[name];
    }
    function makeStore(map, queue) {
      function op(run) {
        var req = newRequest();
        queue(function () {
          try { run(req); } catch (e) { fail(req, e); }
        });
        return req;
      }
      return {
        get: function (key) {
          return op(function (req) {
            var k = String(key);
            succeed(req, Object.prototype.hasOwnProperty.call(map, k)
              ? cloneValue(map[k])
              : undefined);
          });
        },
        put: function (value, key) {
          return op(function (req) {
            var k = key == null ? String(++nextId) : String(key);
            map[k] = cloneValue(value);
            scheduleSave();
            succeed(req, k);
          });
        },
        add: function (value, key) {
          return op(function (req) {
            var k = key == null ? String(++nextId) : String(key);
            if (Object.prototype.hasOwnProperty.call(map, k)) {
              fail(req, abortError('Key already exists in the object store.'));
              return;
            }
            map[k] = cloneValue(value);
            scheduleSave();
            succeed(req, k);
          });
        },
        delete: function (key) {
          return op(function (req) {
            // oxlint-disable-next-line typescript/no-dynamic-delete
            delete map[String(key)];
            scheduleSave();
            succeed(req, undefined);
          });
        },
        clear: function () {
          return op(function (req) {
            for (var k in map) {
              if (Object.prototype.hasOwnProperty.call(map, k)) {
                // oxlint-disable-next-line typescript/no-dynamic-delete
                delete map[k];
              }
            }
            scheduleSave();
            succeed(req, undefined);
          });
        }
      };
    }
    function makeTransaction(db) {
      var tx = {
        mode: 'readonly',
        error: null,
        oncomplete: null,
        onabort: null,
        onerror: null
      };
      var tasks = [];
      var running = false;
      var closed = false;
      function drain() {
        if (running || closed) {return;}
        if (!tasks.length) {
          closed = true;
          defer(function () { if (typeof tx.oncomplete === 'function') {tx.oncomplete({ target: tx });} });
          return;
        }
        running = true;
        var task = tasks.shift();
        defer(function () {
          try { task(); } catch (e) { /* ignore */ }
          running = false;
          drain();
        });
      }
      function queue(task) {
        if (closed) {return;}
        tasks.push(task);
        drain();
      }
      tx.abort = function () {
        if (closed) {return;}
        closed = true;
        tx.error = abortError('Transaction aborted.');
        if (typeof tx.onabort === 'function') {tx.onabort({ target: tx });}
      };
      tx.objectStore = function (name) {
        return makeStore(storeMap(db, String(name)), queue);
      };
      return tx;
    }
    function makeDatabase(name) {
      var db = { name: name, version: 0, stores: {}, onversionchange: null };
      db.objectStoreNames = {
        contains: function (storeName) {
          return !!db.stores[String(storeName)];
        },
        item: function (index) {
          var keys = [];
          for (var k in db.stores) {
            if (Object.prototype.hasOwnProperty.call(db.stores, k)) {keys.push(k);}
          }
          return keys[index] || null;
        }
      };
      db.createObjectStore = function (storeName) {
        storeMap(db, String(storeName));
        return {};
      };
      db.transaction = function () {
        return makeTransaction(db);
      };
      db.close = function () {};
      return db;
    }
    var factory = {
      open: function (name, version) {
        ensureLoaded();
        var req = newRequest();
        var dbName = String(name);
        var wanted = Number(version) || 1;
        defer(function () {
          var db = databases[dbName];
          var created = !db;
          if (!db) {db = databases[dbName] = makeDatabase(dbName);}
          var oldVersion = db.version;
          req.result = db;
          if (created || oldVersion < wanted) {
            db.version = wanted;
            if (typeof req.onupgradeneeded === 'function') {
              try {
                req.onupgradeneeded({
                  target: req,
                  oldVersion: oldVersion,
                  newVersion: wanted
                });
              } catch (e) {
                fail(req, e);
                return;
              }
            }
          }
          succeed(req, db);
        });
        return req;
      },
      deleteDatabase: function (name) {
        var req = newRequest();
        defer(function () {
          // oxlint-disable-next-line typescript/no-dynamic-delete
          delete databases[String(name)];
          scheduleSave();
          succeed(req, undefined);
        });
        return req;
      },
      cmp: function (a, b) {
        if (a === b) {return 0;}
        return a < b ? -1 : 1;
      }
    };
    try {
      Object.defineProperty(win, 'indexedDB', { value: factory, configurable: true });
      return true;
    } catch (e) {
      return false;
    }
  };

  globalThis.__FLYAI_ST_CORE__ = ST;
})();
