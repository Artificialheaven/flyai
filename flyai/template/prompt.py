"""EJS 提示词侧（方案 B）prepare/commit 桥。

服务端组装完最终请求骨架后，把含 ``<% %>`` 的文本单元格通过当前 ChatRun
的 SSE 流下发给客户端；客户端在 null-origin 沙箱里执行，回传渲染文本与变量
ops。服务端校验后把文本拼回骨架、把 ops 缓冲起来，本次生成成功收尾时才落盘。

约定：
- 只执行提示词骨架中标记了 ``template_source`` 的文本（系统提示词、预设、
  世界书、角色字段、PHI、LIVE_CTX、@depth 块；含 user/assistant 角色的深度块）；
  聊天历史、用户消息、工具结果中的 ``<%`` 只剥离、不执行；
- 客户端只回传 ``cell_id -> 文本``，不接受整段提示词；
- 超时/错误直接中止本次生成，绝不回退成把模板源码发给模型；
- 工具轮复用已渲染单元格；相同文本的多条消息共用同一单元格。
"""

from __future__ import annotations

import copy
import hashlib
import json
import logging
from dataclasses import replace
from typing import Any, Dict, List, Optional, Sequence

from ..schemas import Message
from ..template.markers import (
    collect_entries,
    collect_generate_entries,
    collect_inject_entries,
    collect_preprocessing_entries,
    collect_initial_variables,
)
from ..template.output import contains_template, strip_template_markers
from ..template.vars import TemplateOpError, apply_ops, json_safe

logger = logging.getLogger("flyai.template")

MAX_CELLS = 500
MAX_CELL_INPUT_BYTES = 512 * 1024
MAX_CELL_OUTPUT_BYTES = 64 * 1024
MAX_TOTAL_OUTPUT_BYTES = 512 * 1024
MAX_CHAT_ITEMS = 50
MAX_CHAT_CHAR = 4000
MAX_CHAT_TOTAL = 200 * 1024
DEFAULT_TIMEOUT = 10.0

# 客户端沙箱限额；服务端仍会再次校验，不能只信客户端
DEFAULT_LIMITS = {
    "perCellMs": 250,
    "totalMs": 8000,
    "maxOutput": MAX_CELL_OUTPUT_BYTES,
}


class TemplatePromptError(Exception):
    """提示词侧模板无法完成：调用方中止本次生成并提示重试。"""


def cell_id(text: str) -> str:
    return "p" + hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _truncate(text: Any, limit: int) -> str:
    value = str(text or "")
    if len(value) <= limit:
        return value
    return value[:limit] + "…"


def _deep_merge(base: Dict[str, Any], extra: Dict[str, Any]) -> Dict[str, Any]:
    for key, value in (extra or {}).items():
        cur = base.get(key)
        if isinstance(cur, dict) and isinstance(value, dict):
            _deep_merge(cur, value)
        else:
            base[key] = copy.deepcopy(value)
    return base


def _char_view(character: Any) -> Dict[str, Any]:
    if character is None:
        return {}
    get = lambda name: getattr(character, name, "") or ""  # noqa: E731
    return {
        "name": get("name"),
        "description": _truncate(get("description") or get("intro"), 4000),
        "personality": _truncate(get("personality"), 2000),
        "scenario": _truncate(get("scenario") or get("background"), 2000),
    }


def _user_view(character: Any, fallback: str = "") -> Dict[str, Any]:
    if character is None:
        return {"name": fallback}
    return {
        "name": getattr(character, "name", "") or fallback,
        "description": _truncate(
            getattr(character, "description", "") or getattr(character, "intro", ""),
            2000,
        ),
    }


def _char_data_view(character: Any) -> Dict[str, Any]:
    """getchar/getCharData 使用的角色扩展数据（ST 字段映射）。"""
    view = _char_view(character)
    if not view:
        return {}
    get = lambda name: getattr(character, name, "") or ""  # noqa: E731
    view.update({
        "first_mes": _truncate(get("first_mes"), 2000),
        "mes_example": _truncate(get("mes_example"), 2000),
        "system_prompt": _truncate(get("system_prompt"), 2000),
        "post_history_instructions": _truncate(
            get("post_history_instructions"), 2000
        ),
        "avatar": get("avatar"),
    })
    return view


def _plain_entry(entry: Any) -> Dict[str, Any]:
    if isinstance(entry, dict):
        return dict(entry)
    try:
        if hasattr(entry, "to_dict"):
            data = entry.to_dict()
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    try:
        import dataclasses

        if dataclasses.is_dataclass(entry):
            return dataclasses.asdict(entry)
    except Exception:
        pass
    return {}


def _world_name(world: Any) -> str:
    if world is None:
        return ""
    if isinstance(world, dict):
        return str(world.get("name") or "")
    return str(getattr(world, "name", "") or "")


def _world_view(world: Any, table: Sequence[Any]) -> Optional[Dict[str, Any]]:
    if world is None and not table:
        return None
    name = _world_name(world) or "世界书"
    entries: List[Dict[str, Any]] = []
    used = 0
    for item in table or []:
        data = _plain_entry(item)
        if not data:
            continue
        keys = data.get("keys")
        if not isinstance(keys, list):
            keys = data.get("key") or []
        if isinstance(keys, str):
            keys = [k.strip() for k in keys.replace("，", ",").split(",") if k.strip()]
        content = _truncate(data.get("content"), 4000)
        if used + len(content) > 100 * 1024:
            break
        used += len(content)
        title = data.get("title") or data.get("comment") or ""
        entries.append({
            "uid": data.get("uid"),
            "comment": data.get("comment") or title,
            "title": title,
            "memo": data.get("memo") or title,
            "key": keys,
            "keys": keys,
            "content": content,
            "world": name,
            "order": data.get("insert_order", data.get("order", 100)),
            "position": data.get("position", 0),
            "disable": not bool(data.get("enabled", True)),
        })
    return {"name": name, "entries": entries}


def _preset_view(preset: Any) -> Dict[str, Any]:
    if preset is None:
        return {}
    if isinstance(preset, dict):
        name = preset.get("name") or ""
        blocks = preset.get("blocks") or []
        params = preset.get("params") if isinstance(preset.get("params"), dict) else {}
    else:
        name = getattr(preset, "name", "") or ""
        blocks = getattr(preset, "blocks", None) or []
        params = getattr(preset, "params", None)
        params = params if isinstance(params, dict) else {}
    out_blocks: List[Dict[str, Any]] = []
    used = 0
    for block in blocks:
        data = _plain_entry(block)
        if not data:
            continue
        content = _truncate(data.get("content"), 4000)
        if used + len(content) > 100 * 1024:
            break
        used += len(content)
        out_blocks.append({
            "name": data.get("name") or "",
            "content": content,
            "enabled": bool(data.get("enabled", True)),
            "role": data.get("role") or "system",
            "position": data.get("position") or "main",
            "depth": data.get("depth", 4),
            "insert_order": data.get("insert_order", 100),
            "identifier": data.get("identifier") or "",
        })
    return {"name": name, "blocks": out_blocks, "params": copy.deepcopy(params)}


def _chat_view(history: Sequence[Any]) -> List[Dict[str, Any]]:
    """最近若干条消息的只读视图；总长封顶，避免 prepare 帧过大。"""
    items = list(history or [])[-MAX_CHAT_ITEMS:]
    out: List[Dict[str, Any]] = []
    used = 0
    base = max(0, len(history or []) - len(items))
    for offset, message in enumerate(items):
        text = getattr(message, "content", None) or ""
        text = _truncate(text, MAX_CHAT_CHAR)
        role = getattr(message, "role", "") or ""
        name = getattr(message, "name", "") or ""
        block = {
            # 兼容旧模板的 index/role/name/content
            "index": base + offset,
            "role": role,
            "name": name,
            "content": text,
            # 酒馆消息形状：常见模板读 .mes / .is_user / .extra
            "message_id": base + offset,
            "mes": text,
            "is_user": role == "user",
            "is_system": role == "system",
            "extra": getattr(message, "attributes", None) or {},
            "data": {},
            "is_hidden": bool(getattr(message, "hidden", False)),
            "swipe_id": 0,
        }
        used += len(text)
        if used > MAX_CHAT_TOTAL:
            break
        out.append(block)
    return out


class PromptTemplateBridge:
    """一次聊天运行内的提示词模板会话（每个 run 一个）。"""

    def __init__(
        self,
        run: Any,
        session: Any,
        store: Any,
        *,
        uid: str = "",
        history: Optional[Sequence[Any]] = None,
        char: Any = None,
        user: Any = None,
        group: Optional[Sequence[Any]] = None,
        timeout: float = DEFAULT_TIMEOUT,
        world: Any = None,
        tables: Optional[Sequence[Any]] = None,
        preset: Any = None,
    ):
        self.run = run
        self.session = session
        self.store = store
        self.uid = uid
        self.history = history if history is not None else getattr(
            session, "messages", []
        )
        self.timeout = max(0.2, float(timeout))
        self._char_source = char
        self._world = world
        self._preset = preset
        self._extra_tables = list(tables or [])
        self._initial_cache: Optional[Dict[str, Any]] = None
        self._parsed_entries_cache: Optional[List[Dict[str, Any]]] = None
        self._special_cache: Optional[tuple] = None
        self._generated_once: set = set()
        self._injected_once: set = set()
        self._char = _char_view(char)
        self._char_data = _char_data_view(char)
        self._user = _user_view(user)
        self._group = [
            {"name": getattr(item, "name", "") or ""}
            for item in (group or [])
            if getattr(item, "name", "")
        ]
        session_vars = getattr(session, "template_vars", None)
        self._local = copy.deepcopy(
            (session_vars or {}).get("local")
            if isinstance(session_vars, dict) else {}
        ) or {}
        try:
            self._global = store.load()
        except Exception:  # 存储异常不阻断生成：当作空变量
            logger.exception("读取模板 global 变量失败")
            self._global = {}
        self._rendered: Dict[str, str] = {}
        self._ops_applied = 0
        self._ops_rejected = 0
        self._ops_ignored = 0
        self._dirty_global = False
        self._finalized = False

    # ---------- 上下文 ----------

    def _stat_data(self) -> Dict[str, Any]:
        mvu = getattr(self.session, "mvu", None)
        value = (mvu or {}).get("stat_data") if isinstance(mvu, dict) else None
        return value if isinstance(value, dict) else {}

    @staticmethod
    def _table_of(obj: Any) -> Optional[Sequence[Any]]:
        if obj is None:
            return None
        if isinstance(obj, dict):
            table = obj.get("table")
        else:
            table = getattr(obj, "table", None)
        return table if isinstance(table, (list, tuple)) else None

    def _entry_tables(self) -> List[Sequence[Any]]:
        """收集本次会话可见的角色卡/世界书条目表（只读）。"""
        tables: List[Sequence[Any]] = []
        seen: set = set()
        candidates = [
            self._char_source,
            getattr(self.session, "character_override", None),
            getattr(self.session, "world_override", None),
            self._world,
        ]
        for candidate in candidates:
            table = self._table_of(candidate)
            if not table:
                continue
            key = id(table)
            if key in seen:
                continue
            seen.add(key)
            tables.append(table)
        for extra in self._extra_tables:
            if isinstance(extra, (list, tuple)):
                key = id(extra)
                if key in seen:
                    continue
                seen.add(key)
                tables.append(extra)
        return tables

    def parsed_entries(self) -> List[Dict[str, Any]]:
        """解析角色卡/世界书条目的 ST 标记（返回结构化列表，当前只读）。"""
        if self._parsed_entries_cache is None:
            try:
                self._parsed_entries_cache = collect_entries(self._entry_tables())
            except Exception:  # 解析异常不能阻断生成
                logger.exception("解析模板条目标记失败")
                self._parsed_entries_cache = []
        return copy.deepcopy(self._parsed_entries_cache)

    def special_entries(self) -> tuple:
        """``[GENERATE]``、``@INJECT`` 与 ``@@preprocessing`` 条目。"""
        if self._special_cache is None:
            tables = self._entry_tables()
            try:
                generate = collect_generate_entries(tables)
            except Exception:
                logger.exception("解析 [GENERATE] 条目失败")
                generate = []
            try:
                inject = collect_inject_entries(tables)
            except Exception:
                logger.exception("解析 @INJECT 条目失败")
                inject = []
            try:
                preprocessing = collect_preprocessing_entries(tables)
            except Exception:
                logger.exception("解析 @@preprocessing 条目失败")
                preprocessing = []
            self._special_cache = (generate, inject, preprocessing)
        return self._special_cache

    def initial_variables(self) -> Dict[str, Any]:
        """``initial`` 作用域：会话已有初值 + 角色卡/世界书中的初始变量条目。"""
        if self._initial_cache is not None:
            return copy.deepcopy(self._initial_cache)
        merged: Dict[str, Any] = {}
        try:
            vars_ = getattr(self.session, "template_vars", None)
            base = vars_.get("initial") if isinstance(vars_, dict) else None
            if isinstance(base, dict):
                merged = copy.deepcopy(json_safe(base))
            parsed, errors = collect_initial_variables(self._entry_tables())
            for error in errors:
                logger.warning("模板初始变量条目解析失败（已忽略）：%s", error)
            _deep_merge(merged, parsed)
        except Exception:  # noqa: BLE001 - 未知/异常不阻断生成
            logger.exception("读取模板初始变量失败")
        self._initial_cache = json_safe(merged) or {}
        return copy.deepcopy(self._initial_cache)

    def _message_scopes(self) -> tuple:
        """读取会话/消息级模板变量，返回 (message_scopes, last_message_id)。"""
        session_vars = getattr(self.session, "template_vars", None)
        raw_map = session_vars.get("message") if isinstance(session_vars, dict) else None
        scopes: Dict[str, Any] = {}
        if isinstance(raw_map, dict):
            for key, value in raw_map.items():
                if isinstance(key, str) and isinstance(value, dict):
                    scopes[key] = copy.deepcopy(json_safe(value))
        history = list(self.history or [])
        last = history[-1] if history else None
        last_id = str(getattr(last, "id", "") or "") if last is not None else ""
        for message in history:
            mid = str(getattr(message, "id", "") or "")
            if not mid or mid in scopes:
                continue
            mv = getattr(message, "template_vars", None)
            if isinstance(mv, dict) and mv:
                scopes[mid] = copy.deepcopy(json_safe(mv))
        if last_id and last_id not in scopes:
            mv = getattr(last, "template_vars", None) if last is not None else None
            if isinstance(mv, dict) and (mv or not scopes):
                scopes[last_id] = copy.deepcopy(json_safe(mv))
            elif not scopes:
                scopes[last_id] = {}
        return scopes, last_id

    def _context(self) -> Dict[str, Any]:
        author = (getattr(self.session, "attributes", None) or {}).get("author") or {}
        phone_mainline = author.get("phone_mainline")
        initial = self.initial_variables()
        message_scopes, last_message_id = self._message_scopes()
        world_source = getattr(self.session, "world_override", None) or self._world
        world_table = self._table_of(world_source) or []
        preset = _preset_view(self._preset)
        context = {
            # 深拷贝：事件会缓存在 run 里供断线重放，不能在 apply_ops 时被改掉
            "scopes": {
                "message": message_scopes,
                "local": copy.deepcopy(self._local),
                "global": copy.deepcopy(self._global),
                "initial": copy.deepcopy(initial),
            },
            # 同时提供顶层键，便于按 initial / scopes.initial 两种约定读取
            "initial": copy.deepcopy(initial),
            "last_message_id": last_message_id,
            "messageId": last_message_id,
            "readonly": {"stat_data": copy.deepcopy(self._stat_data())},
            "defaultScope": "local",
            "escapeOutput": False,
            "char": self._char,
            "charData": self._char_data,
            "user": self._user,
            "group": self._group,
            "chat": _chat_view(self.history),
            "worldbook": _world_view(world_source, world_table),
            "preset": preset,
            "presets": [preset] if preset else [],
            # 卡片手机模块通过 DALPhoneMainline.read() 注入主线往来
            "phoneMainline": phone_mainline if isinstance(phone_mainline, str) else "",
        }
        # 保证事件负载可 JSON 序列化（异常值/日期等不会破坏 SSE 缓存）
        return json_safe(context)

    def _version(self) -> str:
        raw = json.dumps(
            {"local": self._local, "global": self._global},
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        )
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]

    # ---------- prepare ----------

    def _collect(self, messages: Sequence[Any]) -> List[Dict[str, Any]]:
        cells: List[Dict[str, Any]] = []
        seen: set = set()
        for message in messages:
            content = getattr(message, "content", None)
            if not isinstance(content, str) or not contains_template(content):
                continue
            # 只执行提示词骨架里由卡/预设/世界书产生的消息（template_source）。
            # 聊天历史、工具结果、用户输入一律只剥离标记：既避免把用户输入
            # 当代码执行，也避免输出侧模板（含 injectPrompt 等）在提示词侧
            # 再执行一次导致生成失败或被二次注入。
            if not getattr(message, "template_source", False):
                continue
            size = len(content.encode("utf-8"))
            if size > MAX_CELL_INPUT_BYTES:
                raise TemplatePromptError("模板单元格过大（超过 512KB）")
            cid = cell_id(content)
            if cid in seen or cid in self._rendered:
                continue
            seen.add(cid)
            if len(cells) >= MAX_CELLS:
                raise TemplatePromptError("模板单元格过多")
            cells.append({
                "id": cid,
                "text": content,
                "role": getattr(message, "role", "") or "",
            })
        return cells

    async def _prepare(
        self,
        cells: List[Dict[str, Any]],
        macro_render: Optional[Any] = None,
    ) -> None:
        prepare_id = hashlib.sha256(
            (getattr(self.run, "id", "") + "|" + "|".join(c["id"] for c in cells)
             + "|" + self._version()).encode("utf-8")
        ).hexdigest()[:24]
        snapshot_global = copy.deepcopy(self._global)
        version = self._version()
        payload = {
            "prepare_id": prepare_id,
            "run_id": getattr(self.run, "id", ""),
            "cells": cells,
            "context": self._context(),
            "limits": dict(DEFAULT_LIMITS),
            "context_version": version,
            "timeout_ms": int(self.timeout * 1000),
        }
        # 先登记等待者再发事件：客户端极快回传时不会因尚未登记而 409
        waiter = self.run.open_template(prepare_id)
        await self.run.emit("template_prepare", payload)
        result = await self.run.wait_template(
            prepare_id, self.timeout, future=waiter
        )
        if result is None:
            raise TemplatePromptError(
                "模板渲染超时（客户端未在 %d 秒内返回），请重试"
                % int(round(self.timeout))
            )

        errors = result.get("errors")
        if isinstance(errors, list) and errors:
            # 上游语义：模板异常只影响该单元格，不能让整轮生成失败。
            # 这里记录告警并继续使用已成功渲染的单元格（失败单元格回退原文）。
            first = errors[0] if isinstance(errors[0], dict) else {}
            detail = _truncate(first.get("message") if isinstance(first, dict) else "", 200)
            logger.warning("EJS 模板单元格渲染失败（已降级继续）：%s", detail or "未知错误")

        if str(result.get("context_version") or "") != version:
            raise TemplatePromptError("模板变量已变化，请重试")

        # 另一会话可能在等待期间改了 global 变量：CAS 失败即中止
        try:
            if self.store.load() != snapshot_global:
                raise TemplatePromptError("模板变量已变化，请重试")
        except TemplatePromptError:
            raise
        except Exception:
            logger.exception("校验模板 global 版本失败")

        returned = result.get("cells")
        if not isinstance(returned, dict):
            raise TemplatePromptError("模板渲染结果格式错误")
        total = 0
        for cell in cells:
            value = returned.get(cell["id"])
            if not isinstance(value, str):
                # 客户端异常/超时导致单元格缺失：降级为空串继续本轮生成，
                # 而不是整轮失败（与上游“模板错误不阻断生成”一致）。
                logger.warning("EJS 单元格 %s 缺少渲染结果，已降级为空串", cell.get("id"))
                value = ""
            # EJS 输出常含 {{char}}/{{random}} 等宏：执行后统一展开
            if macro_render is not None:
                try:
                    value = str(macro_render(value))
                except Exception:
                    logger.exception("模板输出后置宏展开失败")
            # 宁可丢弃残留标记，也不把模板源码发给模型
            value = strip_template_markers(value)
            size = len(value.encode("utf-8"))
            if size > MAX_CELL_OUTPUT_BYTES:
                raise TemplatePromptError("模板单元格输出超过 64KB")
            total += size
            if total > MAX_TOTAL_OUTPUT_BYTES:
                raise TemplatePromptError("模板输出总长超过 512KB")
            self._rendered[cell["id"]] = value

        self._apply_ops(result.get("ops"))
        logger.info(
            "event=template_prepare uid=%s run=%s cells=%s ops=%s rejected=%s",
            hashlib.sha256(str(self.uid).encode("utf-8")).hexdigest()[:12],
            getattr(self.run, "id", ""), len(cells), self._ops_applied,
            self._ops_rejected,
        )

    def _apply_ops(self, ops: Any) -> None:
        if not isinstance(ops, list) or not ops:
            return
        for raw in ops[:500]:
            if not isinstance(raw, dict):
                self._ops_rejected += 1
                continue
            raw_scope = str(raw.get("scope") or "").strip()
            if raw_scope in ("initial", "cache"):
                # initial 只读 / cache 仅渲染期：校验路径与值后忽略，不落盘
                try:
                    apply_ops(
                        [raw],
                        local={},
                        message={},
                        global_vars={},
                        default_scope="local",
                        initial={},
                        cache={},
                    )
                except TemplateOpError:
                    self._ops_rejected += 1
                else:
                    self._ops_ignored += 1
                continue
            # 提示词侧没有单条消息作用域：message 写入并入 local
            item = raw
            if raw_scope == "message":
                item = dict(raw, scope="local")
            try:
                local, _message, gvars = apply_ops(
                    [item],
                    local=self._local,
                    message={},
                    global_vars=self._global,
                    default_scope="local",
                )
            except TemplateOpError:
                # 单条非法只丢弃该条并记审计，不中断生成
                self._ops_rejected += 1
                continue
            self._local = local
            # apply_ops 返回新对象；按 op 的 scope 标记 global 脏
            if str(item.get("scope") or "") == "global":
                self._dirty_global = True
            self._global = gvars
            self._ops_applied += 1

    # ---------- [GENERATE] / @INJECT ----------

    @staticmethod
    def _new_message(role: str, content: str) -> Any:
        return Message(role=role, content=content, template_source=True)

    @staticmethod
    def _entry_key(kind: str, entry: Dict[str, Any]) -> tuple:
        uid = entry.get("uid")
        if uid not in (None, ""):
            return (kind, "uid", str(uid))
        return (
            kind,
            "entry",
            str(entry.get("title") or entry.get("title_plain") or ""),
            entry.get("order"),
            entry.get("mode"),
            entry.get("index"),
        )

    @staticmethod
    def _decorator_names(entry: Dict[str, Any]) -> List[str]:
        names = entry.get("decorators") or []
        out: List[str] = []
        for name in names:
            if isinstance(name, str):
                out.append(name.replace("-", "_"))
            elif isinstance(name, dict):
                value = name.get("name") or ""
                if value:
                    out.append(str(value).replace("-", "_"))
        return out

    def _add_cell(
        self,
        cells: List[Dict[str, Any]],
        seen: set,
        text: str,
        role: str = "system",
    ) -> Optional[str]:
        if not isinstance(text, str) or not contains_template(text):
            return None
        cid = cell_id(text)
        if cid in seen or cid in self._rendered:
            return cid
        if len(text.encode("utf-8")) > MAX_CELL_INPUT_BYTES:
            raise TemplatePromptError("模板单元格过大（超过 512KB）")
        if len(cells) >= MAX_CELLS:
            raise TemplatePromptError("模板单元格过多")
        seen.add(cid)
        cells.append({"id": cid, "text": text, "role": role})
        return cid

    def _prepare_special(
        self,
        cells: List[Dict[str, Any]],
    ) -> List[tuple]:
        """把 [GENERATE]/@INJECT 条目的条件与模板加入本轮单元格。"""
        generate, inject, preprocessing = self.special_entries()
        seen = {c["id"] for c in cells}
        meta: List[tuple] = []
        for kind, entries in (
            ("generate", generate),
            ("inject", inject),
            ("preprocessing", preprocessing),
        ):
            for entry in entries:
                if not entry.get("valid", True):
                    continue
                if "dont_activate" in self._decorator_names(entry):
                    continue
                cond_text = str(entry.get("condition") or "").strip()
                cond_id = None
                if cond_text:
                    cond_src = (
                        "<% if (" + cond_text + ") { %>1<% } else { %>0<% } %>"
                    )
                    cond_id = self._add_cell(cells, seen, cond_src)
                template = str(entry.get("template") or entry.get("content") or "")
                content_id = None
                if contains_template(template):
                    content_id = self._add_cell(cells, seen, template)
                meta.append((kind, entry, content_id, cond_id))
        return meta

    def _entry_content(
        self,
        entry: Dict[str, Any],
        content_id: Optional[str],
        cond_id: Optional[str],
    ) -> Optional[str]:
        if cond_id:
            cond_value = (self._rendered.get(cond_id) or "").strip()
            if cond_value != "1":
                return None
        if content_id is not None:
            if content_id not in self._rendered:
                return None
            return self._rendered[content_id]
        return str(entry.get("template") or entry.get("content") or "")

    @staticmethod
    def _role_of(message: Any) -> str:
        return str(getattr(message, "role", "") or "").lower()

    @staticmethod
    def _regex_for(entry: Dict[str, Any]):
        import re

        data = entry.get("generate")
        data = data if isinstance(data, dict) else {}
        pattern = entry.get("pattern") or data.get("pattern") or ""
        if not pattern:
            return None
        flags_text = str(entry.get("flags") or data.get("flags") or "")
        flags = 0
        if "i" in flags_text or not flags_text:
            flags |= re.IGNORECASE
        if "m" in flags_text:
            flags |= re.MULTILINE
        if "s" in flags_text:
            flags |= re.DOTALL
        try:
            return re.compile(str(pattern), flags)
        except re.error:
            logger.warning("无效的 [GENERATE] 正则：%r", pattern)
            return None

    def _insert_generated(
        self,
        messages: List[Any],
        entries: List[tuple],
    ) -> List[Any]:
        if not entries:
            return messages
        out = list(messages)
        base = list(out)
        prepend: List[str] = []
        append: List[str] = []
        buckets: Dict[int, Dict[str, List[str]]] = {}
        for entry, content in entries:
            key = self._entry_key("generate", entry)
            if key in self._generated_once:
                continue
            mode = str(entry.get("mode") or "after")
            position = str(entry.get("position") or "")
            if mode == "before":
                self._generated_once.add(key)
                prepend.append(content)
                continue
            if mode == "after":
                self._generated_once.add(key)
                append.append(content)
                continue
            side = "after" if position == "after" else "before"
            target = None
            if mode == "index":
                idx = entry.get("index")
                if (
                    not isinstance(idx, int) or isinstance(idx, bool)
                    or idx < 0 or idx >= len(base)
                ):
                    logger.warning(
                        "[GENERATE] index 越界，已丢弃：%r", entry.get("index")
                    )
                    continue
                target = base[idx]
            elif mode == "regex":
                rx = self._regex_for(entry)
                if rx is None:
                    continue
                for message in base:
                    text = getattr(message, "content", "") or ""
                    if isinstance(text, str) and rx.search(text):
                        target = message
                        break
                if target is None:
                    logger.info("[GENERATE] 正则未命中任何消息，已丢弃")
                    continue
            else:
                continue
            self._generated_once.add(key)
            bucket = buckets.setdefault(id(target), {"before": [], "after": []})
            bucket[side].append(content)
        if not prepend and not append and not buckets:
            return out
        msgs: List[Any] = []
        for content in prepend:
            msgs.append(self._new_message("system", content))
        for message in out:
            bucket = buckets.get(id(message))
            if bucket:
                for content in bucket["before"]:
                    msgs.append(self._new_message("system", content))
            msgs.append(message)
            if bucket:
                for content in bucket["after"]:
                    msgs.append(self._new_message("system", content))
        for content in append:
            msgs.append(self._new_message("system", content))
        return msgs

    @staticmethod
    def _inject_regex(entry: Dict[str, Any]):
        import re

        data = entry.get("inject")
        data = data if isinstance(data, dict) else {}
        pattern = data.get("pattern") or data.get("regex") or entry.get("pattern")
        if not pattern:
            return None
        flags_text = str(data.get("regex_flags") or data.get("flags") or "")
        flags = re.IGNORECASE if ("i" in flags_text or not flags_text) else 0
        if "m" in flags_text:
            flags |= re.MULTILINE
        if "s" in flags_text:
            flags |= re.DOTALL
        try:
            return re.compile(str(pattern), flags)
        except re.error:
            logger.warning("无效的 @INJECT 正则：%r", pattern)
            return None

    def _apply_inject(
        self,
        messages: List[Any],
        entries: List[tuple],
    ) -> List[Any]:
        if not entries:
            return messages
        out = list(messages)
        snapshot = list(out)
        points: List[tuple] = []
        total = 0
        seq = 0
        for entry, content in entries:
            key = self._entry_key("inject", entry)
            if key in self._injected_once:
                continue
            data = entry.get("inject")
            data = data if isinstance(data, dict) else {}
            mode = str(data.get("mode") or "")
            at = str(data.get("at") or "before")
            role = str(data.get("role") or "system").lower()
            if role not in ("system", "user", "assistant"):
                role = "system"
            point: Optional[int] = None
            if mode == "pos" or (not mode and data.get("pos") is not None):
                pos = data.get("pos")
                if not isinstance(pos, int) or isinstance(pos, bool):
                    continue
                point = 0 if pos == 0 else (pos - 1 if pos > 0 else len(snapshot) + pos)
                point = max(0, min(len(snapshot), point))
            elif mode == "target" or (not mode and data.get("target")):
                target_role = str(data.get("target") or "system").lower()
                matches = [
                    m for m in snapshot if self._role_of(m) == target_role
                ]
                if not matches:
                    continue
                idx = data.get("index")
                if not isinstance(idx, int) or isinstance(idx, bool):
                    idx = 0
                if idx < 0:
                    idx = len(matches) + idx
                if idx < 0 or idx >= len(matches):
                    continue
                point = snapshot.index(matches[idx]) + (1 if at == "after" else 0)
            elif mode == "regex" or (
                not mode and (data.get("pattern") or data.get("regex"))
            ):
                rx = self._inject_regex(entry)
                if rx is None:
                    continue
                match_index = None
                for index, message in enumerate(snapshot):
                    text = getattr(message, "content", "") or ""
                    if isinstance(text, str) and rx.search(text):
                        match_index = index
                        break
                if match_index is None:
                    continue
                point = match_index + (1 if at == "after" else 0)
            else:
                continue
            size = len(content.encode("utf-8"))
            if total + size > 64 * 1024:
                logger.warning("@INJECT 条目总长超过 64KB，后续条目已忽略")
                break
            total += size
            self._injected_once.add(key)
            points.append((point, int(entry.get("order") or 0), seq, role, content))
            seq += 1
        points.sort(key=lambda item: (item[0], item[1], item[2]), reverse=True)
        for point, _order, _seq, role, content in points:
            index = max(0, min(len(out), point))
            out.insert(index, self._new_message(role, content))
        return out

    # ---------- apply / finalize ----------

    async def apply(
        self,
        messages: List[Any],
        macro_render: Optional[Any] = None,
    ) -> List[Any]:
        """把消息里的模板单元格渲染并拼回；无模板时原样返回。"""
        cells = self._collect(messages)
        meta = self._prepare_special(cells)
        if cells:
            await self._prepare(cells, macro_render)
        out: List[Any] = []
        for message in messages:
            content = getattr(message, "content", None)
            if not isinstance(content, str) or not contains_template(content):
                out.append(message)
                continue
            if not getattr(message, "template_source", False):
                out.append(replace(
                    message, content=strip_template_markers(content)
                ))
                continue
            rendered = self._rendered.get(cell_id(content))
            if rendered is None:
                # 理论上 _prepare 已覆盖；防御性中止，绝不发源码
                raise TemplatePromptError("模板单元格未渲染")
            out.append(replace(message, content=rendered))
        generated: List[tuple] = []
        injected: List[tuple] = []
        preprocessing: List[tuple] = []
        for kind, entry, content_id, cond_id in meta:
            value = self._entry_content(entry, content_id, cond_id)
            if value is None or value == "":
                continue
            if kind == "generate":
                generated.append((entry, value))
            elif kind == "inject":
                injected.append((entry, value))
            else:
                preprocessing.append((entry, value))
        if preprocessing:
            pre: List[Any] = []
            for entry, value in preprocessing:
                role = self._role_of(entry)
                if role not in ("system", "user", "assistant"):
                    role = "system"
                pre.append(self._new_message(role, value))
            # 预处理条目在触发判断前执行：其结果放在系统提示之后、其它消息之前。
            insert_at = 1 if out and getattr(out[0], "role", "") == "system" else 0
            out[insert_at:insert_at] = pre
        out = self._insert_generated(out, generated)
        out = self._apply_inject(out, injected)
        return out

    def finalize(self) -> None:
        """生成成功收尾：变量写入会话内存并由调用方随消息一起落盘。

        失败/取消路径不调用，请求内变量变更自然丢弃。
        """
        if self._finalized:
            return
        self._finalized = True
        if self._ops_applied <= 0:
            return
        current = getattr(self.session, "template_vars", None)
        current = current if isinstance(current, dict) else {}
        merged_vars = dict(current)
        merged_vars["local"] = self._local
        merged_vars["message"] = current.get("message") if isinstance(
            current.get("message"), dict
        ) else {}
        self.session.template_vars = merged_vars
        if self._dirty_global:
            try:
                self.store.save(self._global)
            except Exception:
                # 变量落盘失败不能让已生成的回复丢失
                logger.exception("保存模板 global 变量失败")
