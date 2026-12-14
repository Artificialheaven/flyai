"""DevEco OAuth 回调监听器：state 校验、tempToken 与 siteId。"""

import os
import sys
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from flyai.api.routes_deveco import _CallbackState, _make_handler


def _serve(state):
    server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(state))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, server.server_address[1]


def _get(port, query):
    try:
        with urllib.request.urlopen(
            "http://127.0.0.1:%s/callback?%s" % (port, query), timeout=5
        ) as resp:
            return resp.status
    except urllib.error.HTTPError as exc:
        return exc.code


def test_callback_accepts_valid_temp_token():
    state = _CallbackState("abc123")
    server, port = _serve(state)
    try:
        assert _get(port, "code=abc123&tempToken=t-1&siteId=1") == 200
        assert state.temp_token == "t-1"
        assert state.error is None
    finally:
        server.shutdown()
        server.server_close()


def test_callback_rejects_wrong_state_and_non_cn_site():
    state = _CallbackState("abc123")
    server, port = _serve(state)
    try:
        assert _get(port, "code=wrong&tempToken=t-1&siteId=1") == 400
        assert state.temp_token is None
        assert _get(port, "code=abc123&tempToken=t-2&siteId=2") == 200
        assert state.temp_token is None
        assert state.error
    finally:
        server.shutdown()
        server.server_close()
