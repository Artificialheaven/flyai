"""华为 DevEco Code 提供商：登录、账号与模型接入接口（仅管理员）。"""

from __future__ import annotations

import asyncio
import re
import secrets
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Dict, List, Optional
from urllib.parse import parse_qs, urlparse

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from ..auth_sessions import resolve_uid
from ..config import (
    ProviderConfig,
    attach_model,
    create_connection,
    ensure_connections,
    find_connection_by_identity,
    prune_orphan_connections,
    save_config,
)
from ..ids import InvalidName, check_model_id
from ..providers import deveco
from ..user import ADMIN_UID

router = APIRouter(prefix="/api/config/providers/deveco", tags=["deveco"])

APPLY_URL = deveco.STUDIO + "/console/DevEcoIDE/apply"
LOGIN_WAIT_SEC = 600


class LoginStart(BaseModel):
    client_version: str = ""


class CallbackComplete(BaseModel):
    callback_url: str


class JwtImport(BaseModel):
    jwt: str
    client_version: str = ""


class LogoutPayload(BaseModel):
    account_id: str


class ApplyPayload(BaseModel):
    account_id: str
    model_ids: List[str]
    group: str = "华为 DevEco"


class _LoginSession:
    def __init__(self, login_id: str, state: str, port: int, server: ThreadingHTTPServer):
        self.login_id = login_id
        self.state = state
        self.port = port
        self.server = server
        self.temp_token: Optional[str] = None
        self.error: Optional[str] = None
        self.result: Optional[dict] = None
        self.created = time.time()
        self.client_version = ""
        self.lock = asyncio.Lock()

    def close(self) -> None:
        try:
            self.server.shutdown()
        except Exception:
            pass
        try:
            self.server.server_close()
        except Exception:
            pass


_SESSIONS: Dict[str, _LoginSession] = {}


def _require_admin(request: Request) -> str:
    state = request.app.state.flyai
    uid = (resolve_uid(state, request) or "").strip()
    if uid != ADMIN_UID:
        raise HTTPException(403, "模型管理仅管理员可用")
    return uid


def _cleanup_sessions() -> None:
    now = time.time()
    for key in list(_SESSIONS):
        session = _SESSIONS[key]
        if now - session.created > LOGIN_WAIT_SEC:
            session.close()
            _SESSIONS.pop(key, None)


class _CallbackState:
    def __init__(self, state: str):
        self.state = state
        self.temp_token: Optional[str] = None
        self.error: Optional[str] = None


def _make_handler(state: _CallbackState):
    success_url = deveco.STUDIO + "/console/DevEcoCode/loginSuccess"
    failed_url = deveco.STUDIO + "/console/DevEcoCode/loginFailed"

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _finish(self, status: int, body: bytes = b"") -> None:
            try:
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write(body)
            except Exception:
                pass

        def _redirect(self, location: str) -> None:
            try:
                self.send_response(302)
                self.send_header("Location", location)
                self.send_header("Content-Length", "0")
                self.end_headers()
            except Exception:
                pass

        def _handle(self, params: dict) -> None:
            code = (params.get("code") or [""])[0]
            if not code or code != state.state:
                self._finish(400, b"Bad Request")
                return
            quit_flag = (params.get("quit") or [""])[0]
            if quit_flag in ("true", "access_denied"):
                state.error = "用户在浏览器中取消了华为账号授权"
                self._redirect(failed_url)
                return
            temp = (params.get("tempToken") or [""])[0]
            site = (params.get("siteId") or [""])[0]
            if not temp or not site:
                state.error = "登录回调缺少 tempToken 或 siteId"
                self._redirect(failed_url)
                return
            if site != "1":
                state.error = deveco.CHINA_ACCOUNT_ONLY
                self._redirect(failed_url)
                return
            state.temp_token = temp
            self._redirect(success_url)

        def do_GET(self):
            parsed = urlparse(self.path)
            if parsed.path != "/callback":
                self._finish(404, b"Not Found")
                return
            self._handle(parse_qs(parsed.query))

        def do_POST(self):
            parsed = urlparse(self.path)
            if parsed.path != "/callback":
                self._finish(404, b"Not Found")
                return
            try:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length).decode("utf-8", "replace")
            except Exception:
                body = ""
            self._handle(parse_qs(body))

    return Handler


def _start_callback(state: str):
    handler = _make_handler(_CallbackState(state))
    server = None
    port = 0
    for candidate in deveco.LOGIN_PORTS:
        try:
            server = ThreadingHTTPServer(("127.0.0.1", candidate), handler)
            port = candidate
            break
        except OSError:
            continue
    if server is None:
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port


def _models_public(catalog: dict) -> List[dict]:
    rows = []
    for model_id, info in (catalog.get("models") or {}).items():
        rows.append(
            {
                "id": model_id,
                "name": info.get("name") or model_id,
                "context": (info.get("limit") or {}).get("context") or 0,
                "output": (info.get("limit") or {}).get("output") or 0,
                "reasoning": bool(info.get("reasoning")),
                "tool_call": bool(info.get("tool_call")),
                "vision": "image" in ((info.get("modalities") or {}).get("input") or []),
            }
        )
    rows.sort(key=lambda item: item["id"])
    return rows


async def _finish_login(session: _LoginSession, client_version: str = "") -> dict:
    """把回调 tempToken 换成账号凭据并缓存模型目录。"""
    if session.result:
        return session.result
    async with session.lock:
        if session.result:
            return session.result
        if not session.temp_token:
            if session.error:
                return {"status": "error", "error": session.error}
            return {"status": "pending", "port": session.port}
        try:
            jwt = await deveco.jwt_for(session.temp_token)
            account = await deveco.signed_in(jwt, client_version or deveco.detect_client_version())
            version = account.get("clientVersion") or deveco.detect_client_version()
            catalog = await deveco.fetch_catalog(account["access"], version)
            account["catalog"] = catalog
            account["catalogAt"] = int(time.time() * 1000)
            deveco.save_account(account)
            session.result = {
                "status": "success",
                "account": deveco.public_account(account),
                "models": _models_public(catalog),
            }
            session.close()
            return session.result
        except Exception as exc:
            session.result = {"status": "error", "error": str(exc)}
            session.close()
            return session.result


@router.post("/login/start")
async def deveco_login_start(payload: LoginStart, request: Request):
    _require_admin(request)
    _cleanup_sessions()
    state = secrets.token_hex(16)
    login_id = uuid.uuid4().hex
    server, port = _start_callback(state)
    session = _LoginSession(login_id, state, port, server)
    session.client_version = payload.client_version
    _SESSIONS[login_id] = session
    url = "%s?port=%s&appid=%s&code=%s" % (APPLY_URL, port, deveco.APP_ID, state)
    return {
        "login_id": login_id,
        "url": url,
        "port": port,
        "expires_in": LOGIN_WAIT_SEC,
    }


@router.get("/login/{login_id}")
async def deveco_login_status(login_id: str, request: Request):
    _require_admin(request)
    session = _SESSIONS.get(login_id)
    if session is None:
        raise HTTPException(404, "登录会话不存在或已过期")
    result = await _finish_login(
        session, getattr(session, "client_version", "") or ""
    )
    result = dict(result)
    result["login_id"] = login_id
    return result


@router.post("/login/{login_id}/complete")
async def deveco_login_complete(
    login_id: str, payload: CallbackComplete, request: Request
):
    _require_admin(request)
    session = _SESSIONS.get(login_id)
    if session is None:
        raise HTTPException(404, "登录会话不存在或已过期")
    parsed = urlparse(payload.callback_url.strip())
    params = parse_qs(parsed.query)
    code = (params.get("code") or [""])[0]
    if code != session.state:
        raise HTTPException(400, "回调地址与当前登录会话不匹配")
    temp = (params.get("tempToken") or [""])[0]
    if not temp:
        raise HTTPException(400, "回调地址里没有 tempToken")
    session.temp_token = temp
    result = await _finish_login(
        session, getattr(session, "client_version", "") or ""
    )
    return dict(result, login_id=login_id)


@router.post("/login/jwt")
async def deveco_login_jwt(payload: JwtImport, request: Request):
    _require_admin(request)
    jwt = deveco.extract_jwt_input(payload.jwt)
    if not jwt:
        raise HTTPException(400, "JWT 不能为空")
    try:
        account = await deveco.signed_in(
            jwt, payload.client_version or deveco.detect_client_version()
        )
        version = account.get("clientVersion") or deveco.detect_client_version()
        catalog = await deveco.fetch_catalog(account["access"], version)
        account["catalog"] = catalog
        account["catalogAt"] = int(time.time() * 1000)
        deveco.save_account(account)
    except Exception as exc:
        raise HTTPException(400, str(exc))
    return {
        "status": "success",
        "account": deveco.public_account(account),
        "models": _models_public(catalog),
    }


@router.get("/accounts")
async def deveco_accounts(request: Request):
    _require_admin(request)
    return {"accounts": deveco.list_accounts()}


@router.post("/logout")
async def deveco_logout(payload: LogoutPayload, request: Request):
    _require_admin(request)
    deveco.delete_account(payload.account_id)
    return {"ok": True}


@router.get("/accounts/{account_id}/export")
async def deveco_export_account(account_id: str, request: Request):
    """导出可搬到手机/另一台 FlyAI 的登录态（含长有效期 JWT，仅管理员）。"""
    _require_admin(request)
    account = deveco.load_account(account_id)
    if not account:
        raise HTTPException(404, "账号不存在")
    return {
        "account": deveco.public_account(account),
        "token": deveco.export_token(account),
    }


@router.get("/accounts/{account_id}/models")
async def deveco_account_models(account_id: str, request: Request, refresh: int = 0):
    _require_admin(request)
    account = deveco.load_account(account_id)
    if not account:
        raise HTTPException(404, "账号不存在")
    catalog = await deveco.get_catalog(account_id, force=bool(refresh))
    return {
        "account": deveco.public_account(account),
        "models": _models_public(catalog),
    }


def _slug(model_id: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", model_id).strip("-._").lower()
    return slug or "model"


@router.post("/apply")
async def deveco_apply(payload: ApplyPayload, request: Request):
    uid = _require_admin(request)
    state = request.app.state.flyai
    account = deveco.load_account(payload.account_id)
    if not account:
        raise HTTPException(404, "账号不存在，请重新登录")
    catalog = await deveco.get_catalog(payload.account_id)
    all_models = catalog.get("all_models") or {}
    models = catalog.get("models") or {}
    if not payload.model_ids:
        raise HTTPException(400, "请至少选择一个模型")

    created = []
    cfg = state.config
    ensure_connections(cfg)
    for model_id in payload.model_ids:
        info = all_models.get(model_id) or models.get(model_id)
        if not info:
            raise HTTPException(400, "模型不存在：%s" % model_id)
        provider_id = "deveco-" + _slug(model_id)
        try:
            check_model_id(provider_id)
        except InvalidName:
            provider_id = "deveco-" + uuid.uuid4().hex[:8]
        existing = next(
            (p for p in cfg.providers if p.id == provider_id), None
        )
        vision = "image" in ((info.get("modalities") or {}).get("input") or [])
        identity = ("deveco", deveco.MAAS_BASE.strip(), "", payload.account_id)
        conn = find_connection_by_identity(cfg, identity)
        if conn is None:
            conn = create_connection(
                cfg,
                type="deveco",
                base_url=deveco.MAAS_BASE,
                api_key="",
                deveco_account=payload.account_id,
            )
        if existing is not None:
            existing.model = model_id
            existing.group = payload.group or existing.group
            existing.vision = vision
            attach_model(cfg, existing, connection=conn)
            created.append(existing)
            continue
        item = ProviderConfig(
            id=provider_id,
            type="deveco",
            base_url=deveco.MAAS_BASE,
            api_key="",
            model=model_id,
            group=payload.group or "华为 DevEco",
            deveco_account=payload.account_id,
            vision=vision,
            owner=uid,
            shared=False,
            min_level=0,
        )
        attach_model(cfg, item, connection=conn)
        cfg.providers.append(item)
        created.append(item)
    prune_orphan_connections(cfg)

    save_config(state.config, state.config_path)
    state.reload_providers()
    return {
        "ok": True,
        "providers": [p.id for p in created],
        "models": [p.model for p in created],
    }
