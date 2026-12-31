"""MVU 上游兼容语义测试：更新命令、VWD、$meta、数据信封与空状态恢复。"""

from __future__ import annotations

from flyai.lore.models import Character
from flyai.schemas import Message
from flyai.sessions.json_store import session_from_dict, session_to_dict
from flyai.sessions.models import Session, Thread
from flyai.st import mvu


def _card(init_yaml: str = "") -> Character:
    table = []
    if init_yaml:
        table.append({"title": "[InitVar]", "content": init_yaml})
    return Character(name="测试角色", table=table)


# ---- 更新命令解析与应用 ----


def test_parse_message_updates_jsonpatch_and_report():
    old = {"hp": 1, "mp": 2}
    text = (
        "<UpdateVariable><JSONPatch>"
        '[{"op":"replace","path":"/hp","value":9},'
        '{"op":"add","path":"/log","value":"ok"}]'
        "</JSONPatch></UpdateVariable>"
    )
    report = mvu.parse_message_updates(text, old)
    assert old == {"hp": 1, "mp": 2}  # 纯函数不改原对象
    assert report["applied"] == 1
    assert report["warnings"] == []
    assert report["stat_data"] == {"hp": 9, "mp": 2, "log": "ok"}
    assert report["delta_struct"]["hp"] == {
        "old": 1, "new": 9, "reason": "",
    }
    assert report["delta_struct"]["log"] == {
        "old": None, "new": "ok", "reason": "",
    }
    # 上游形态：嵌套树，叶子为 "旧->新 (原因)"（无原因时尾随空格）
    assert report["delta_data"]["hp"] == "1->9 "
    assert report["delta_data"]["log"] == "null->ok "
    assert report["display_data"]["hp"] == "1->9 "
    assert report["display_data"]["mp"] == 2
    assert any(u["path"] == "hp" and u["old"] == 1 and u["new"] == 9
               for u in report["updates"])


def test_mvu_set_with_values_escapes_and_reason():
    old = {"名字": "李四", "属性": {"体力": 10, "标签": []}}
    text = (
        "<UpdateVariable>\n"
        "_.set('stat_data.名字', '张\\'三'); // 改名\n"
        '_.set("stat_data.属性.体力", 10, 12); // 恢复体力\n'
        "_.set('stat_data.属性.标签', [\"a\", \"b\"]) /* 添加标签 */\n"
        "</UpdateVariable>"
    )
    report = mvu.parse_message_updates(text, old)
    assert report["warnings"] == []
    state = report["stat_data"]
    assert state["名字"] == "张'三"
    assert state["属性"]["体力"] == 12
    assert state["属性"]["标签"] == ["a", "b"]
    assert report["delta_struct"]["名字"]["reason"] == "改名"
    assert report["display_data"]["名字"] == "李四->张'三 (改名)"
    assert report["display_data"]["属性"]["体力"] == "10->12 (恢复体力)"
    # 每条命令都带 path/旧值/新值/原因
    by_path = {u["path"]: u for u in report["updates"]}
    assert by_path["属性.体力"]["old"] == 10
    assert by_path["属性.体力"]["new"] == 12
    assert by_path["属性.体力"]["reason"] == "恢复体力"


def test_mvu_set_conditional_mismatch_is_skipped():
    old = {"体力": 10}
    text = (
        "<UpdateVariable>"
        "_.set('stat_data.体力', 99, 0)"
        "</UpdateVariable>"
    )
    report = mvu.parse_message_updates(text, old)
    assert report["warnings"] == []
    assert report["stat_data"] == {"体力": 10}
    assert report["delta_data"] == {}
    # display_data 是 stat_data 的完整克隆（未变更叶子保持原值）
    assert report["display_data"] == {"体力": 10}


def test_mvu_add_numeric_string_and_array():
    old = {"体力": 10, "名字": "零", "物品": ["符纸"], "hp": 3.5}
    text = (
        "<UpdateVariable>\n"
        "_.add('stat_data.体力', 5); // 回复\n"
        "_.add('stat_data.名字', '号')\n"
        "_.add('stat_data.物品', '朱砂')\n"
        "_.add('stat_data.hp', -1.5)\n"
        "</UpdateVariable>"
    )
    report = mvu.parse_message_updates(text, old)
    assert report["warnings"] == []
    assert report["stat_data"] == {
        "体力": 15, "名字": "零号", "物品": ["符纸", "朱砂"], "hp": 2.0,
    }
    assert report["delta_struct"]["体力"]["reason"] == "回复"
    assert report["display_data"]["体力"] == "10->15 (回复)"


def test_mvu_assign_two_and_three_args_and_remove():
    old = {
        "属性": {"体力": 10, "金钱": 5, "临时": 1},
        "物品": ["符纸", "朱砂"],
        "标记": "旧",
    }
    text = (
        "<UpdateVariable>\n"
        "_.assign('stat_data.属性', {体力: 20});\n"
        "_.assign('stat_data.属性', '新增', true);\n"
        "_.assign('stat_data.物品', 1, '铜钱');\n"
        "_.assign('stat_data.新键', [1, null, false]);\n"
        "_.remove('stat_data.属性', '临时');\n"
        "_.remove('stat_data.物品', '符纸');\n"
        "_.remove('stat_data.标记');\n"
        "</UpdateVariable>"
    )
    report = mvu.parse_message_updates(text, old)
    assert report["warnings"] == []
    assert report["stat_data"] == {
        "属性": {"体力": 20, "金钱": 5, "新增": True},
        "物品": ["铜钱"],
        "新键": [1, None, False],
    }
    assert "属性.临时" in report["delta_struct"]
    assert "标记" in report["delta_struct"]
    assert report["delta_data"]["属性"]["临时"] == "1->null "
    assert report["delta_data"]["标记"] == "旧->null "


def test_mvu_remove_list_by_index_and_value():
    old = {"物品": ["符纸", "朱砂", "符纸"], "格子": ["a", "b", "c"]}
    text = (
        "<UpdateVariable>\n"
        "_.remove('stat_data.物品', '符纸');\n"
        "_.remove('stat_data.格子', 1);\n"
        "</UpdateVariable>"
    )
    report = mvu.parse_message_updates(text, old)
    assert report["warnings"] == []
    assert report["stat_data"]["物品"] == ["朱砂"]
    assert report["stat_data"]["格子"] == ["a", "c"]


def test_mvu_path_bracket_and_json_pointer_and_mixed_block():
    old = {"属性": {"体力": 10}, "物品": ["a", "b"]}
    text = (
        "<UpdateVariable>\n"
        '<JSONPatch>[{"op":"add","path":"/属性/精神","value":3}]</JSONPatch>\n'
        "_.set('stat_data[\"物品\"][1]', 'B');\n"
        "_.add('stat_data.属性.体力', 2);\n"
        "</UpdateVariable>"
    )
    report = mvu.parse_message_updates(text, old)
    assert report["warnings"] == []
    assert report["stat_data"] == {
        "属性": {"体力": 12, "精神": 3},
        "物品": ["a", "B"],
    }


def test_mvu_bad_command_discards_block_atomically():
    old = {"a": 1}
    text = (
        "<UpdateVariable>\n"
        "_.set('stat_data.a', 2);\n"
        "_.remove('stat_data.');\n"
        "</UpdateVariable>"
    )
    report = mvu.parse_message_updates(text, old)
    assert report["applied"] == 0
    assert report["warnings"]
    assert report["stat_data"] == {"a": 1}


# ---- VWD 与 strictSet ----


VWD_INIT = """\
stat_data:
  好感度: [10, "初始好感"]
  信任:
    - 5
    - "基础信任"
"""


def test_vwd_set_add_and_explicit_index():
    card = _card(VWD_INIT)
    state, warnings = mvu.build_initial_state(card)
    assert warnings == []
    data = state["stat_data"]
    assert data["好感度"] == [10, "初始好感"]

    # 默认 set 只改索引 0 并保留描述
    report = mvu.parse_message_updates(
        "<UpdateVariable>_.set('stat_data.好感度', 20);"
        "_.set('stat_data.信任', 5, 8);"
        "</UpdateVariable>",
        data, meta=state.get("meta"),
    )
    assert report["warnings"] == []
    assert report["stat_data"]["好感度"] == [20, "初始好感"]
    assert report["stat_data"]["信任"] == [8, "基础信任"]

    # add 只累加索引 0，保留描述
    report = mvu.parse_message_updates(
        "<UpdateVariable>_.add('stat_data.好感度', 5);"
        "</UpdateVariable>",
        report["stat_data"], meta=state.get("meta"),
    )
    assert report["stat_data"]["好感度"] == [25, "初始好感"]

    # 显式 [0] / [1] 直接操作数组元素
    report = mvu.parse_message_updates(
        "<UpdateVariable>_.set('stat_data.好感度[0]', 99);"
        "_.set('stat_data.好感度[1]', '新描述');"
        "</UpdateVariable>",
        report["stat_data"], meta=state.get("meta"),
    )
    assert report["stat_data"]["好感度"] == [99, "新描述"]


def test_vwd_old_value_compare_uses_index_zero():
    data = {"好感度": [10, "描述"]}
    report = mvu.parse_message_updates(
        "<UpdateVariable>_.set('stat_data.好感度', 10, 30);"
        "</UpdateVariable>", data,
    )
    assert report["stat_data"]["好感度"] == [30, "描述"]


def test_strict_set_disables_vwd_unwrap():
    init_yaml = """\
stat_data:
  $meta:
    strictSet: true
  好感度: [10, "初始好感"]
"""
    card = _card(init_yaml)
    state, warnings = mvu.build_initial_state(card)
    assert warnings == []
    assert state["meta"]["strictSet"] is True
    assert "$meta" not in state["stat_data"]
    report = mvu.parse_message_updates(
        "<UpdateVariable>_.set('stat_data.好感度', 20);"
        "</UpdateVariable>",
        state["stat_data"], meta=state.get("meta"),
    )
    # strictSet：普通赋值，整个数组被替换
    assert report["stat_data"]["好感度"] == 20


def test_strict_set_top_level_meta_also_supported():
    init_yaml = """\
$meta:
  strictSet: true
stat_data:
  好感度: [10, "初始好感"]
"""
    state, _ = mvu.build_initial_state(_card(init_yaml))
    assert state["meta"]["strictSet"] is True
    report = mvu.parse_message_updates(
        "<UpdateVariable>_.set('stat_data.好感度', 20);"
        "</UpdateVariable>",
        state["stat_data"], meta=state.get("meta"),
    )
    assert report["stat_data"]["好感度"] == 20


# ---- $meta / $__META_EXTENSIBLE__$ ----


META_INIT = """\
stat_data:
  $meta:
    extensible: false
    recursiveExtensible: true
  角色:
    $meta:
      extensible: true
      required: [生命]
    生命: 10
    名字: 甲
  物品:
    - $__META_EXTENSIBLE__$: true
    - 符纸
  固定列表: [一, 二]
  可扩展对象:
    $meta:
      extensible: true
    已有: 1
"""


def test_meta_is_stripped_and_recorded():
    state, warnings = mvu.load_init_var(
        [{"title": "[InitVar]", "content": META_INIT}]
    )
    assert warnings == []
    dumped = str(state)
    assert "$meta" not in dumped
    assert "$__META_EXTENSIBLE__$" not in dumped
    assert state["角色"] == {"生命": 10, "名字": "甲"}
    assert state["物品"] == ["符纸"]
    assert state["固定列表"] == ["一", "二"]

    built, _ = mvu.build_initial_state(_card(META_INIT))
    assert built["meta"]["paths"]
    assert built["stat_data"] == state


def test_meta_protection_for_assign_and_remove():
    state, _ = mvu.build_initial_state(_card(META_INIT))
    meta = state["meta"]
    base = state["stat_data"]

    # 根对象不可扩展：新增顶层键被拒绝
    report = mvu.parse_message_updates(
        "<UpdateVariable>_.assign('stat_data.新键', 1);"
        "</UpdateVariable>", base, meta=meta,
    )
    # 单条命令校验失败只跳过该命令（上游语义），保留其它命令
    assert report["applied"] == 1 and report["warnings"]
    assert "新键" not in report["stat_data"]

    # 角色对象可扩展：新增键允许
    report = mvu.parse_message_updates(
        "<UpdateVariable>_.assign('stat_data.角色', '称号', '勇者');"
        "</UpdateVariable>", base, meta=meta,
    )
    assert report["warnings"] == []
    assert report["stat_data"]["角色"]["称号"] == "勇者"

    # required 键不可删除
    report = mvu.parse_message_updates(
        "<UpdateVariable>_.remove('stat_data.角色', '生命');"
        "</UpdateVariable>", base, meta=meta,
    )
    assert report["applied"] == 1 and report["warnings"]
    assert report["stat_data"]["角色"]["生命"] == 10

    # 非 required 键可删除
    report = mvu.parse_message_updates(
        "<UpdateVariable>_.remove('stat_data.角色', '名字');"
        "</UpdateVariable>", base, meta=meta,
    )
    assert report["warnings"] == []
    assert "名字" not in report["stat_data"]["角色"]

    # 未声明 $__META_EXTENSIBLE__$ 的数组（继承 recursiveExtensible=false）禁止增删
    for cmd in (
        "_.assign('stat_data.固定列表', '-', '三');",
        "_.remove('stat_data.固定列表', 0);",
    ):
        report = mvu.parse_message_updates(
            "<UpdateVariable>%s</UpdateVariable>" % cmd, base, meta=meta,
        )
        assert report["applied"] == 1 and report["warnings"]
        assert report["stat_data"]["固定列表"] == ["一", "二"]

    # 声明了 $__META_EXTENSIBLE__$ 的数组可增删
    report = mvu.parse_message_updates(
        "<UpdateVariable>_.assign('stat_data.物品', '-', '朱砂');"
        "_.remove('stat_data.物品', 0);</UpdateVariable>",
        base, meta=meta,
    )
    assert report["warnings"] == []
    assert report["stat_data"]["物品"] == ["朱砂"]

    # 对象级 extensible=true 允许新增
    report = mvu.parse_message_updates(
        "<UpdateVariable>_.assign('stat_data.可扩展对象', '新键', 2);"
        "</UpdateVariable>", base, meta=meta,
    )
    assert report["warnings"] == []
    assert report["stat_data"]["可扩展对象"]["新键"] == 2


def test_meta_load_merges_multiple_entries_and_inline():
    table = [{
        "title": "[InitVar]",
        "content": "stat_data:\n  $meta:\n    strictSet: true\n  a: 1\n",
    }]
    first_mes = "<InitVar>\nstat_data:\n  b: 2\n</InitVar>"
    state, warnings, meta = mvu.load_init_var_meta(table, first_mes)
    assert warnings == []
    assert state == {"a": 1, "b": 2}
    assert meta["strictSet"] is True


# ---- 数据信封：display/delta/initialized_lorebooks 与序列化 ----


def test_build_initial_state_has_envelope_fields():
    state, _ = mvu.build_initial_state(_card(VWD_INIT))
    assert state["display_data"] == {}
    assert state["delta_data"] == {}
    assert state["initialized_lorebooks"] == {"测试角色": []}
    assert "meta" in state


def test_message_envelope_roundtrip_and_old_data():
    msg = Message(
        role="assistant", content="hi",
        stat_data={"hp": 1}, display_data={"hp": "2->1"},
        delta_data={"hp": {"old": 2, "new": 1, "reason": ""}},
        initialized_lorebooks={"book": True},
    )
    restored = Message.from_dict(msg.to_dict())
    assert restored.stat_data == {"hp": 1}
    assert restored.display_data == {"hp": "2->1"}
    assert restored.delta_data == {"hp": {"old": 2, "new": 1, "reason": ""}}
    assert restored.initialized_lorebooks == {"book": True}

    # 旧数据没有这些字段：安全反序列化为 None，且往返幂等
    old = Message.from_dict({"role": "assistant", "content": "x", "stat_data": {"hp": 3}})
    assert old.display_data is None
    assert old.delta_data is None
    assert old.initialized_lorebooks is None
    assert Message.from_dict(old.to_dict()).stat_data == {"hp": 3}


def test_session_roundtrip_persists_mvu_envelope():
    s = Session()
    mvu.ensure_session_state(s, _card(META_INIT))
    t = Thread(kind="dm")
    msg = Message(
        role="assistant",
        content=(
            "<UpdateVariable>_.add('stat_data.可扩展对象.已有', 2); // 升级"
            "</UpdateVariable>"
        ),
    )
    t.messages.append(msg)
    s.threads = [t]
    report = mvu.record_message_update(s.mvu, msg)
    assert report["delta_struct"]["可扩展对象.已有"]["old"] == 1
    mvu.finalize_round_delta(s.mvu, [report])

    assert msg.stat_data["可扩展对象"]["已有"] == 3
    assert msg.delta_data["可扩展对象"]["已有"] == "1->3 (升级)"
    assert msg.display_data["可扩展对象"]["已有"] == "1->3 (升级)"
    assert msg.initialized_lorebooks == {"测试角色": []}
    assert s.mvu["display_data"]["可扩展对象"]["已有"] == "1->3 (升级)"
    assert s.mvu["delta_data"]["可扩展对象"]["已有"] == "1->3 (升级)"
    assert s.mvu["initialized_lorebooks"] == {"测试角色": []}

    raw = session_to_dict(s)
    restored = session_from_dict(raw)
    assert restored.mvu["stat_data"]["可扩展对象"]["已有"] == 3
    assert restored.mvu["display_data"] == s.mvu["display_data"]
    assert restored.mvu["delta_data"] == s.mvu["delta_data"]
    assert restored.mvu["initialized_lorebooks"] == {"测试角色": []}
    restored_msg = restored.threads[0].messages[0]
    assert restored_msg.display_data == msg.display_data
    assert restored_msg.delta_data == msg.delta_data
    assert restored_msg.initialized_lorebooks == {"测试角色": []}


def test_session_dict_api_exposes_mvu_envelope():
    from flyai.api.routes_session import _session_dict

    s = Session()
    mvu.ensure_session_state(s, _card(VWD_INIT))
    s.mvu["display_data"] = {"好感度": "10->20"}
    s.mvu["delta_data"] = {
        "好感度": {"old": 10, "new": 20, "reason": ""},
    }
    s.mvu["initialized_lorebooks"] = {"world": True}
    d = _session_dict(s)
    assert d["mvu"]["enabled"] is True
    assert d["mvu"]["stat_data"]["好感度"] == [10, "初始好感"]
    assert d["mvu"]["display_data"] == {"好感度": "10->20"}
    assert d["mvu"]["delta_data"]["好感度"]["new"] == 20
    assert d["mvu"]["initialized_lorebooks"] == {"world": True}


# ---- 初始化与空状态恢复 ----


def test_ensure_session_state_restores_initial_when_stat_data_empty():
    card = _card(VWD_INIT)
    s = Session()
    assert mvu.ensure_session_state(s, card) is True
    assert s.mvu["stat_data"]
    s.mvu["stat_data"] = {}
    assert mvu.ensure_session_state(s, card) is True
    assert s.mvu["stat_data"] == s.mvu["initial"]
    assert mvu.ensure_session_state(s, card) is False


def test_recompute_state_ignores_empty_message_snapshot():
    card = _card(VWD_INIT)
    s = Session()
    mvu.ensure_session_state(s, card)
    s.mvu["stat_data"] = {"好感度": [20, "初始好感"]}
    empty = Message(role="assistant", content="", stat_data={})
    assert mvu.recompute_state(s, [empty]) is True
    assert s.mvu["stat_data"] == s.mvu["initial"]
    # 真实快照仍生效，并恢复消息携带的显示/变化数据
    good = Message(
        role="assistant", content="",
        stat_data={"好感度": [30, "初始好感"]},
        display_data={"好感度": "10->30"},
        delta_data={"好感度": {"old": 10, "new": 30, "reason": ""}},
        initialized_lorebooks={"lb": 1},
    )
    assert mvu.recompute_state(s, [empty, good]) is True
    assert s.mvu["stat_data"] == {"好感度": [30, "初始好感"]}
    assert s.mvu["display_data"] == {"好感度": "10->30"}
    assert s.mvu["delta_data"]["好感度"]["new"] == 30
    assert s.mvu["initialized_lorebooks"] == {"lb": 1}


def test_recompute_state_fallback_initial_without_messages():
    card = _card(VWD_INIT)
    s = Session()
    mvu.ensure_session_state(s, card)
    s.mvu["stat_data"] = {"different": 1}
    s.mvu["display_data"] = {"different": "0->1"}
    assert mvu.recompute_state(s, []) is True
    assert s.mvu["stat_data"] == s.mvu["initial"]
    assert s.mvu["display_data"] == {}
    assert s.mvu["delta_data"] == {}
    assert mvu.recompute_state(s, []) is False


def test_sync_session_state_normalizes_old_mvu_state(tmp_path):
    card = _card(VWD_INIT)
    s = Session(character_id=card.id)
    # 模拟旧版本落盘：只有 enabled/initialized/char_id/initial/stat_data
    s.mvu = {
        "enabled": True,
        "initialized": True,
        "char_id": card.id,
        "initial": {"好感度": [10, "初始好感"]},
        "stat_data": {"好感度": [10, "初始好感"]},
    }

    class _Lore:
        def get_character(self, cid):
            return card

        def get_world(self, wid):
            return None

    assert mvu.sync_session_state(s, _Lore()) is True
    for key in ("display_data", "delta_data", "initialized_lorebooks"):
        assert isinstance(s.mvu[key], dict)
    assert isinstance(s.mvu["meta"], dict)
    assert mvu.sync_session_state(s, _Lore()) is False


def test_mvu_command_aliases_and_assign_shape_errors():
    old = {"items": ["a"], "stats": {"hp": 1}, "scalar": 3}
    text = (
        "<UpdateVariable>\n"
        "_.insert('stat_data.items', 'b');\n"
        "_.unset('stat_data.stats.hp');\n"
        "_.delete('stat_data.scalar');\n"
        "_.assign('stat_data.stats', 42);\n"
        "</UpdateVariable>"
    )
    report = mvu.parse_message_updates(text, old)
    assert report["stat_data"] == {"items": ["a", "b"], "stats": {}}
    assert report["warnings"] == ["命令已跳过：assign 合并值必须是对象"]
    assert [record["type"] for record in report["commands"]] == [
        "insert", "delete", "delete", "insert",
    ]
