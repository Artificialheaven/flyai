"""EJS 模板变量作用域与 ops 校验：五类 scope、原子性与更多 op 字段。"""

import copy
import os
import sys

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from flyai.template.vars import (
    SCOPES,
    TemplateOpError,
    apply_ops,
    json_safe,
    split_path,
)


def test_scopes_include_initial_and_cache():
    for name in ("message", "local", "global", "initial", "cache"):
        assert name in SCOPES


def test_apply_ops_all_persisted_scopes_and_inc_dec_unset():
    local, message, global_vars = apply_ops(
        [
            {"op": "vars.set", "scope": "local", "path": "a.b", "value": 1},
            {"op": "vars.inc", "scope": "local", "path": "a.b", "delta": 2},
            {"op": "vars.dec", "scope": "message", "path": "hp", "delta": 3},
            {"op": "vars.set", "scope": "global", "path": "g", "value": True},
            {"op": "vars.unset", "scope": "global", "path": "g"},
        ],
        local={}, message={"hp": 10}, global_vars={},
    )
    assert local == {"a": {"b": 3}}
    assert message == {"hp": 7}
    assert global_vars == {}


def test_default_scope_is_message():
    local, message, global_vars = apply_ops(
        [{"op": "vars.set", "path": "x", "value": 1}],
        local={}, message={}, global_vars={},
    )
    assert local == {} and global_vars == {}
    assert message == {"x": 1}


def test_initial_and_cache_scopes_validated_but_not_persisted():
    initial = {"seed": 1}
    cache = {"tmp": 2}
    local, message, global_vars = apply_ops(
        [
            {"op": "vars.set", "scope": "initial", "path": "seed", "value": 9},
            {"op": "vars.set", "scope": "initial", "path": "extra.x", "value": 1},
            {"op": "vars.inc", "scope": "cache", "path": "tmp", "delta": 1},
        ],
        local={"a": 1}, message={}, global_vars={},
        initial=initial, cache=cache,
    )
    assert local == {"a": 1} and message == {} and global_vars == {}
    assert initial == {"seed": 9, "extra": {"x": 1}}
    assert cache == {"tmp": 3}


def test_initial_and_cache_without_target_dict_are_noop_not_error():
    local, message, global_vars = apply_ops(
        [
            {"op": "vars.set", "scope": "initial", "path": "x", "value": 1},
            {"op": "vars.set", "scope": "cache", "path": "y", "value": 2},
        ],
        local={}, message={}, global_vars={},
    )
    assert local == {} and message == {} and global_vars == {}


def test_initial_invalid_op_still_rejected_and_target_untouched():
    initial = {"seed": 1}
    with pytest.raises(TemplateOpError):
        apply_ops(
            [
                {"op": "vars.set", "scope": "initial", "path": "ok", "value": 2},
                {"op": "vars.set", "scope": "initial", "path": "__proto__", "value": 1},
            ],
            local={}, message={}, global_vars={}, initial=initial,
        )
    assert initial == {"seed": 1}


def test_invalid_op_does_not_mutate_existing_variables_atomically():
    local = {"nested": {"v": 1}}
    message = {"m": {"v": 2}}
    global_vars = {"g": {"v": 3}}
    snapshot_local = copy.deepcopy(local)
    snapshot_message = copy.deepcopy(message)
    snapshot_global = copy.deepcopy(global_vars)
    with pytest.raises(TemplateOpError):
        apply_ops(
            [
                {"op": "vars.set", "scope": "local", "path": "nested.v", "value": 99},
                {"op": "vars.set", "scope": "message", "path": "m.v", "value": 99},
                {"op": "vars.set", "scope": "global", "path": "g.v", "value": 99},
                {"op": "vars.set", "scope": "local", "path": "x", "value": float("nan")},
            ],
            local=local, message=message, global_vars=global_vars,
        )
    assert local == snapshot_local
    assert message == snapshot_message
    assert global_vars == snapshot_global


def test_unknown_scope_and_unknown_op_rejected():
    with pytest.raises(TemplateOpError):
        apply_ops(
            [{"op": "vars.set", "scope": "nope", "path": "x", "value": 1}],
            local={}, message={}, global_vars={},
        )
    with pytest.raises(TemplateOpError):
        apply_ops(
            [{"op": "vars.toggle", "path": "x", "value": 1}],
            local={}, message={}, global_vars={},
        )
    with pytest.raises(TemplateOpError):
        apply_ops(
            [{"op": "injectPrompt", "path": "x"}],
            local={}, message={}, global_vars={},
        )


def test_missing_value_and_bad_flags_and_bad_merge_rejected():
    with pytest.raises(TemplateOpError):
        apply_ops(
            [{"op": "vars.set", "path": "x"}],
            local={}, message={}, global_vars={},
        )
    with pytest.raises(TemplateOpError):
        apply_ops(
            [{"op": "vars.set", "path": "x", "value": 1, "flags": "zz"}],
            local={}, message={}, global_vars={},
        )
    with pytest.raises(TemplateOpError):
        apply_ops(
            [{"op": "vars.set", "path": "x", "value": 1, "flags": "nx xx"}],
            local={}, message={}, global_vars={},
        )
    with pytest.raises(TemplateOpError):
        apply_ops(
            [{"op": "vars.merge", "path": "x", "value": [1, 2]}],
            local={}, message={}, global_vars={},
        )


def test_merge_and_dry_run_and_flags():
    local, _message, _g = apply_ops(
        [
            {"op": "vars.set", "path": "obj", "value": {"a": 1, "nested": {"x": 1}}},
            {"op": "vars.set", "path": "obj", "merge": True,
             "value": {"b": 2, "nested": {"y": 2}}},
            {"op": "vars.merge", "path": "other", "value": {"c": 3}},
        ],
        local={}, message={}, global_vars={}, default_scope="local",
    )
    assert local == {
        "obj": {"a": 1, "b": 2, "nested": {"x": 1, "y": 2}},
        "other": {"c": 3},
    }

    local, _message, _g = apply_ops(
        [
            {"op": "vars.set", "path": "a", "value": 1, "flags": "nx"},
            {"op": "vars.set", "path": "a", "value": 2, "flags": "nx"},
            {"op": "vars.set", "path": "missing", "value": 3, "flags": "xx"},
            {"op": "vars.set", "path": "a", "value": 4, "flags": "xx"},
        ],
        local={}, message={}, global_vars={}, default_scope="local",
    )
    assert local == {"a": 4}

    local, _message, _g = apply_ops(
        [{"op": "vars.set", "path": "x", "value": 1, "dryRun": True}],
        local={"y": 1}, message={}, global_vars={}, default_scope="local",
    )
    assert local == {"y": 1}

    # op 别名与逗号分隔 flags
    local, _message, _g = apply_ops(
        [{"type": "set", "path": "x.y", "value": 2, "flags": "nx"}],
        local={}, message={}, global_vars={}, default_scope="local",
    )
    assert local == {"x": {"y": 2}}


def test_split_path_and_json_safe():
    assert split_path("a.b[0].'c'") == ["a", "b", "0", "c"]
    with pytest.raises(TemplateOpError):
        split_path("a..__proto__")
    assert json_safe({"a": (1, 2), 1: float("nan")}) == {"a": [1, 2], "1": None}
