"""华为 DevEco 提供商：协议归一化、模型目录与账号存储（不联网）。"""

import asyncio
import json
import os
import sys
import time

import httpx

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from flyai.config import ProviderConfig
from flyai.providers import deveco


def test_normalize_developer_and_max_tokens():
    body = {
        "model": "GLM-5.3",
        "messages": [{"role": "developer", "content": "sys"}],
        "max_completion_tokens": 999999,
    }
    out, model, changed = deveco.normalize_chat_request(
        body, {"limit": {"output": 32000}}, None
    )
    assert changed is True
    assert model == "GLM-5.3"
    assert out["messages"][0]["role"] == "system"
    assert "max_completion_tokens" not in out
    assert out["max_tokens"] == 32000


def test_normalize_tool_choice_narrows_tools():
    tools = [
        {"type": "function", "function": {"name": "a", "parameters": {}}},
        {"type": "function", "function": {"name": "b", "parameters": {}}},
    ]
    body = {
        "model": "GLM-5.3",
        "messages": [],
        "tools": tools,
        "tool_choice": {"type": "function", "function": {"name": "b"}},
    }
    out, _, _ = deveco.normalize_chat_request(body, {"limit": {}}, None)
    assert out["tool_choice"] == "required"
    assert [t["function"]["name"] for t in out["tools"]] == ["b"]


def test_normalize_reasoning_injects_thinking_and_level():
    info = {
        "reasoning": True,
        "variants": {"low": {}, "high": {}, "max": {}},
        "options": {"reasoningEffort": "high"},
        "limit": {"output": 1000},
    }
    out, _, _ = deveco.normalize_chat_request(
        {"model": "GLM-5.3", "messages": []}, info, None
    )
    assert out["thinking"] == {"type": "enabled"}
    assert out["reasoning_effort"] == "high"
    assert out["chat_template_kwargs"]["enable_thinking"] is True
    # 未声明档位吸附到最近的已知档位
    out2, _, _ = deveco.normalize_chat_request(
        {"model": "GLM-5.3", "messages": [], "reasoning_effort": "minimal"}, info, None
    )
    assert out2["reasoning_effort"] == "low"


def test_normalize_strips_inline_think_history():
    body = {
        "model": "GLM-5.3",
        "messages": [
            {"role": "assistant", "content": "思考</think>\n最终答案"},
            {"role": "user", "content": "</think> 保留"},
        ],
    }
    out, _, _ = deveco.normalize_chat_request(body, {}, None)
    assert out["messages"][0]["content"] == "最终答案"
    assert out["messages"][1]["content"] == "</think> 保留"


def test_vision_routing_current_turn_and_history():
    body = {
        "model": "GLM-5.3",
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "old"},
                    {"type": "image_url", "image_url": {"url": "data:x"}},
                ],
            },
            {"role": "assistant", "content": "ok"},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "now"},
                    {"type": "image_url", "image_url": {"url": "data:y"}},
                ],
            },
        ],
        "tools": [{"type": "function", "function": {"name": "a"}}],
    }
    out, upstream, changed = deveco.normalize_chat_request(
        body, {"modalities": {"input": ["text"]}}, "VL-1"
    )
    assert changed is True
    assert upstream == "VL-1"
    assert out["model"] == "VL-1"
    assert "tools" not in out

    history_only = {
        "model": "GLM-5.3",
        "messages": [
            body["messages"][0],
            {"role": "assistant", "content": "ok"},
            {"role": "user", "content": "no image now"},
        ],
    }
    out2, upstream2, _ = deveco.normalize_chat_request(
        history_only, {"modalities": {"input": ["text"]}}, "VL-1"
    )
    assert upstream2 == "GLM-5.3"
    assert out2["messages"][0]["content"][1] == {"type": "text", "text": "[图片]"}


def test_parse_model_config_blacklist_and_vision():
    body = {
        "code": 200,
        "body": {
            "inner_models": [
                {
                    "group_name_cn": "GLM",
                    "task_default_model_map": {
                        "blacklist": "VL-1",
                        "ui_verification": "VL-1",
                    },
                    "model_configs": [
                        {
                            "model_id": "GLM-5.3",
                            "thinking_mode": "on",
                            "tool_call_mode": "tool_calls",
                            "input_modalities": ["text"],
                            "context_window": 170000,
                            "output": 32000,
                            "reasoning_effort": '{"level":["low","high"],"default":"high"}',
                        },
                        {
                            "model_id": "VL-1",
                            "input_modalities": ["text", "image"],
                        },
                    ],
                }
            ]
        },
    }
    catalog = deveco.parse_model_config(body)
    assert set(catalog["models"]) == {"GLM-5.3"}
    assert catalog["vision_model"] == "VL-1"
    info = catalog["models"]["GLM-5.3"]
    assert info["limit"] == {"context": 170000, "output": 32000}
    assert set(info["variants"]) == {"low", "high"}
    assert info["options"]["reasoningEffort"] == "high"
    assert info["tool_call"] is True


def test_overflow_messages_are_recognized():
    assert deveco.is_overflow_text("OverLimitRequestBody: prompt too long")
    msg = deveco.overflow_error_message(
        "OverLimitRequestBody", "GLM-5.3", {"limit": {"context": 170000}}
    )
    assert "context_length_exceeded" in msg


def test_account_store_roundtrip(tmp_path):
    deveco.configure(tmp_path)
    account = {
        "type": "oauth",
        "accountId": "user-1",
        "uid": "42",
        "username": "tester",
        "access": "a",
        "refresh": "r",
        "expires": 123,
        "clientVersion": "0.3.1-stable",
    }
    deveco.save_account(account)
    loaded = deveco.load_account("user-1")
    assert loaded["username"] == "tester"
    rows = deveco.list_accounts()
    assert rows[0]["account_id"] == "user-1"
    public = deveco.public_account(loaded)
    assert "access" not in public and "refresh" not in public
    deveco.delete_account("user-1")
    assert deveco.load_account("user-1") is None


def test_check_jwt_sends_token_as_headers(monkeypatch):
    """华为 jwToken/check 要求 refresh/jwtToken 放在请求头，而不是 query。"""
    captured = {}

    async def fake_auth_get(url, headers=None, params=None):
        captured.update(url=url, headers=headers or {}, params=params)
        return 200, json.dumps(
            {
                "status": True,
                "userInfo": {
                    "accessToken": "access",
                    "refreshToken": "",
                    "realName": True,
                    "nationalCode": "CN",
                },
            }
        )

    monkeypatch.setattr(deveco, "auth_get", fake_auth_get)
    info = asyncio.run(deveco.check_jwt("the.jwt.token", refresh=True))
    assert info["access"] == "access"
    assert captured["params"] is None
    assert captured["headers"]["jwtToken"] == "the.jwt.token"
    assert captured["headers"]["refresh"] == "true"


def test_token_manager_persists_rotated_refresh(tmp_path, monkeypatch):
    deveco.configure(tmp_path)
    old = "a" * 50 + "." + "b" * 50 + "." + "c" * 20
    new = "d" * 50 + "." + "e" * 50 + "." + "f" * 20
    deveco.save_account(
        {
            "type": "oauth",
            "accountId": "user-1",
            "access": "expired",
            "refresh": old,
            "expires": 1,
            "clientVersion": "0.3.1-stable",
        }
    )

    async def fake_check(jwt, refresh):
        assert refresh is True
        return {
            "access": "new-access",
            "refreshToken": new,
            "real_name": True,
            "national_code": "CN",
        }

    monkeypatch.setattr(deveco, "check_jwt", fake_check)
    access = asyncio.run(deveco.get_manager("user-1").get_access())
    assert access == "new-access"
    saved = deveco.load_account("user-1")
    assert saved["refresh"] == new
    assert saved["access"] == "new-access"


def test_export_token_roundtrip():
    account = {
        "accountId": "user-1",
        "username": "tester",
        "uid": "42",
        "refresh": "aaa.bbb.ccc",
        "clientVersion": "0.3.1-stable",
    }
    token = deveco.export_token(account)
    assert token.startswith(deveco.EXPORT_PREFIX)
    assert deveco.extract_jwt_input(token) == "aaa.bbb.ccc"
    assert deveco.extract_jwt_input("  aaa.bbb.ccc  ") == "aaa.bbb.ccc"


def test_headers_include_all_deveco_fields():
    cfg = ProviderConfig(
        id="deveco-glm-5-3",
        type="deveco",
        base_url=deveco.MAAS_BASE,
        model="GLM-5.3",
        deveco_account="user-1",
    )
    provider = deveco.DevecoProvider(cfg)
    headers = provider._headers(
        "token", "ses_x", "chat", "msg_y", "0.3.1-stable", "proj", "build", False
    )
    assert headers["Authorization"] == "Bearer token"
    assert headers["lang"] == "cn"
    assert headers["Chat-Id"] == "chat"
    assert headers["Session-Id"] == "ses_x"
    assert headers["x-deveco-session"] == "ses_x"
    assert headers["x-deveco-task"] == "msg_y"
    assert headers["x-deveco-client"] == "deveco-code@0.3.1-stable"
    assert headers["User-Agent"] == "deveco/0.3.1-stable"


def test_provider_streams_with_deveco_headers(tmp_path, monkeypatch):
    deveco.configure(tmp_path)
    deveco.save_account(
        {
            "type": "oauth",
            "accountId": "user-1",
            "uid": "42",
            "username": "tester",
            "access": "tok",
            "refresh": "refresh",
            "expires": int(time.time() * 1000) + 3600_000,
            "clientVersion": "0.3.1-stable",
        }
    )

    async def fake_catalog(account_id, force=False):
        return dict(
            all_models=deveco.DEFAULT_MODELS,
            models=deveco.DEFAULT_MODELS,
            vision_model=None,
        )

    queue_calls = []

    async def fake_exit(*args):
        queue_calls.append(args)

    monkeypatch.setattr(deveco, "get_catalog", fake_catalog)
    monkeypatch.setattr(deveco, "exit_session_queue", fake_exit)

    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["headers"] = dict(request.headers)
        seen["body"] = json.loads(request.content.decode("utf-8"))
        sse = (
            'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}],'
            '"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\n'
            "data: [DONE]\n\n"
        )
        return httpx.Response(
            200, content=sse.encode("utf-8"),
            headers={"content-type": "text/event-stream"},
        )

    cfg = ProviderConfig(
        id="deveco-glm-5-3",
        type="deveco",
        base_url=deveco.MAAS_BASE,
        model="GLM-5.3",
        deveco_account="user-1",
    )
    provider = deveco.DevecoProvider(cfg)
    provider._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

    async def collect():
        events = []
        async for event in provider.stream_chat(
            [], [], session_id="flyai-session-1"
        ):
            events.append(event)
        await asyncio.sleep(0)
        await provider._client.aclose()
        return events

    events = asyncio.run(collect())
    assert any(e.type.value == "content_delta" and e.text == "hi" for e in events)
    assert seen["headers"]["lang"] == "cn"
    assert seen["headers"]["x-deveco-client"] == "deveco-code@0.3.1-stable"
    assert seen["headers"]["x-deveco-session"].startswith("ses_")
    assert seen["headers"]["chat-id"]
    assert seen["body"]["model"] == "GLM-5.3"
    assert seen["body"]["stream"] is True
    assert seen["body"]["thinking"] == {"type": "enabled"}
    assert queue_calls and queue_calls[0][1] == "GLM-5.3"
