"""Codex 伪装：提供商级开关、全组生效与请求头注入。"""

import asyncio
import os
import sys
from types import SimpleNamespace

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import pytest
from fastapi import HTTPException

from flyai.api.routes_config import (
    CodexMasqueradePayload,
    ProviderPayload,
    create_provider_model,
    set_provider_codex_masquerade,
)
from flyai.auth_sessions import AuthSessionStore, LoginRateLimiter
from flyai.config import AppConfig, ProviderConfig
from flyai.providers.base import (
    CODEX_CLI_VERSION,
    CODEX_ORIGINATOR,
    CODEX_USER_AGENT,
)
from flyai.providers.openai_compat import OpenAICompatProvider
from flyai.schemas import Message
from flyai.user import ADMIN_LEVEL, ADMIN_UID


def _mkstate(tmp_path):
    return SimpleNamespace(
        config=AppConfig(),
        config_path=tmp_path / "config.json",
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


def _make_state(tmp_path):
    state = _mkstate(tmp_path)
    state.auth_sessions = AuthSessionStore()
    state.login_limiter = LoginRateLimiter()
    return state


def test_toggle_applies_to_all_models_of_same_provider(tmp_path):
    state = _make_state(tmp_path)
    a = create_provider_model(ProviderPayload(
        base_url="https://relay.example/v1", api_key="k1", model="gpt-5-codex",
    ), _req(state))
    b = create_provider_model(ProviderPayload(
        base_url="https://relay.example/v1", api_key="k1", model="gpt-5-codex-mini",
    ), _req(state))
    other = create_provider_model(ProviderPayload(
        base_url="https://relay.example/v1", api_key="k2", model="gpt-5-codex",
    ), _req(state))

    out = set_provider_codex_masquerade(
        a["id"], CodexMasqueradePayload(enabled=True), _req(state)
    )
    assert out == {"ok": True, "enabled": True, "updated": 2}
    flags = {p.id: p.codex_masquerade for p in state.config.providers}
    assert flags[a["id"]] is True
    assert flags[b["id"]] is True
    assert flags[other["id"]] is False

    # 新建同提供商模型自动继承开关
    c = create_provider_model(ProviderPayload(
        base_url="https://relay.example/v1", api_key="k1", model="gpt-5",
    ), _req(state))
    assert next(p for p in state.config.providers if p.id == c["id"]).codex_masquerade

    # 关闭时整组一起关
    set_provider_codex_masquerade(
        b["id"], CodexMasqueradePayload(enabled=False), _req(state)
    )
    flags = {p.id: p.codex_masquerade for p in state.config.providers}
    assert not flags[a["id"]] and not flags[b["id"]] and not flags[c["id"]]


def test_toggle_requires_admin(tmp_path):
    state = _make_state(tmp_path)
    created = create_provider_model(ProviderPayload(
        base_url="https://relay.example/v1", api_key="k1", model="m",
    ), _req(state))
    state.user_store = SimpleNamespace(
        get_by_id=lambda uid: SimpleNamespace(id=uid, name=uid, level=0)
    )
    with pytest.raises(HTTPException) as ei:
        set_provider_codex_masquerade(
            created["id"], CodexMasqueradePayload(enabled=True), _req(state, "u2")
        )
    assert ei.value.status_code == 403
    with pytest.raises(HTTPException) as ei:
        set_provider_codex_masquerade(
            "missing", CodexMasqueradePayload(enabled=True), _req(state)
        )
    assert ei.value.status_code == 404


def _seen_headers(codex: bool, **cfg_kw):
    class Probe(OpenAICompatProvider):
        seen = None

        async def _run_stream(self, url, body, headers, stream_options):
            self.seen = headers
            return
            yield  # pragma: no cover

    async def run():
        cfg = ProviderConfig(
            id="c", base_url="https://relay.example/v1", model="gpt-5-codex",
            api_key="sk-test", codex_masquerade=codex, **cfg_kw,
        )
        provider = Probe(cfg)
        try:
            async for _ in provider.stream_chat(
                [Message(role="user", content="hi")], [], session_id="sess-1"
            ):
                pass
        finally:
            await provider.aclose()
        return provider.seen

    return asyncio.run(run())


def test_codex_headers_when_enabled():
    headers = _seen_headers(True)
    assert headers["originator"] == CODEX_ORIGINATOR
    assert headers["User-Agent"] == CODEX_USER_AGENT
    assert headers["User-Agent"].startswith("codex_cli_rs/")
    assert headers["version"] == CODEX_CLI_VERSION
    assert headers["session_id"] == "sess-1"


def test_no_codex_headers_when_disabled():
    headers = _seen_headers(False)
    assert "originator" not in headers
    assert "version" not in headers
    assert not headers.get("User-Agent", "").startswith("codex_cli_rs/")


def test_codex_headers_skipped_for_anthropic():
    headers = _seen_headers(True, type="anthropic")
    assert "originator" not in headers
