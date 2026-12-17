"""提供商（connection）拆分：v1→v2 迁移、修改 Key/地址/名称并热同步模型。"""

import json
import os
import sys
from types import SimpleNamespace

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import pytest
from fastapi import HTTPException

from flyai.api.routes_config import (
    ConnectionPayload,
    ProviderPayload,
    create_provider_connection,
    create_provider_model,
    delete_provider_connection,
    get_config,
    update_provider_connection,
    update_provider_model,
)
from flyai.auth_sessions import AuthSessionStore, LoginRateLimiter
from flyai.config import (
    AppConfig,
    ProviderConfig,
    load_config,
    mask_api_key,
)
from flyai.user import ADMIN_LEVEL, ADMIN_UID


class FakeUserStore:
    def __init__(self):
        self.users = {}

    def add(self, uid, level=0):
        u = SimpleNamespace(id=uid, name=uid, level=level)
        self.users[uid] = u
        return u

    def get_by_id(self, uid):
        return self.users.get(uid)


def _mkstate(tmp_path):
    cfg = AppConfig()
    return SimpleNamespace(
        config=cfg,
        config_path=tmp_path / "config.json",
        user_store=FakeUserStore(),
        _scopes={},
        auth_sessions=AuthSessionStore(),
        login_limiter=LoginRateLimiter(),
        reload_providers=lambda: None,
        reload_tools=lambda: None,
    )


def _req(state, uid=ADMIN_UID):
    token = state.auth_sessions.issue(
        uid, uid, "admin" if uid == ADMIN_UID else "user",
        ADMIN_LEVEL if uid == ADMIN_UID else 0,
    )
    return SimpleNamespace(
        headers={"authorization": "Bearer " + token},
        client=SimpleNamespace(host="127.0.0.1"),
        app=SimpleNamespace(state=SimpleNamespace(flyai=state)),
    )


# ---- 迁移 ----

def test_v1_migration_groups_models_into_connections():
    from flyai.config import _migrate_config_data

    data = {
        "providers": [
            {
                "id": "a", "base_url": "https://gw.example.com/v1", "api_key": "k1",
                "model": "m1", "group": "G", "shared": True, "rate": 2,
            },
            {
                "id": "b", "base_url": "https://gw.example.com/v1", "api_key": "k1",
                "model": "m2", "codex_masquerade": True,
            },
            {
                "id": "c", "base_url": "https://gw.example.com/v1", "api_key": "k2",
                "model": "m3",
            },
        ]
    }
    assert _migrate_config_data(data) is True
    assert data["config_version"] == 2
    conns = data["provider_connections"]
    assert len(conns) == 2
    by_id = {c["id"]: c for c in conns}
    pa, pb, pc = data["providers"]
    assert pa["connection_id"] == pb["connection_id"] != pc["connection_id"]
    conn_a = by_id[pa["connection_id"]]
    assert conn_a["api_key"] == "k1"
    assert conn_a["base_url"] == "https://gw.example.com/v1"
    assert conn_a["codex_masquerade"] is True  # 组内任一为真即真
    for p in data["providers"]:
        for key in ("api_key", "base_url", "type", "codex_masquerade"):
            assert key not in p
    assert pa["group"] == "G" and pa["rate"] == 2 and pa["shared"] is True
    # 幂等
    assert _migrate_config_data(data) is False


def test_load_config_migrates_persists_v2_and_backups(tmp_path):
    path = tmp_path / "config.json"
    path.write_text(json.dumps({
        "providers": [
            {"id": "a", "base_url": "https://gw.example.com/v1",
             "api_key": "k1", "model": "m1"},
            {"id": "b", "base_url": "https://gw.example.com/v1",
             "api_key": "k1", "model": "m2"},
        ]
    }), encoding="utf-8")
    cfg = load_config(path)
    # 内存中凭据已展开，模型可直接使用
    assert all(p.api_key == "k1" for p in cfg.providers)
    assert all(p.base_url == "https://gw.example.com/v1" for p in cfg.providers)
    assert len(cfg.provider_connections) == 1
    assert cfg.providers[0].connection_id == cfg.provider_connections[0].id
    # 旧文件已备份；新文件是 v2 结构，模型不再存凭据
    assert (tmp_path / "config.json.v1.bak").exists()
    raw = json.loads(path.read_text(encoding="utf-8"))
    assert raw["config_version"] == 2
    assert raw["provider_connections"][0]["api_key"] == "k1"
    assert "api_key" not in raw["providers"][0]
    assert "base_url" not in raw["providers"][0]
    # 再次加载保持幂等
    cfg2 = load_config(path)
    assert len(cfg2.provider_connections) == 1
    assert cfg2.providers[0].api_key == "k1"


# ---- 提供商 CRUD ----

def test_update_connection_key_applies_to_all_models(tmp_path):
    state = _mkstate(tmp_path)
    a = create_provider_model(ProviderPayload(
        base_url="https://gw.example.com/v1", api_key="old-key", model="m1",
    ), _req(state))
    b = create_provider_model(ProviderPayload(
        base_url="https://gw.example.com/v1", api_key="old-key", model="m2",
    ), _req(state))
    cid = a["connection_id"]
    assert cid == b["connection_id"]
    assert cid

    # 空串/掩码串保持不变
    update_provider_connection(
        cid, ConnectionPayload(api_key=""), _req(state)
    )
    update_provider_connection(
        cid, ConnectionPayload(api_key=mask_api_key("old-key")), _req(state)
    )
    assert all(p.api_key == "old-key" for p in state.config.providers)

    # 新 Key 覆盖并同步两个模型，持久化到连接层
    out = update_provider_connection(
        cid, ConnectionPayload(api_key="new-key"), _req(state)
    )
    assert out["api_key"] == mask_api_key("new-key")
    assert out["updated"] == 2
    assert all(p.api_key == "new-key" for p in state.config.providers)
    assert state.config.provider_connections[0].api_key == "new-key"
    raw = json.loads(state.config_path.read_text(encoding="utf-8"))
    assert raw["provider_connections"][0]["api_key"] == "new-key"
    assert all("api_key" not in p for p in raw["providers"])


def test_update_connection_name_url_type(tmp_path):
    state = _mkstate(tmp_path)
    created = create_provider_model(ProviderPayload(
        base_url="https://old.example/v1", api_key="k", model="m1",
    ), _req(state))
    cid = created["connection_id"]
    out = update_provider_connection(cid, ConnectionPayload(
        name="我的中转", type="anthropic", base_url="https://new.example/v1",
    ), _req(state))
    assert out["name"] == "我的中转"
    assert out["type"] == "anthropic"
    assert out["base_url"] == "https://new.example/v1"
    p = state.config.providers[0]
    assert p.type == "anthropic"
    assert p.base_url == "https://new.example/v1"
    assert p.connection_id == cid
    # 旧连接未新建
    assert len(state.config.provider_connections) == 1


def test_create_connection_and_attach_model_uses_connection_creds(tmp_path):
    state = _mkstate(tmp_path)
    conn = create_provider_connection(ConnectionPayload(
        name="My GW", type="openai", base_url="https://gw.example/v1",
        api_key="conn-key",
    ), _req(state))
    created = create_provider_model(ProviderPayload(
        connection_id=conn["id"], base_url="https://ignored/v1",
        api_key="ignored-key", model="m1", group="G",
    ), _req(state))
    assert created["connection_id"] == conn["id"]
    p = state.config.providers[0]
    assert p.base_url == "https://gw.example/v1"
    assert p.api_key == "conn-key"
    assert p.group == "G"


def test_update_model_can_move_to_another_connection(tmp_path):
    state = _mkstate(tmp_path)
    c1 = create_provider_connection(ConnectionPayload(
        name="A", base_url="https://a.example/v1", api_key="ka",
    ), _req(state))
    c2 = create_provider_connection(ConnectionPayload(
        name="B", base_url="https://b.example/v1", api_key="kb",
    ), _req(state))
    created = create_provider_model(ProviderPayload(
        connection_id=c1["id"], model="m1",
    ), _req(state))
    moved = update_provider_model(created["id"], ProviderPayload(
        connection_id=c2["id"], model="m1",
    ), _req(state))
    assert moved["connection_id"] == c2["id"]
    p = state.config.providers[0]
    assert p.base_url == "https://b.example/v1"
    assert p.api_key == "kb"


def test_delete_connection_requires_cascade_when_models_exist(tmp_path):
    state = _mkstate(tmp_path)
    conn = create_provider_connection(ConnectionPayload(
        base_url="https://gw.example/v1", api_key="k",
    ), _req(state))
    create_provider_model(ProviderPayload(
        connection_id=conn["id"], model="m1",
    ), _req(state))
    with pytest.raises(HTTPException) as ei:
        delete_provider_connection(conn["id"], _req(state))
    assert ei.value.status_code == 400
    out = delete_provider_connection(conn["id"], _req(state), cascade=True)
    assert out == {"ok": True, "removed": 1}
    assert state.config.providers == []
    assert state.config.provider_connections == []


def test_connection_requires_admin_and_masked_config(tmp_path):
    state = _mkstate(tmp_path)
    conn = create_provider_connection(ConnectionPayload(
        name="GW", base_url="https://gw.example/v1", api_key="secret-key-1234",
    ), _req(state))
    create_provider_model(ProviderPayload(
        connection_id=conn["id"], model="m1", shared=True,
    ), _req(state))

    view = get_config(_req(state))
    assert view["provider_connections"][0]["api_key"] == mask_api_key("secret-key-1234")
    assert view["provider_connections"][0]["model_count"] == 1

    state.user_store.add("u1", level=0)
    user_view = get_config(_req(state, "u1"))
    assert "provider_connections" not in user_view

    with pytest.raises(HTTPException) as ei:
        update_provider_connection(
            conn["id"], ConnectionPayload(api_key="x"), _req(state, "u1")
        )
    assert ei.value.status_code == 403


def test_saving_v2_roundtrip_preserves_config(tmp_path):
    state = _mkstate(tmp_path)
    conn = create_provider_connection(ConnectionPayload(
        name="GW", base_url="https://gw.example/v1", api_key="k1",
    ), _req(state))
    create_provider_model(ProviderPayload(
        connection_id=conn["id"], model="m1", vision=True, rate=1.5,
    ), _req(state))
    cfg = load_config(state.config_path)
    p = cfg.providers[0]
    assert p.connection_id == cfg.provider_connections[0].id
    assert p.api_key == "k1"
    assert p.vision is True and p.rate == 1.5
    assert cfg.provider_connections[0].name == "GW"
