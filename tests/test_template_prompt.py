"""EJS 提示词侧 prepare/commit 桥：无模板零开销、超时中止、变量校验。"""

import asyncio
import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from flyai.agent.runs import ChatRun
from flyai.schemas import Message
from flyai.template.prompt import (
    PromptTemplateBridge,
    TemplatePromptError,
    cell_id,
)
from flyai.template.store import TemplateVarStore


def _run(coro):
    try:
        return asyncio.get_event_loop().run_until_complete(coro)
    except RuntimeError:
        loop = asyncio.new_event_loop()
        try:
            return loop.run_until_complete(coro)
        finally:
            loop.close()


def _session(messages=None, local=None):
    return SimpleNamespace(
        messages=list(messages or []),
        template_vars={"local": dict(local or {}), "message": {}},
        mvu={"stat_data": {"mp": 2}},
        attributes={},
    )


def _bridge(tmp_path, session, run=None, **kwargs):
    return PromptTemplateBridge(
        run or ChatRun("r1", "u1", "s1"),
        session,
        TemplateVarStore(tmp_path / "template_vars.json"),
        uid="u1",
        history=session.messages,
        **kwargs
    )


def _src(text, role="system"):
    """提示词骨架里来自卡/预设的文本：允许执行 EJS。"""
    return Message(role=role, content=text, template_source=True)


async def _wait_event(run, name, timeout=1.0):
    loop = asyncio.get_event_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        for event, data in run.events:
            if event == name:
                return data
        await asyncio.sleep(0.01)
    raise AssertionError("未收到事件 %s" % name)


def _commit(run, payload, cells, ops=None, version=None, errors=None):
    assert run.resolve_template(payload["prepare_id"], {
        "cells": cells,
        "ops": ops or [],
        "errors": errors or [],
        "context_version": (
            payload["context_version"] if version is None else version
        ),
    })


def test_no_template_emits_nothing(tmp_path):
    session = _session([Message(role="user", content="普通聊天")])
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run)
    messages = [_src("系统")]
    out = _run(bridge.apply(messages))
    assert out == messages
    assert run.events == []


def test_prepare_commit_splices_and_applies_ops(tmp_path):
    session = _session(local={"hp": 1})
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run)
    text = "HP=<%= getvar('hp', {defaults: 3}) %>"
    messages = [_src(text)]

    async def scenario():
        task = asyncio.ensure_future(bridge.apply(messages))
        payload = await _wait_event(run, "template_prepare")
        assert payload["run_id"] == "r1"
        assert payload["context"]["escapeOutput"] is False
        assert payload["context"]["readonly"]["stat_data"] == {"mp": 2}
        assert [c["id"] for c in payload["cells"]] == [cell_id(text)]
        _commit(
            run, payload, {cell_id(text): "HP=4"},
            ops=[{"op": "vars.set", "scope": "local", "path": "hp", "value": 4}],
        )
        return await task

    out = _run(scenario())
    assert out[0].content == "HP=4"
    bridge.finalize()
    assert session.template_vars["local"]["hp"] == 4


def test_phone_mainline_is_exposed_to_ejs(tmp_path):
    session = _session()
    session.attributes = {"author": {"phone_mainline": "【手机往来】十香：在吗"}}
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run)
    text = "<%= await globalThis.DALPhoneMainline.read() %>"

    async def scenario():
        task = asyncio.ensure_future(bridge.apply([_src(text)]))
        payload = await _wait_event(run, "template_prepare")
        assert payload["context"]["phoneMainline"] == "【手机往来】十香：在吗"
        _commit(run, payload, {cell_id(text): "【手机往来】十香：在吗"})
        return await task

    out = _run(scenario())
    assert out[0].content == "【手机往来】十香：在吗"
    bridge.finalize()


def test_global_ops_persist_on_finalize(tmp_path):
    session = _session()
    run = ChatRun("r1", "u1", "s1")
    store = TemplateVarStore(tmp_path / "template_vars.json")
    bridge = PromptTemplateBridge(
        run, session, store, uid="u1", history=session.messages)
    text = "<% setvar('favor', 2, {scope: 'global'}) %>好"
    messages = [_src(text)]

    async def scenario():
        task = asyncio.ensure_future(bridge.apply(messages))
        payload = await _wait_event(run, "template_prepare")
        _commit(run, payload, {cell_id(text): "好"}, ops=[
            {"op": "vars.set", "scope": "global", "path": "stats.favor",
             "value": 2},
        ])
        return await task

    out = _run(scenario())
    assert out[0].content == "好"
    assert store.load() == {}
    bridge.finalize()
    assert store.load()["stats"]["favor"] == 2


def test_timeout_aborts_without_leaking_source(tmp_path):
    session = _session()
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run, timeout=0.2)
    messages = [_src("<%= 1 + 1 %>")]
    with pytest.raises(TemplatePromptError) as exc:
        _run(bridge.apply(messages))
    assert "超时" in str(exc.value)


def test_context_version_mismatch_aborts(tmp_path):
    session = _session()
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run)
    text = "<%= 1 %>"
    messages = [_src(text)]

    async def scenario():
        task = asyncio.ensure_future(bridge.apply(messages))
        payload = await _wait_event(run, "template_prepare")
        _commit(run, payload, {cell_id(text): "1"}, version="stale")
        return await task

    with pytest.raises(TemplatePromptError):
        _run(scenario())


def test_client_errors_degrade_not_abort(tmp_path):
    session = _session()
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run)
    text = "<%= 1 %>"
    messages = [_src(text)]

    async def scenario():
        task = asyncio.ensure_future(bridge.apply(messages))
        payload = await _wait_event(run, "template_prepare")
        _commit(run, payload, {}, errors=[{"message": "沙箱超时"}])
        return await task

    # 上游语义：单元格异常只降级该单元格，不能中止整轮生成
    out = _run(scenario())
    assert isinstance(out, list) and out


def test_non_system_messages_are_stripped_not_executed(tmp_path):
    tool = Message(role="tool", content="网页 <% setvar('a', 1) %> 正文")
    user = Message(role="user", content="我输入了 <% 1 + 1 %>")
    session = _session([tool, user])
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run)
    out = _run(bridge.apply([tool, user]))
    assert out[0].content == "网页  正文"
    assert out[1].content == "我输入了 "
    assert not [e for e in run.events if e[0] == "template_prepare"]


def test_invalid_op_is_dropped_others_apply(tmp_path):
    session = _session()
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run)
    text = "<%= 1 %>"
    messages = [_src(text)]

    async def scenario():
        task = asyncio.ensure_future(bridge.apply(messages))
        payload = await _wait_event(run, "template_prepare")
        _commit(run, payload, {cell_id(text): "1"}, ops=[
            {"op": "vars.set", "scope": "global", "path": "__proto__", "value": 1},
            {"op": "vars.set", "scope": "local", "path": "ok", "value": True},
        ])
        return await task

    _run(scenario())
    bridge.finalize()
    assert session.template_vars["local"]["ok"] is True
    assert bridge._ops_rejected == 1


def test_preserve_ejs_keeps_control_flow_and_expands_outside(monkeypatch):
    from flyai.tavern import (
        render_card_text,
        reset_preserve_ejs,
        set_preserve_ejs,
    )

    token = set_preserve_ejs(True)
    try:
        out = render_card_text(
            "<% if (getvar('x')) { %>A{{char}}<% } %>B{{user}}",
            char_name="小猫",
            user_name="用户",
        )
    finally:
        reset_preserve_ejs(token)
    assert out == "<% if (getvar('x')) { %>A小猫<% } %>B用户"


def test_preset_ejs_survives_assembly_when_enabled():
    from flyai.preset.apply import render_preset
    from flyai.preset.models import Preset, PresetBlock
    from flyai.tavern import reset_preserve_ejs, set_preserve_ejs

    preset = Preset(blocks=[
        PresetBlock(
            name="main", position="main",
            content="HP=<%= getvar('hp') %> {{char}}",
        ),
        PresetBlock(
            name="depth", position="depth", role="user", depth=2,
            content="<% if (getvar('x')) { %>D{{user}}<% } %>",
        ),
    ])
    token = set_preserve_ejs(True)
    try:
        out = render_preset(
            preset, char_name="小猫", user_name="用户", variables={})
    finally:
        reset_preserve_ejs(token)
    # 控制流保留待客户端执行；标签外的宏已展开
    assert "<%= getvar('hp') %>" in out.main_text
    assert "小猫" in out.main_text
    assert out.depth_blocks[0]["content"] == (
        "<% if (getvar('x')) { %>D用户<% } %>")
    assert out.depth_blocks[0]["role"] == "user"


def test_default_still_strips_ejs():
    from flyai.tavern import render_card_text

    out = render_card_text(
        "前 <% if (x) { %>中<% } %> 后", char_name="A", user_name="U")
    assert out == "前 中 后"


def test_post_render_macro_applied(tmp_path):
    session = _session()
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run)
    text = "<%= '状态' %>"
    messages = [_src(text)]

    async def scenario():
        task = asyncio.ensure_future(bridge.apply(
            messages, macro_render=lambda value: value + "·{{name}}"))
        payload = await _wait_event(run, "template_prepare")
        _commit(run, payload, {cell_id(text): "正常"})
        return await task

    out = _run(scenario())
    assert out[0].content == "正常·{{name}}"


def test_template_source_any_role_executes(tmp_path):
    depth_user = Message(
        role="user", content="<%= 2 + 2 %>", template_source=True)
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, _session([depth_user]), run)

    async def scenario():
        task = asyncio.ensure_future(bridge.apply([depth_user]))
        payload = await _wait_event(run, "template_prepare")
        _commit(run, payload, {cell_id(depth_user.content): "4"})
        return await task

    out = _run(scenario())
    assert out[0].content == "4"


def test_duplicate_text_shares_one_cell(tmp_path):
    session = _session()
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run)
    text = "<%= 1 %>"
    messages = [
        _src(text),
        _src(text),
    ]

    async def scenario():
        task = asyncio.ensure_future(bridge.apply(messages))
        payload = await _wait_event(run, "template_prepare")
        assert len(payload["cells"]) == 1
        _commit(run, payload, {cell_id(text): "1"})
        return await task

    out = _run(scenario())
    assert [m.content for m in out] == ["1", "1"]


def test_context_includes_initial_variables_from_card_and_decorator(tmp_path):
    from flyai.lore.models import Character, LoreEntry

    character = Character(
        name="测试卡",
        table=[
            LoreEntry(
                title="[InitialVariables] 初值",
                content="hp: 10\nnested:\n  a: 1\n",
            ),
            LoreEntry(
                title="角色初值",
                content='@@initial_variables\n{"mp": 5, "nested": {"b": 2}}',
            ),
        ],
    )
    session = _session()
    run = ChatRun("r1", "u1", "s1")
    bridge = PromptTemplateBridge(
        run, session, TemplateVarStore(tmp_path / "template_vars.json"),
        uid="u1", history=session.messages, char=character,
    )
    text = "<%= getvar('hp', {scope: 'initial'}) %>"
    messages = [_src(text)]

    async def scenario():
        task = asyncio.ensure_future(bridge.apply(messages))
        payload = await _wait_event(run, "template_prepare")
        context = payload["context"]
        expected = {"hp": 10, "mp": 5, "nested": {"a": 1, "b": 2}}
        assert context["initial"] == expected
        assert context["scopes"]["initial"] == expected
        assert context["last_message_id"] == ""
        assert context["scopes"]["message"] == {}
        # 事件负载必须可 JSON 序列化（断线重放会缓存）
        assert '"hp": 10' in __import__("json").dumps(payload, ensure_ascii=False)
        _commit(run, payload, {cell_id(text): "10"})
        return await task

    out = _run(scenario())
    assert out[0].content == "10"
    kinds = [item["kind"] for item in bridge.parsed_entries()]
    assert kinds == ["initial", "initial"]


def test_context_initial_merges_session_base_and_ignores_broken_entries(tmp_path):
    from flyai.lore.models import Character, LoreEntry

    character = Character(
        name="坏卡",
        table=[
            LoreEntry(title="[InitialVariables]", content="broken: [1, 2"),
            LoreEntry(title="[InitialVariables]", content="good: 1"),
        ],
    )
    session = _session()
    session.template_vars = {
        "local": {}, "message": {}, "initial": {"base": True, "good": 0},
    }
    run = ChatRun("r1", "u1", "s1")
    bridge = PromptTemplateBridge(
        run, session, TemplateVarStore(tmp_path / "template_vars.json"),
        uid="u1", history=session.messages, char=character,
    )
    text = "<%= 1 %>"
    messages = [_src(text)]

    async def scenario():
        task = asyncio.ensure_future(bridge.apply(messages))
        payload = await _wait_event(run, "template_prepare")
        assert payload["context"]["initial"] == {"base": True, "good": 1}
        _commit(run, payload, {cell_id(text): "1"})
        return await task

    out = _run(scenario())
    assert out[0].content == "1"


def test_context_message_scopes_and_last_message_id(tmp_path):
    m1 = Message(role="user", id="m1", content="你好")
    m2 = Message(role="assistant", id="m2", content="在的", template_vars={"aff": 2})
    session = _session([m1, m2])
    session.template_vars = {"local": {}, "message": {"m1": {"mood": "开心"}}}
    run = ChatRun("r1", "u1", "s1")
    bridge = PromptTemplateBridge(
        run, session, TemplateVarStore(tmp_path / "template_vars.json"),
        uid="u1", history=session.messages,
    )
    text = "<%= 1 %>"

    async def scenario():
        task = asyncio.ensure_future(bridge.apply([_src(text)]))
        payload = await _wait_event(run, "template_prepare")
        context = payload["context"]
        assert context["last_message_id"] == "m2"
        assert context["messageId"] == "m2"
        assert context["scopes"]["message"] == {
            "m1": {"mood": "开心"},
            "m2": {"aff": 2},
        }
        _commit(run, payload, {cell_id(text): "1"})
        return await task

    _run(scenario())


def test_context_message_scope_filled_for_last_message_when_session_map_empty(tmp_path):
    m1 = Message(role="user", id="m1", content="你好",
                 template_vars={"aff": 3})
    session = _session([m1])
    session.template_vars = {"local": {}, "message": {}}
    run = ChatRun("r1", "u1", "s1")
    bridge = PromptTemplateBridge(
        run, session, TemplateVarStore(tmp_path / "template_vars.json"),
        uid="u1", history=session.messages,
    )
    text = "<%= 1 %>"

    async def scenario():
        task = asyncio.ensure_future(bridge.apply([_src(text)]))
        payload = await _wait_event(run, "template_prepare")
        context = payload["context"]
        assert context["last_message_id"] == "m1"
        assert context["scopes"]["message"] == {"m1": {"aff": 3}}
        _commit(run, payload, {cell_id(text): "1"})
        return await task

    _run(scenario())


def test_cache_and_initial_ops_are_ignored_and_invalid_rejected(tmp_path):
    session = _session()
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run)
    text = "<%= 1 %>"

    async def scenario():
        task = asyncio.ensure_future(bridge.apply([_src(text)]))
        payload = await _wait_event(run, "template_prepare")
        _commit(run, payload, {cell_id(text): "1"}, ops=[
            {"op": "vars.set", "scope": "initial", "path": "seed", "value": 9},
            {"op": "vars.set", "scope": "cache", "path": "tmp", "value": 1},
            {"op": "vars.set", "scope": "initial", "path": "__proto__", "value": 1},
            {"op": "vars.set", "scope": "cache", "path": "x"},  # 缺 value
            {"op": "vars.set", "scope": "local", "path": "ok", "value": True},
        ])
        return await task

    _run(scenario())
    bridge.finalize()
    assert session.template_vars["local"] == {"ok": True}
    assert bridge._ops_applied == 1
    assert bridge._ops_ignored == 2
    assert bridge._ops_rejected == 2
    assert "initial" not in session.template_vars or "seed" not in session.template_vars["initial"]


def test_finalize_preserves_existing_template_var_keys(tmp_path):
    session = _session()
    session.template_vars = {
        "local": {}, "message": {"m1": {"a": 1}}, "initial": {"seed": 1},
    }
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run)
    text = "<%= 1 %>"

    async def scenario():
        task = asyncio.ensure_future(bridge.apply([_src(text)]))
        payload = await _wait_event(run, "template_prepare")
        _commit(run, payload, {cell_id(text): "1"}, ops=[
            {"op": "vars.set", "scope": "local", "path": "x", "value": 1},
        ])
        return await task

    _run(scenario())
    bridge.finalize()
    assert session.template_vars["initial"] == {"seed": 1}
    assert session.template_vars["message"] == {"m1": {"a": 1}}
    assert session.template_vars["local"] == {"x": 1}


def test_generate_entries_injected_by_mode(tmp_path):
    from flyai.lore.models import Character, LoreEntry

    character = Character(
        name="测试卡",
        table=[
            LoreEntry(title="[GENERATE:BEFORE] 前置", content="PRE"),
            LoreEntry(title="[GENERATE:AFTER] 末尾", content="POST"),
            LoreEntry(title="[GENERATE:1:AFTER] 索引", content="IDX"),
            LoreEntry(title="[GENERATE:REGEX:/foo/i] 正则", content="RX"),
            LoreEntry(title="普通条目", content="NOPE"),
        ],
    )
    session = _session()
    bridge = _bridge(tmp_path, session, char=character, world={})
    messages = [_src("S"), _src("hello foo", role="assistant")]
    out = _run(bridge.apply(messages))
    assert [m.content for m in out] == ["PRE", "S", "RX", "hello foo", "IDX", "POST"]
    # 注入内容视为模板来源，但不得再次触发生成/注入（防递归）
    assert len(out) == 6


def test_generate_condition_skips_when_client_returns_zero(tmp_path):
    from flyai.lore.models import Character, LoreEntry

    character = Character(
        name="条件卡",
        table=[
            LoreEntry(
                title="[GENERATE:BEFORE] 条件",
                content="@@if (getvar('ok', {scope: 'local', defaults: 0}) === 1)\nCOND",
            ),
        ],
    )
    session = _session()
    run = ChatRun("r1", "u1", "s1")
    bridge = _bridge(tmp_path, session, run, char=character, world={})
    messages = [_src("S")]

    async def scenario():
        task = asyncio.ensure_future(bridge.apply(messages))
        payload = await _wait_event(run, "template_prepare")
        ids = {cell["id"]: cell["text"] for cell in payload["cells"]}
        cond_id = next(
            cid for cid, src in ids.items() if "getvar('ok'" in src
        )
        _commit(run, payload, {cond_id: "0"})
        return await task

    out = _run(scenario())
    assert [m.content for m in out] == ["S"]


def test_generate_condition_includes_when_client_returns_one(tmp_path):
    from flyai.lore.models import Character, LoreEntry

    character = Character(
        name="条件卡",
        table=[
            LoreEntry(
                title="[GENERATE:BEFORE] 条件",
                content="@@if (getvar('ok', {scope: 'local', defaults: 0}) === 1)\nCOND",
            ),
        ],
    )
    session = _session()
    run = ChatRun("r2", "u1", "s1")
    bridge = _bridge(tmp_path, session, run, char=character, world={})

    async def scenario():
        task = asyncio.ensure_future(bridge.apply([_src("S")]))
        payload = await _wait_event(run, "template_prepare")
        cond_id = next(
            cell["id"] for cell in payload["cells"]
            if "getvar('ok'" in cell["text"]
        )
        _commit(run, payload, {cond_id: "1"})
        return await task

    out = _run(scenario())
    assert [m.content for m in out] == ["COND", "S"]


def test_inject_pos_role_and_target_index(tmp_path):
    from flyai.lore.models import Character, LoreEntry

    character = Character(
        name="注入卡",
        table=[
            LoreEntry(
                title="注入条",
                content="@INJECT pos=1, role=user\nINJECTED",
            ),
            LoreEntry(
                title="目标注入条",
                content="@INJECT target=assistant, index=-1, at=after, role=user\nTGT",
            ),
        ],
    )
    session = _session()
    bridge = _bridge(tmp_path, session, char=character, world={})
    messages = [_src("S"), _src("A", role="assistant")]
    out = _run(bridge.apply(messages))
    assert [m.content for m in out] == ["INJECTED", "S", "A", "TGT"]
    assert out[0].role == "user"
    assert out[0].template_source is True
    assert out[3].role == "user"


def test_context_includes_char_data_worldbook_and_preset(tmp_path):
    from flyai.lore.models import Character, LoreEntry

    character = Character(
        name="上下文卡",
        intro="这是开场描述",
        background="这是背景场景",
        table=[LoreEntry(title="世界条目", content="设定内容", keys=["关键字"])],
    )
    from flyai.preset.models import Preset, PresetBlock

    preset = Preset(
        name="默认预设",
        params={"temperature": 0.7},
        blocks=[PresetBlock(
            name="主提示", content="你是助手", enabled=True, role="system",
            position="main", depth=0, insert_order=100, identifier="main",
        )],
    )
    session = _session()
    run = ChatRun("r3", "u1", "s1")
    world = SimpleNamespace(name="测试世界", table=character.table)
    bridge = _bridge(
        tmp_path, session, run, char=character, world=world, preset=preset,
    )
    text = "<%= 1 %>"

    async def scenario():
        task = asyncio.ensure_future(bridge.apply([_src(text)]))
        payload = await _wait_event(run, "template_prepare")
        ctx = payload["context"]
        assert ctx["charData"]["description"] == "这是开场描述"
        assert ctx["charData"]["scenario"] == "这是背景场景"
        assert ctx["worldbook"]["entries"][0]["content"] == "设定内容"
        assert ctx["worldbook"]["entries"][0]["keys"] == ["关键字"]
        assert ctx["preset"]["name"] == "默认预设"
        assert ctx["preset"]["blocks"][0]["content"] == "你是助手"
        _commit(run, payload, {cell_id(text): "1"})
        return await task

    _run(scenario())


def test_preprocessing_entry_runs_before_prompt(tmp_path):
    from flyai.lore.models import Character, LoreEntry

    character = Character(
        name="预处理卡",
        table=[
            LoreEntry(
                title="[mvu_plot] 控制器",
                content="@@preprocessing\n<% '控制器输出' %>",
                constant=True,
                position="system",
            ),
        ],
    )
    session = _session()
    run = ChatRun("r3", "u1", "s1")
    bridge = _bridge(tmp_path, session, run, char=character, world={})

    async def scenario():
        task = asyncio.ensure_future(bridge.apply([_src("S")]))
        payload = await _wait_event(run, "template_prepare")
        cells = {cell["id"]: "控制器输出" for cell in payload["cells"]}
        _commit(run, payload, cells)
        return await task

    out = _run(scenario())
    assert [m.content for m in out] == ["S", "控制器输出"]
