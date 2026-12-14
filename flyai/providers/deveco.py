"""华为 DevEco Code（CodeGenie）提供商。

协议实现以 MIT 协议的开源项目 magpie-deveco-auth 为规范：
https://github.com/jerome799225448/magpie-deveco-auth
（Copyright (c) magpie-deveco-auth contributors, MIT License）

要点：
- OAuth JWT 换取 30 分钟 accessToken，提前 5 分钟续期，401 单次重试；
- 上游是 OpenAI 兼容 SSE，复用 OpenAICompatProvider 的流解析；
- 额外需要 DevEco 会话头、非流式路径改写、每轮 exitSessionQueue；
- 欧洲时区直接 451；请求归一化见 normalize_chat_request。
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import secrets
import time
import uuid
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple

import httpx

from ..config import ProviderConfig
from ..errors import ProviderError
from ..schemas import Message
from .base import (
    BaseProvider,
    StreamEvent,
    StreamEventType,
)  # noqa: F401  (StreamEvent re-export 便于测试)
from .openai_compat import OpenAICompatProvider

STUDIO = "https://cn.devecostudio.huawei.com"
MAAS_BASE = STUDIO + "/sse/codeGenie/maas/v2"
TEMPTOKEN_URL = STUDIO + "/authrouter/auth/api/temptoken/check"
JWTOKEN_URL = STUDIO + "/authrouter/auth/api/jwToken/check"
MODEL_CONFIG_URL = STUDIO + "/codeGenie/modelConfig"
EXIT_QUEUE_URL = STUDIO + "/sse/codeGenie/exitSessionQueue"

APP_ID = "1008"
DEFAULT_CLIENT_VERSION = "0.3.1-stable"
ACCESS_MS = 30 * 60 * 1000
REFRESH_LEAD_MS = 5 * 60 * 1000
LOGIN_PORTS = [10101, 34567, 34568, 34569, 34570]

MAINLAND_ONLY = "DevEco Code 仅面向中国大陆地区提供服务，不支持欧洲时区发起请求。"
CHINA_ACCOUNT_ONLY = "DevEco Code 仅支持中国大陆地区的华为账号。"
REAL_NAME_REQUIRED = "该华为账号尚未完成实名认证，请先完成华为账号实名认证后重新登录。"
EXPIRED_MESSAGE = "华为账号登录已失效，请重新登录"

AUTH_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "accept-language": "zh-CN",
}

MODALITIES = {"text", "audio", "image", "video", "pdf"}
EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]

DEFAULT_MODELS: Dict[str, dict] = {
    "GLM-5.3": {
        "id": "GLM-5.3",
        "name": "GLM-5.3",
        "limit": {"context": 170000, "output": 32000},
        "reasoning": True,
        "tool_call": True,
        "modalities": {"input": ["text"], "output": ["text"]},
        "variants": {
            "low": {"reasoningEffort": "low"},
            "high": {"reasoningEffort": "high"},
            "max": {"reasoningEffort": "max"},
        },
        "options": {"reasoningEffort": "high"},
    },
    "DeepSeek-V4.1-Flash-1017": {
        "id": "DeepSeek-V4.1-Flash-1017",
        "name": "DeepSeek-V4.1-Flash-1017",
        "limit": {"context": 1048576, "output": 131072},
        "reasoning": True,
        "tool_call": True,
        "modalities": {"input": ["text", "image", "video"], "output": ["text"]},
        "variants": {
            "low": {"reasoningEffort": "low"},
            "high": {"reasoningEffort": "high"},
            "max": {"reasoningEffort": "max"},
        },
        "options": {"reasoningEffort": "high"},
    },
}

DEFAULT_VISION_FALLBACK = "Qwen3_5_397B_A17B_w8a8_single"

_EUROPEAN_TIMEZONES = {
    "CET", "EET", "WET", "MET", "GB", "GB-Eire", "Eire", "Iceland",
    "Poland", "Portugal", "Turkey", "Asia/Istanbul", "W-SU",
}

# ---------------------------------------------------------------------------
# 数据目录与账号存储
# ---------------------------------------------------------------------------

_DATA_DIR: Optional[Path] = None
_MANAGERS: Dict[str, "TokenManager"] = {}
_CATALOGS: Dict[str, Tuple[float, dict]] = {}
_CHAT_IDS: Dict[Tuple[str, str], str] = {}
_SEMAPHORES: Dict[str, asyncio.Semaphore] = {}
_CATALOG_TTL = 600.0


def configure(data_dir: Path) -> None:
    """由应用启动时注入数据目录；账号凭据永远不写进 config.json。"""
    global _DATA_DIR
    _DATA_DIR = Path(data_dir)
    _MANAGERS.clear()
    _CATALOGS.clear()
    _CHAT_IDS.clear()
    _SEMAPHORES.clear()


def data_dir() -> Path:
    return _DATA_DIR or (Path(__file__).resolve().parent.parent.parent / "data")


def accounts_dir() -> Path:
    p = data_dir() / "deveco"
    p.mkdir(parents=True, exist_ok=True)
    return p


def _account_file(account_id: str) -> Path:
    digest = hashlib.sha256(str(account_id).encode("utf-8")).hexdigest()[:24]
    return accounts_dir() / ("account-%s.json" % digest)


def load_account(account_id: str) -> Optional[dict]:
    if not account_id:
        return None
    try:
        return json.loads(_account_file(account_id).read_text(encoding="utf-8"))
    except Exception:
        return None


def save_account(account: dict) -> None:
    account_id = str(account.get("accountId") or account.get("uid") or "")
    if not account_id:
        raise ValueError("账号缺少 accountId")
    path = _account_file(account_id)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(account, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o600)
    except Exception:
        pass
    _MANAGERS.pop(account_id, None)


def delete_account(account_id: str) -> None:
    try:
        _account_file(account_id).unlink()
    except FileNotFoundError:
        pass
    _MANAGERS.pop(account_id, None)
    _CATALOGS.pop(account_id, None)


def list_accounts() -> List[dict]:
    rows = []
    for path in accounts_dir().glob("account-*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        rows.append(
            {
                "account_id": data.get("accountId") or data.get("uid") or "",
                "uid": data.get("uid") or "",
                "username": data.get("username") or "",
                "expires": data.get("expires") or 0,
                "client_version": data.get("clientVersion") or "",
            }
        )
    return rows


def public_account(account: Optional[dict]) -> Optional[dict]:
    if not account:
        return None
    return {
        "account_id": account.get("accountId") or account.get("uid") or "",
        "uid": account.get("uid") or "",
        "username": account.get("username") or "",
        "expires": account.get("expires") or 0,
        "client_version": account.get("clientVersion") or "",
    }


# ---------------------------------------------------------------------------
# JWT / OAuth
# ---------------------------------------------------------------------------


def decode_jwt(token: str) -> dict:
    part = str(token or "").split(".")[1] if str(token or "").count(".") >= 1 else ""
    if not part:
        return {}
    try:
        raw = part.replace("-", "+").replace("_", "/")
        raw += "=" * ((4 - len(raw) % 4) % 4)
        return json.loads(base64.b64decode(raw).decode("utf-8")) or {}
    except Exception:
        return {}


EXPORT_PREFIX = "flyai-deveco:v1:"


def export_token(account: dict) -> str:
    """导出可跨设备搬用的登录态：只含长有效期 JWT 与非敏感展示信息。"""
    payload = {
        "v": 1,
        "jwt": account.get("refresh") or "",
        "username": account.get("username") or "",
        "uid": account.get("uid") or "",
        "client_version": account.get("clientVersion") or "",
    }
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    body = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    return EXPORT_PREFIX + body


def extract_jwt_input(raw: str) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    if text.startswith(EXPORT_PREFIX):
        body = text[len(EXPORT_PREFIX):]
        body += "=" * ((4 - len(body) % 4) % 4)
        try:
            payload = json.loads(base64.urlsafe_b64decode(body).decode("utf-8"))
            jwt = payload.get("jwt") if isinstance(payload, dict) else ""
            if isinstance(jwt, str) and jwt:
                return jwt.strip()
        except Exception:
            pass
        return ""
    if text.startswith("{"):
        try:
            obj = json.loads(text)
            for key in ("jwtToken", "jwt", "refresh", "token"):
                value = obj.get(key)
                if isinstance(value, str):
                    return value.strip()
        except Exception:
            pass
    return text


async def auth_get(
    url: str, headers: Optional[dict] = None, params: Optional[dict] = None
) -> Tuple[int, str]:
    async with httpx.AsyncClient(
        timeout=httpx.Timeout(30.0, connect=15.0), follow_redirects=False
    ) as client:
        resp = await client.get(
            url, params=params, headers={**AUTH_HEADERS, **(headers or {})}
        )
        return resp.status_code, resp.text


async def jwt_for(temp_token: str) -> str:
    token = str(temp_token).split("&")[0].strip()
    candidates = [token]
    if "%" in token:
        from urllib.parse import unquote

        decoded = unquote(token).strip()
        if decoded and decoded != token:
            candidates.append(decoded)
    last_status = 0
    last_text = ""
    for candidate in candidates:
        status, text = await auth_get(
            TEMPTOKEN_URL,
            params={
                "tempToken": candidate,
                "site": "CN",
                "version": "1.0.0",
                "appid": APP_ID,
            },
        )
        last_status, last_text = status, text
        if status == 200:
            jwt = text.strip()
            if jwt.count(".") == 2:
                return jwt
    detail = " ".join(last_text.split())[:300]
    raise ProviderError(
        "华为登录交换 JWT 失败（HTTP %s）%s"
        % (last_status, ("：" + detail) if detail else ""),
        status_code=401,
    )


async def check_jwt(jwt: str, refresh: bool) -> dict:
    # 与 magpie/桌面脚本一致：refresh 与 jwtToken 是请求头，不是 query 参数
    status, text = await auth_get(
        JWTOKEN_URL,
        headers={"refresh": "true" if refresh else "false", "jwtToken": jwt},
    )
    if status in (401, 403):
        raise ProviderError(EXPIRED_MESSAGE, status_code=401)
    if status != 200:
        raise ProviderError("华为账号令牌校验失败（HTTP %s）" % status, status_code=502)
    try:
        body = json.loads(text)
    except Exception:
        raise ProviderError("华为账号令牌校验返回了非 JSON 响应", status_code=502)
    info = body.get("userInfo") or {}
    if not body.get("status") or not info.get("accessToken"):
        raise ProviderError(EXPIRED_MESSAGE, status_code=401)
    national = str(info.get("nationalCode") or "").strip().upper()
    if national and national != "CN":
        raise ProviderError(CHINA_ACCOUNT_ONLY, status_code=403)
    return {
        "access": info.get("accessToken"),
        "refreshToken": info.get("refreshToken") or "",
        "real_name": info.get("realName") is True
        or str(info.get("realName")).lower() == "true",
        "national_code": national or "CN",
    }


def _looks_like_jwt(value: Any) -> bool:
    return isinstance(value, str) and value.count(".") == 2 and len(value) > 40


async def signed_in(jwt: str, client_version: str = "") -> dict:
    info = await check_jwt(jwt, refresh=False)
    if not info["real_name"]:
        raise ProviderError(REAL_NAME_REQUIRED, status_code=403)
    claims = decode_jwt(jwt)
    uid_value = claims.get("userId")
    uid = str(uid_value) if isinstance(uid_value, (str, int)) else ""
    username = str(claims.get("userName") or "").strip()
    account_id = username or uid or uuid.uuid4().hex
    now_ms = int(time.time() * 1000)
    # 华为刷新会轮换 refresh token：优先保存服务端返回的新值
    refresh = info.get("refreshToken") if _looks_like_jwt(info.get("refreshToken")) else jwt
    return {
        "type": "oauth",
        "refresh": refresh,
        "access": info["access"],
        "expires": now_ms + ACCESS_MS,
        "accountId": account_id,
        "uid": uid,
        "username": username,
        "clientVersion": client_version or detect_client_version(),
    }


def detect_client_version() -> str:
    env = (os.environ.get("FLYAI_DEVECO_VERSION") or "").strip()
    if env:
        return env
    candidates = [
        Path(os.environ.get("APPDATA", "")) / "npm" / "node_modules" / "@deveco"
        / "deveco-code" / "package.json",
        Path.home() / ".npm-global" / "lib" / "node_modules" / "@deveco"
        / "deveco-code" / "package.json",
    ]
    for path in candidates:
        try:
            version = str(json.loads(path.read_text(encoding="utf-8")).get("version") or "").strip()
            if version:
                return version
        except Exception:
            continue
    return DEFAULT_CLIENT_VERSION


# ---------------------------------------------------------------------------
# 账号令牌管理
# ---------------------------------------------------------------------------


class TokenManager:
    def __init__(self, account_id: str):
        self.account_id = account_id
        self._lock: Optional[asyncio.Lock] = None

    def _get_lock(self) -> asyncio.Lock:
        if self._lock is None:
            self._lock = asyncio.Lock()
        return self._lock

    def _jwt_expired(self, account: dict) -> bool:
        exp = decode_jwt(account.get("refresh") or "").get("exp")
        return isinstance(exp, (int, float)) and time.time() >= float(exp)

    async def get_access(self, force: bool = False) -> str:
        account = load_account(self.account_id)
        if not account:
            raise ProviderError("请先登录华为 DevEco 账号", status_code=401)
        now_ms = int(time.time() * 1000)
        if not force:
            access = account.get("access")
            expires = int(account.get("expires") or 0)
            if access and expires - now_ms > REFRESH_LEAD_MS:
                return access
        async with self._get_lock():
            account = load_account(self.account_id)
            if not account:
                raise ProviderError("请先登录华为 DevEco 账号", status_code=401)
            now_ms = int(time.time() * 1000)
            if not force:
                access = account.get("access")
                expires = int(account.get("expires") or 0)
                if access and expires - now_ms > REFRESH_LEAD_MS:
                    return access
            if self._jwt_expired(account):
                raise ProviderError("华为账号 JWT 已过期，请重新登录", status_code=401)
            info = await check_jwt(account.get("refresh") or "", refresh=True)
            if not info["real_name"]:
                raise ProviderError(REAL_NAME_REQUIRED, status_code=403)
            if _looks_like_jwt(info.get("refreshToken")):
                account["refresh"] = info["refreshToken"]
            account["access"] = info["access"]
            account["expires"] = int(time.time() * 1000) + ACCESS_MS
            save_account(account)
            return account["access"]


def get_manager(account_id: str) -> TokenManager:
    manager = _MANAGERS.get(account_id)
    if manager is None:
        manager = TokenManager(account_id)
        _MANAGERS[account_id] = manager
    return manager


def get_semaphore(account_id: str) -> asyncio.Semaphore:
    sem = _SEMAPHORES.get(account_id)
    if sem is None:
        sem = asyncio.Semaphore(1)
        _SEMAPHORES[account_id] = sem
    return sem


# ---------------------------------------------------------------------------
# 时区与 ID
# ---------------------------------------------------------------------------


def local_timezone_name() -> str:
    try:
        tz = (os.environ.get("TZ") or "").strip()
        if tz:
            return tz.lstrip(":")
        path = Path("/etc/timezone")
        if path.exists():
            return path.read_text(encoding="utf-8").strip()
        link = Path("/etc/localtime").resolve().as_posix()
        if "zoneinfo/" in link:
            return link.split("zoneinfo/", 1)[1]
    except Exception:
        pass
    return ""


def is_european_timezone(tz: str) -> bool:
    return bool(tz) and (tz.startswith("Europe/") or tz in _EUROPEAN_TIMEZONES)


def normalize_affinity_id(value: Any) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    if re.match(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", text):
        return text.replace("-", "").lower()
    if len(text) <= 32:
        return text
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:32]


def upstream_session_id(value: str) -> str:
    if value.startswith("ses_") and len(value) <= 32:
        return value
    return "ses_" + hashlib.sha256(str(value).encode("utf-8")).hexdigest()[:24]


def new_task_id() -> str:
    return "msg_" + secrets.token_hex(13)


def default_project_id(seed: str) -> str:
    return hashlib.sha1(str(seed or "flyai-deveco").encode("utf-8")).hexdigest()


def conversation_key(body: dict) -> str:
    try:
        messages = body.get("messages") if isinstance(body.get("messages"), list) else []
        first_user = next(
            (m for m in messages if isinstance(m, dict) and m.get("role") == "user"),
            messages[0] if messages else "",
        )
        raw = json.dumps(first_user, ensure_ascii=False, sort_keys=True)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]
    except Exception:
        return uuid.uuid4().hex


def chat_id_for(account_id: str, conv_key: str) -> str:
    key = (account_id, conv_key)
    chat_id = _CHAT_IDS.get(key)
    if not chat_id:
        if len(_CHAT_IDS) >= 500:
            _CHAT_IDS.pop(next(iter(_CHAT_IDS)))
        chat_id = uuid.uuid4().hex
        _CHAT_IDS[key] = chat_id
    return chat_id


def encode_agent_name(value: str) -> str:
    from urllib.parse import quote, unquote

    try:
        return quote(unquote(str(value)), safe="")
    except Exception:
        return "build"


# ---------------------------------------------------------------------------
# 模型目录
# ---------------------------------------------------------------------------


def parse_reasoning_efforts(raw: Any) -> dict:
    if not isinstance(raw, str):
        return {"levels": []}
    try:
        parsed = json.loads(raw)
    except Exception:
        return {"levels": []}

    def items(value):
        return [x for x in value if isinstance(x, str) and x] if isinstance(value, list) else []

    if isinstance(parsed, list):
        return {"levels": items(parsed)}
    if isinstance(parsed, dict):
        levels = items(parsed.get("level"))
        default = parsed.get("default")
        if isinstance(default, str) and default in levels:
            return {"levels": levels, "default": default}
        return {"levels": levels}
    return {"levels": []}


def parse_model_config(body: dict) -> dict:
    if body.get("code") != 200:
        raise ProviderError("DevEco Code 未返回有效的模型列表", status_code=502)
    groups = (body.get("body") or {}).get("inner_models")
    if not isinstance(groups, list):
        raise ProviderError("DevEco Code 未返回有效的模型列表", status_code=502)

    task_map: dict = {}
    for group in groups:
        cand = group.get("task_default_model_map") if isinstance(group, dict) else None
        if isinstance(cand, dict):
            task_map = cand
    blacklist = {
        item.strip()
        for item in str(task_map.get("blacklist") or "").split(",")
        if item.strip()
    }
    all_models: Dict[str, dict] = {}
    models: Dict[str, dict] = {}
    for group in groups:
        if not isinstance(group, dict):
            continue
        for cfg in group.get("model_configs") or []:
            if not isinstance(cfg, dict):
                continue
            model_id = str(cfg.get("model_id") or "").strip()
            if not model_id or model_id in all_models:
                continue
            reasoning = cfg.get("thinking_mode") == "on"
            tools = cfg.get("tool_call_mode") == "tool_calls"
            raw_modalities = cfg.get("input_modalities")
            raw_modalities = raw_modalities if isinstance(raw_modalities, list) else []
            inputs = [m for m in raw_modalities if m in MODALITIES] or ["text"]
            try:
                output_limit = int(cfg.get("output"))
            except Exception:
                output_limit = 8192
            if output_limit <= 0:
                output_limit = 8192
            try:
                context_limit = int(cfg.get("context_window"))
            except Exception:
                context_limit = 32768
            if context_limit <= 0:
                context_limit = 32768
            efforts = parse_reasoning_efforts(cfg.get("reasoning_effort"))
            variants = (
                {level: {"reasoningEffort": level} for level in efforts["levels"]}
                if reasoning and efforts["levels"]
                else None
            )
            row = {
                "id": model_id,
                "name": model_id,
                "limit": {"context": context_limit, "output": output_limit},
                "reasoning": reasoning,
                "tool_call": tools,
                "attachment": "image" in inputs,
                "modalities": {"input": inputs, "output": ["text"]},
                "capabilities": {
                    "reasoning": reasoning,
                    "toolcall": tools,
                    "attachment": "image" in inputs,
                    "input": {m: True for m in inputs},
                    "output": {"text": True},
                },
                "cost": {"input": 0, "output": 0},
            }
            family = group.get("group_name_cn") or group.get("group_name")
            if family:
                row["family"] = family
            if variants:
                row["variants"] = variants
                default_effort = efforts.get("default")
                if default_effort:
                    row["options"] = {"reasoningEffort": default_effort}
            all_models[model_id] = row
            if model_id not in blacklist:
                models[model_id] = row

    vision = task_map.get("ui_verification")
    vision_model = vision.strip() if isinstance(vision, str) and vision.strip() else None
    if not vision_model:
        blacklisted_vision = next(
            (
                m for m in all_models.values()
                if m["id"] in blacklist and "image" in m["modalities"]["input"]
            ),
            None,
        )
        any_vision = next(
            (m for m in all_models.values() if "image" in m["modalities"]["input"]),
            None,
        )
        vision_model = (blacklisted_vision or any_vision or {}).get("id")
    return {
        "models": models,
        "all_models": all_models,
        "vision_model": vision_model,
        "task_map": task_map,
    }


async def fetch_catalog(access: str, version: str) -> dict:
    async with httpx.AsyncClient(
        timeout=httpx.Timeout(15.0, connect=10.0), follow_redirects=False
    ) as client:
        resp = await client.get(
            MODEL_CONFIG_URL,
            params={"localVersion": "0", "pluginVersion": "CLI." + version},
            headers={"Authorization": "Bearer " + access, "lang": "cn"},
        )
    if resp.status_code in (401, 403):
        raise ProviderError(EXPIRED_MESSAGE, status_code=401)
    if resp.status_code != 200:
        raise ProviderError(
            "DevEco 模型列表请求失败（HTTP %s）" % resp.status_code, status_code=502
        )
    try:
        return parse_model_config(resp.json())
    except ProviderError:
        raise
    except Exception:
        raise ProviderError("DevEco 模型列表返回了非 JSON 数据", status_code=502)


async def get_catalog(account_id: str, force: bool = False) -> dict:
    now = time.monotonic()
    cached = _CATALOGS.get(account_id)
    if not force and cached and now - cached[0] < _CATALOG_TTL:
        return cached[1]
    account = load_account(account_id)
    if not account:
        return {"models": dict(DEFAULT_MODELS), "all_models": dict(DEFAULT_MODELS), "vision_model": None}
    if not force and account.get("catalog"):
        saved_at = float(account.get("catalogAt") or 0) / 1000.0
        if time.time() - saved_at < _CATALOG_TTL:
            _CATALOGS[account_id] = (now, account["catalog"])
            return account["catalog"]
    access = await get_manager(account_id).get_access()
    version = account.get("clientVersion") or detect_client_version()
    try:
        catalog = await fetch_catalog(access, version)
    except ProviderError:
        if cached:
            return cached[1]
        return {"models": dict(DEFAULT_MODELS), "all_models": dict(DEFAULT_MODELS), "vision_model": None}
    _CATALOGS[account_id] = (now, catalog)
    account["catalog"] = catalog
    account["catalogAt"] = int(time.time() * 1000)
    try:
        save_account(account)
    except Exception:
        pass
    return catalog


async def exit_session_queue(
    access: str, model: str, session_id: str, chat_id: str, task_id: str
) -> None:
    from urllib.parse import quote

    url = EXIT_QUEUE_URL + "?modelId=" + quote(model or "", safe="")
    headers = {
        "Content-Type": "application/json",
        "Session-Id": session_id,
        "x-deveco-session": session_id,
        "x-deveco-task": task_id,
        "Chat-Id": chat_id,
        "User-Agent": "deveco/" + detect_client_version(),
        "authorization": "Bearer " + access,
    }
    async with httpx.AsyncClient(timeout=httpx.Timeout(5.0, connect=5.0)) as client:
        for attempt in range(2):
            try:
                resp = await client.post(url, headers=headers)
                if resp.status_code < 500 or attempt == 1:
                    return
            except Exception:
                if attempt == 1:
                    return
            await asyncio.sleep(0.5)


# ---------------------------------------------------------------------------
# OpenAI 请求归一化（与 magpie-deveco-auth/normalize.mjs 对齐）
# ---------------------------------------------------------------------------


def _forced_tool_name(choice: dict) -> Optional[str]:
    fn = choice.get("function")
    if isinstance(fn, dict) and isinstance(fn.get("name"), str) and fn["name"]:
        return fn["name"]
    name = choice.get("name")
    if isinstance(name, str) and name:
        return name
    return None


def _narrow_tools(tools: Any, name: str) -> Optional[list]:
    if not isinstance(tools, list):
        return None
    matched = [
        t for t in tools
        if isinstance(t, dict) and isinstance(t.get("function"), dict)
        and t["function"].get("name") == name
    ]
    return matched or None


def normalize_tool_choice(body: dict) -> Tuple[dict, bool]:
    choice = body.get("tool_choice")
    if choice is None or isinstance(choice, str):
        return body, False
    if not isinstance(choice, dict):
        out = dict(body)
        out.pop("tool_choice", None)
        return out, True
    kind = choice.get("type") if isinstance(choice.get("type"), str) else ""
    if kind in ("auto", "none", "required"):
        return {**body, "tool_choice": kind}, True
    name = _forced_tool_name(choice)
    if name:
        narrowed = _narrow_tools(body.get("tools"), name)
        if narrowed:
            return {**body, "tool_choice": "required", "tools": narrowed}, True
        return {**body, "tool_choice": "auto"}, True
    return {**body, "tool_choice": "auto"}, True


def normalize_developer_role(body: dict) -> Tuple[dict, bool]:
    messages = body.get("messages")
    if not isinstance(messages, list):
        return body, False
    changed = False
    out = []
    for msg in messages:
        if isinstance(msg, dict) and msg.get("role") == "developer":
            out.append({**msg, "role": "system"})
            changed = True
        else:
            out.append(msg)
    return ({**body, "messages": out}, True) if changed else (body, False)


def normalize_max_tokens(body: dict, output_cap: Optional[int]) -> Tuple[dict, bool]:
    out = dict(body)
    changed = False
    if "max_completion_tokens" in out:
        value = out.pop("max_completion_tokens")
        if isinstance(value, int) and out.get("max_tokens") is None:
            out["max_tokens"] = value
        changed = True
    if output_cap and isinstance(out.get("max_tokens"), int) and out["max_tokens"] > output_cap:
        out["max_tokens"] = output_cap
        changed = True
    return out, changed


def snap_effort_to_declared(value: str, levels: list) -> str:
    if value in levels:
        return value
    if value not in EFFORT_ORDER:
        return value
    target = EFFORT_ORDER.index(value)
    best = levels[0]
    best_dist = float("inf")
    for level in levels:
        if level not in EFFORT_ORDER:
            continue
        idx = EFFORT_ORDER.index(level)
        dist = abs(idx - target)
        if dist < best_dist or (
            dist == best_dist and idx > EFFORT_ORDER.index(best)
        ):
            best, best_dist = level, dist
    return best


def normalize_reasoning(body: dict, model_info: Optional[dict]) -> Tuple[dict, bool]:
    out = dict(body)
    changed = False
    info = model_info or {}
    if info.get("reasoning"):
        if out.get("thinking") is None:
            out["thinking"] = {"type": "enabled"}
            changed = True
        default_effort = (info.get("options") or {}).get("reasoningEffort")
        if out.get("reasoning_effort") is None and default_effort:
            out["reasoning_effort"] = default_effort
            changed = True
    effort = out.get("reasoning_effort")
    if effort is not None:
        if not isinstance(effort, str) or not effort.strip():
            out.pop("reasoning_effort", None)
            changed = True
        else:
            value = effort.strip().lower()
            declared = list((info.get("variants") or {}).keys()) or None
            if declared:
                if value in declared:
                    if value != effort:
                        out["reasoning_effort"] = value
                        changed = True
                else:
                    snapped = snap_effort_to_declared(
                        "none" if value == "off" else value, declared
                    )
                    if snapped in declared:
                        out["reasoning_effort"] = snapped
                    else:
                        out.pop("reasoning_effort", None)
                    changed = True
            elif value in ("none", "off"):
                out.pop("reasoning_effort", None)
                out["thinking"] = {"type": "disabled"}
                changed = True
            elif value not in EFFORT_ORDER:
                out.pop("reasoning_effort", None)
                changed = True
            elif value != effort:
                out["reasoning_effort"] = value
                changed = True
    if info.get("reasoning") is not False:
        kwargs = out.get("chat_template_kwargs")
        if kwargs is None or isinstance(kwargs, dict):
            kwargs = dict(kwargs or {})
            if "enable_thinking" not in kwargs:
                out["chat_template_kwargs"] = {**kwargs, "enable_thinking": True}
                changed = True
    return out, changed


def normalize_assistant_think(body: dict) -> Tuple[dict, bool]:
    messages = body.get("messages")
    if not isinstance(messages, list):
        return body, False
    close = "</think>"
    changed = False
    out = []
    for msg in messages:
        if (
            isinstance(msg, dict)
            and msg.get("role") == "assistant"
            and isinstance(msg.get("content"), str)
            and close in msg["content"]
        ):
            idx = msg["content"].rfind(close)
            out.append({**msg, "content": msg["content"][idx + len(close):].lstrip()})
            changed = True
        else:
            out.append(msg)
    return ({**body, "messages": out}, True) if changed else (body, False)


def _message_has_image(msg: Any) -> bool:
    return (
        isinstance(msg, dict)
        and isinstance(msg.get("content"), list)
        and any(isinstance(p, dict) and p.get("type") == "image_url" for p in msg["content"])
    )


def _any_message_has_image(messages: Any) -> bool:
    return isinstance(messages, list) and any(_message_has_image(m) for m in messages)


def _current_turn_has_image(messages: Any) -> bool:
    if not isinstance(messages, list):
        return False
    start = 0
    for i in range(len(messages) - 1, -1, -1):
        if isinstance(messages[i], dict) and messages[i].get("role") == "assistant":
            start = i + 1
            break
    return any(_message_has_image(m) for m in messages[start:])


def _strip_images(messages: Any) -> Any:
    if not isinstance(messages, list):
        return messages
    out = []
    for msg in messages:
        if not isinstance(msg, dict) or not isinstance(msg.get("content"), list):
            out.append(msg)
            continue
        content = [
            {"type": "text", "text": "[图片]"}
            if isinstance(part, dict) and part.get("type") == "image_url"
            else part
            for part in msg["content"]
        ]
        out.append({**msg, "content": content})
    return out


def apply_vision_routing(
    body: dict, model_info: Optional[dict], vision_fallback: Optional[str]
) -> Tuple[dict, str, bool]:
    requested = body.get("model") if isinstance(body.get("model"), str) else ""
    if not requested:
        return body, "", False
    if model_info is not None:
        supports_image = "image" in ((model_info.get("modalities") or {}).get("input") or [])
    else:
        supports_image = not requested.startswith("GLM")
    if supports_image:
        return body, requested, False
    messages = body.get("messages")
    if _current_turn_has_image(messages) and vision_fallback:
        routed = {**body, "model": vision_fallback}
        routed.pop("tools", None)
        routed.pop("tool_choice", None)
        return routed, vision_fallback, True
    if _any_message_has_image(messages):
        return {**body, "messages": _strip_images(messages)}, requested, True
    return body, requested, False


def normalize_chat_request(
    body: dict, model_info: Optional[dict], vision_fallback: Optional[str]
) -> Tuple[dict, str, bool]:
    current = body
    changed = False
    passes = [
        normalize_assistant_think,
        normalize_developer_role,
        lambda b: normalize_max_tokens(b, ((model_info or {}).get("limit") or {}).get("output")),
        lambda b: normalize_reasoning(b, model_info),
        normalize_tool_choice,
    ]
    for fn in passes:
        current, did = fn(current)
        changed = changed or did
    current, upstream_model, did = apply_vision_routing(
        current, model_info, vision_fallback
    )
    return current, upstream_model or (current.get("model") or ""), changed or did


_OVERFLOW_PATTERNS = [
    re.compile(r"OverLimitRequestBody", re.I),
    re.compile(r"this conversation has reached its limit", re.I),
    re.compile(r"maximum context length is \d+ tokens", re.I),
    re.compile(r"prompt is too long", re.I),
    re.compile(r"input is too long for requested model", re.I),
    re.compile(r"exceeds the context window", re.I),
    re.compile(r"context[_ ]length[_ ]exceeded", re.I),
    re.compile(r"request entity too large", re.I),
    re.compile(r"当前对话达到上下文容量上限"),
    re.compile(r"prompt length", re.I),
    re.compile(r"maximum input length", re.I),
    re.compile(r"context length", re.I),
    re.compile(r"too many tokens", re.I),
]


def is_overflow_text(text: str) -> bool:
    return any(p.search(text or "") for p in _OVERFLOW_PATTERNS)


def overflow_error_message(text: str, model: str, model_info: Optional[dict]) -> str:
    ctx = ((model_info or {}).get("limit") or {}).get("context")
    label = model or "this model"
    if ctx:
        detail = "DevEco 渠道为 %s 声明的上下文上限为 %s tokens，请精简上下文后重试。" % (
            label, "{:,}".format(int(ctx))
        )
    else:
        detail = "请求超出 DevEco 渠道对 %s 的上下文限制，请精简后重试。" % label
    return "context_length_exceeded: DevEco 拒绝了过长的请求。%s" % detail


# ---------------------------------------------------------------------------
# 提供商
# ---------------------------------------------------------------------------


class DevecoProvider(OpenAICompatProvider):
    """DevEco Code：OpenAI 兼容流 + OAuth 会话头 + 队列释放。"""

    def _account_id(self) -> str:
        return str(getattr(self.cfg, "deveco_account", "") or "")

    def _build_body(
        self,
        messages: List[Message],
        tool_specs: List[dict],
        deep_thinking: bool,
        max_tokens: Optional[int],
        extra_params: Optional[Dict],
    ) -> dict:
        body = {
            "model": self.cfg.model,
            "stream": True,
            "messages": self._encode_request(messages),
        }
        if tool_specs:
            body["tools"] = tool_specs
            body["tool_choice"] = "auto"
        body.update(self.cfg.params)
        for key, value in (extra_params or {}).items():
            if key != "max_tokens" and value is not None:
                body[key] = value
        if max_tokens:
            body["max_tokens"] = int(max_tokens)
        if deep_thinking:
            if getattr(self.cfg, "thinking_params", None):
                body.update(self.cfg.thinking_params)
        elif getattr(self.cfg, "thinking_off_params", None):
            body.update(self.cfg.thinking_off_params)
        return body

    def _headers(
        self,
        access: str,
        session_id: str,
        chat_id: str,
        task_id: str,
        version: str,
        project_id: str,
        agent: str,
        improvement: bool,
    ) -> dict:
        return {
            "Authorization": "Bearer " + access,
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
            "lang": "cn",
            "Chat-Id": chat_id,
            "Session-Id": session_id,
            "x-deveco-session": session_id,
            "x-deveco-task": task_id,
            "x-deveco-agent": encode_agent_name(agent or "build"),
            "x-deveco-client": "deveco-code@" + version,
            "x-deveco-project": project_id,
            "User-Agent": "deveco/" + version,
            "X-DevEco-Improvement-Enabled": "true" if improvement else "false",
        }

    async def _run_stream_once(
        self, url: str, body: dict, headers: dict, include_usage: bool
    ) -> AsyncIterator[StreamEvent]:
        """DevEco 每个 chunk 都下发**累计** usage，这里只保留最后一份。

        共用解析器按增量 usage 求和；若原样下发会把累计值反复相加，
        导致 token 统计和 tok/s 严重偏大。
        """
        latest = None
        async for event in self._run_stream(url, body, headers, include_usage):
            if event.type == StreamEventType.USAGE and event.usage:
                latest = event.usage
                continue
            yield event
        if latest is not None:
            yield StreamEvent(StreamEventType.USAGE, usage=latest)

    async def _stream_chat(
        self,
        messages: List[Message],
        tool_specs: List[dict],
        deep_thinking: bool = False,
        max_tokens: Optional[int] = None,
        extra_params: Optional[Dict] = None,
        session_id: str = "",
    ) -> AsyncIterator[StreamEvent]:
        if is_european_timezone(local_timezone_name()):
            raise ProviderError(MAINLAND_ONLY, status_code=451)
        account_id = self._account_id()
        account = load_account(account_id)
        if not account:
            raise ProviderError("请先登录华为 DevEco 账号", status_code=401)
        version = account.get("clientVersion") or detect_client_version()
        access = await get_manager(account_id).get_access()

        body = self._build_body(
            messages, tool_specs, deep_thinking, max_tokens, extra_params
        )
        conv_key = normalize_affinity_id(session_id) or conversation_key(body)
        upstream_session = upstream_session_id(conv_key)
        chat_id = chat_id_for(account_id, conv_key)
        task_id = new_task_id()
        project_id = default_project_id(account_id)

        catalog = await get_catalog(account_id)
        model_info = (
            (catalog.get("all_models") or {}).get(self.cfg.model)
            or (catalog.get("models") or {}).get(self.cfg.model)
            or DEFAULT_MODELS.get(self.cfg.model)
        )
        vision = catalog.get("vision_model") or DEFAULT_VISION_FALLBACK
        normalized, upstream_model, _ = normalize_chat_request(body, model_info, vision)

        headers = self._headers(
            access,
            upstream_session,
            chat_id,
            task_id,
            version,
            project_id,
            "build",
            False,
        )
        url = self.cfg.base_url.rstrip("/") + "/chat/completions"

        sem = get_semaphore(account_id)
        async with sem:
            yielded = False
            try:
                try:
                    async for event in self._run_stream_once(url, normalized, headers, True):
                        yielded = True
                        yield event
                except ProviderError as exc:
                    text = " ".join(
                        filter(None, [str(exc), getattr(exc, "detail", "") or ""])
                    )
                    if exc.status_code == 401 and not yielded:
                        access = await get_manager(account_id).get_access(force=True)
                        headers = dict(headers)
                        headers["Authorization"] = "Bearer " + access
                        async for event in self._run_stream_once(url, normalized, headers, True):
                            yielded = True
                            yield event
                    elif (
                        exc.status_code == 400
                        and "stream_options" in text.lower()
                        and not yielded
                    ):
                        # 个别兼容层不认 stream_options：去掉后重试一次
                        async for event in self._run_stream_once(url, normalized, headers, False):
                            yielded = True
                            yield event
                    elif is_overflow_text(text):
                        raise ProviderError(
                            overflow_error_message(text, upstream_model, model_info),
                            status_code=exc.status_code or 400,
                            detail=getattr(exc, "detail", None),
                        )
                    else:
                        raise
            finally:
                if upstream_model and access:
                    asyncio.create_task(
                        exit_session_queue(
                            access, upstream_model, upstream_session, chat_id, task_id
                        )
                    )


def create_provider(cfg: ProviderConfig) -> BaseProvider:
    return DevecoProvider(cfg)
