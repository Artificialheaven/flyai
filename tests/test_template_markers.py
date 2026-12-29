"""世界书标记 / @@ 装饰器 / @INJECT / InitialVariables 纯函数解析测试。"""

import os
import sys

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from flyai.lore.models import LoreEntry
from flyai.template.markers import (
    MarkerParseError,
    collect_generate_entries,
    collect_inject_entries,
    collect_initial_variables,
    collect_render_entries,
    has_decorator,
    is_initial_variables_title,
    load_initial_variables,
    parse_decorators,
    parse_entry,
    parse_generate_marker,
    parse_initial_variables,
    parse_inject,
    parse_render_marker,
    parse_title_markers,
    strip_title_markers,
    wrap_private,
)


def test_generate_markers_before_after_index_regex():
    before = parse_generate_marker("[GENERATE:BEFORE]开场提示")
    assert before["mode"] == "before" and before["position"] == "before"
    assert before["label"] == "开场提示" and before["valid"] is True

    after = parse_generate_marker("[generate:after]")
    assert after["mode"] == "after" and after["position"] == "after"

    indexed = parse_generate_marker("[GENERATE:2:AFTER]第3条后")
    assert indexed["mode"] == "index" and indexed["index"] == 2
    assert indexed["position"] == "after"
    assert indexed["label"] == "第3条后"

    indexed2 = parse_generate_marker("[GENERATE:BEFORE:0]")
    assert indexed2["mode"] == "index" and indexed2["index"] == 0
    assert indexed2["position"] == "before"

    regex = parse_generate_marker(r"[GENERATE:REGEX:/^User:\s*(.+)$/i]")
    assert regex["mode"] == "regex"
    assert regex["pattern"] == r"^User:\s*(.+)$"
    assert regex["regex"] == regex["pattern"]
    assert regex["flags"] == "i" and regex["case_insensitive"] is True

    plain_regex = parse_generate_marker("[GENERATE:REGEX:hello]")
    assert plain_regex["pattern"] == "hello"

    assert parse_generate_marker("普通标题") is None
    bad = parse_generate_marker("[GENERATE:WHATEVER]")
    assert bad is not None and bad["valid"] is False and bad["mode"] == "unknown"


def test_render_markers():
    before = parse_render_marker("[RENDER:BEFORE]渲染前")
    assert before["mode"] == "before" and before["position"] == "before"
    assert before["label"] == "渲染前"
    after = parse_render_marker("[render:after]")
    assert after["mode"] == "after" and after["position"] == "after"
    indexed = parse_render_marker("[RENDER:1:BEFORE]")
    assert indexed["mode"] == "index" and indexed["index"] == 1
    assert parse_render_marker("普通") is None


def test_initial_variables_title_and_parsing_json_yaml_fence_decorator():
    assert is_initial_variables_title("[InitialVariables] 初始")
    assert is_initial_variables_title("前缀 [initialvariables] 后缀")
    assert not is_initial_variables_title("普通标题")

    assert parse_initial_variables('{"hp": 10, "name": "a"}') == {"hp": 10, "name": "a"}
    assert parse_initial_variables("hp: 10\nname: a\n") == {"hp": 10, "name": "a"}
    assert parse_initial_variables("```yaml\nhp: 5\n```") == {"hp": 5}
    assert parse_initial_variables("@@initial_variables\nhp: 7") == {"hp": 7}
    assert parse_initial_variables("[InitialVariables]\nhp: 9") == {"hp": 9}

    # 安全异常处理：非法内容返回空字典且不抛异常
    assert parse_initial_variables("hp: [1, 2") == {}
    assert parse_initial_variables("- 1\n- 2") == {}
    assert parse_initial_variables("\u0000bad") == {}
    assert parse_initial_variables(123) == {}
    data, error = load_initial_variables("hp: [1, 2")
    assert data == {} and error
    with pytest.raises(MarkerParseError):
        parse_initial_variables("not-an-object", strict=True)


def test_parse_decorators_basic_unknown_args_and_escape():
    content = (
        "@@activate\n"
        "@@generate_before\n"
        "@@if hp > 0 && hp < 100\n"
        "@@unknown_thing foo\n"
        "@@private\n"
        "正文 {{char}}\n"
    )
    parsed = parse_decorators(content)
    names = parsed["names"]
    assert names == ["activate", "generate_before", "if", "private"]
    assert parsed["decorators"][2]["args"] == "hp > 0 && hp < 100"
    assert parsed["condition"] == "hp > 0 && hp < 100"
    assert parsed["dropped"] == ["@@unknown_thing foo"]
    assert parsed["body"] == "正文 {{char}}\n"
    assert parsed["private"] is True
    assert parsed["processed_body"].startswith("<% (() => { %>")
    assert "正文 {{char}}" in parsed["processed_body"]
    assert parsed["processed_body"].endswith("<% })(); %>")

    escaped = parse_decorators("@@@activate\n正文")
    assert escaped["names"] == []
    assert escaped["body"] == "@@activate\n正文"

    stopped = parse_decorators("@@activate\n\n@@generate_after\n正文")
    assert stopped["names"] == ["activate"]
    assert stopped["body"] == "\n@@generate_after\n正文"

    camel = parse_decorators("@@initialVariables\nx: 1")
    assert camel["names"] == ["initial_variables"]

    assert has_decorator(parsed, "activate") is True
    assert has_decorator(parsed, "dont_activate") is False
    assert has_decorator("@@only_preload\n内容", "only_preload") is True
    assert wrap_private("abc") == "<% (() => { %>abc<% })(); %>"


def test_parse_inject_modes_and_invalid():
    assert parse_inject("普通内容") is None

    pos = parse_inject("@INJECT pos=1,role=system\n注入内容")
    assert pos["mode"] == "pos" and pos["pos"] == 1 and pos["role"] == "system"
    assert pos["body"] == "注入内容" and pos["valid"] is True

    target = parse_inject("@INJECT target=user,index=-1,at=after,role=assistant\n内容")
    assert target["mode"] == "target" and target["target"] == "user"
    assert target["index"] == -1 and target["at"] == "after"
    assert target["role"] == "assistant" and target["valid"] is True

    regex = parse_inject('@INJECT regex="^User:.*,带逗号",at=before,role=system\n内容')
    assert regex["mode"] == "regex"
    assert regex["regex"] == "^User:.*,带逗号"
    assert regex["at"] == "before" and regex["valid"] is True

    literal_regex = parse_inject("@INJECT regex=/abc/i,at=before")
    assert literal_regex["regex"] == "abc"
    assert literal_regex["regex_flags"] == "i"
    assert literal_regex["case_insensitive"] is True

    invalid = parse_inject("@INJECT pos=abc,role=bogus\nx")
    assert invalid["valid"] is False
    assert invalid["errors"]

    no_selector = parse_inject("@INJECT role=system\nx")
    assert no_selector["mode"] is None and no_selector["valid"] is False

    # 默认值 / 前导空行
    defaulted = parse_inject("\n\n@INJECT target=system\nbody")
    assert defaulted["at"] == "before" and defaulted["role"] == "system"
    assert defaulted["body"] == "body"


def test_parse_entry_and_collectors():
    entry = LoreEntry(
        title="[GENERATE:1:AFTER]规则",
        content="@@if x\n@@private\n内容A",
        insert_order=5,
        uid=7,
    )
    parsed = parse_entry(entry)
    assert parsed["kind"] == "generate"
    assert parsed["generate"]["index"] == 1
    assert parsed["generate"]["position"] == "after"
    assert parsed["condition"] == "x"
    assert parsed["private"] is True
    assert parsed["processed_body"].startswith("<% (() => { %>")

    init1 = LoreEntry(
        title="[InitialVariables]",
        content="hp: 10\nnested:\n  a: 1",
        insert_order=10,
    )
    init2 = LoreEntry(
        title="role initial",
        content="@@initial_variables\n{\"mp\": 5, \"nested\": {\"b\": 2}}",
        insert_order=20,
    )
    assert parse_entry(init1)["kind"] == "initial"
    assert parse_entry(init2)["kind"] == "initial"
    merged, errors = collect_initial_variables([[init1], [init2]])
    assert errors == []
    assert merged == {"hp": 10, "mp": 5, "nested": {"a": 1, "b": 2}}

    bad_init = LoreEntry(title="[InitialVariables]", content="hp: [1")
    merged, errors = collect_initial_variables([bad_init])
    assert merged == {} and errors

    render_late = LoreEntry(title="[RENDER:AFTER]后", content="后内容", insert_order=20)
    render_early = LoreEntry(title="[RENDER:BEFORE]前", content="前内容", insert_order=10)
    renders = collect_render_entries([render_late, render_early])
    assert [r["position"] for r in renders] == ["before", "after"]
    only_after = collect_render_entries([render_late, render_early], position="after")
    assert len(only_after) == 1 and only_after[0]["content"] == "后内容"

    gen_late = LoreEntry(title="[GENERATE:AFTER]后", content="B", insert_order=20)
    gen_before = LoreEntry(title="[GENERATE:BEFORE]前", content="A", insert_order=10)
    gen_decor = LoreEntry(title="无前缀", content="@@generate_after\nC", insert_order=30)
    gens = collect_generate_entries([gen_late, gen_before, gen_decor])
    assert [g["category"] for g in gens] == ["before", "after", "after"]
    assert [g["content"] for g in gens] == ["A", "B", "C"]

    inject1 = LoreEntry(title="注入1", content="@INJECT pos=2,role=system\nP2", insert_order=30)
    inject2 = LoreEntry(title="注入2", content="@INJECT pos=1,role=system\nP1", insert_order=50)
    inject3 = LoreEntry(title="注入3", content="@INJECT regex=abc,at=before\nR", insert_order=1)
    injects = collect_inject_entries([inject1, inject2, inject3])
    assert [item["title"] for item in injects] == ["注入2", "注入1", "注入3"]
    assert injects[0]["content"] == "P1"


def test_title_marker_helpers_and_invalid_entries_safe():
    assert strip_title_markers("[GENERATE:BEFORE]设定 [RENDER:AFTER] 说明") == "设定 说明"
    plain = strip_title_markers("[GENERATE:BEFORE]设定[InitialVariables]")
    assert plain == "设定"
    markers = parse_title_markers("[GENERATE:AFTER]M")
    assert markers["generate"]["mode"] == "after"
    assert markers["render"] is None and markers["initial_variables"] is False
    assert markers["plain"] == "M"

    # 非字符串 / 异常对象不触发崩溃
    assert parse_entry(None)["kind"] == "normal"
    assert parse_generate_marker(None) is None
    assert parse_render_marker(None) is None
    assert parse_entry("[InitialVariables]", "hp: 1")["initial"] == {"hp": 1}
