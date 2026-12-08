"""
Every callback the capture addon makes to the DarkRide backend must carry the
bridge secret from DARKRIDE_BRIDGE_TOKEN in the X-DarkRide-Bridge-Token header.
The backend refuses the callback routes without it.

Run: .venv/bin/python -I -m pytest -q python/test_bridge_token.py
"""

import json
import os
import sys
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mitmproxy_bridge  # noqa: E402

WEBHOOK = "http://127.0.0.1:3000/v1/traffic/ingest"
FAKE_TOKEN = "f" * 64
HEADER = "x-darkride-bridge-token"


def _headers(req) -> dict:
    # urllib.request.Request stores names capitalize()d ("X-darkride-bridge-token"),
    # so compare lower-cased.
    return {k.lower(): v for k, v in req.header_items()}


def _fake_response(body: dict):
    resp = MagicMock()
    resp.read.return_value = json.dumps(body).encode("utf-8")
    return resp


def _all_callbacks(addon):
    """Drive every route the addon calls back on. Returns the Request objects sent."""
    sent = []

    def fake_urlopen(req, timeout=None):
        sent.append(req)
        if req.full_url.endswith("/intercept/hold"):
            return _fake_response({"action": "forward"})
        return _fake_response({"action": "pass"})

    with patch("mitmproxy_bridge.urllib.request.urlopen", side_effect=fake_urlopen):
        # Fire-and-forget POSTs, through the real background worker.
        addon._post_to_webhook({"url": "https://example.com/"})
        for path in ("/request-started", "/ws-start", "/ws-message", "/ws-end"):
            addon._post_to_ws_webhook(path, {"flowId": "f1"})
        addon._post_queue.join()
        # Blocking calls.
        addon._post_to_intercept({"phase": "request", "guid": "f1"})
        addon._post_to_hold({"flowId": "f1", "phase": "request"})
    return sent


EXPECTED_URLS = {
    "http://127.0.0.1:3000/v1/traffic/ingest",
    "http://127.0.0.1:3000/v1/traffic/request-started",
    "http://127.0.0.1:3000/v1/traffic/ws-start",
    "http://127.0.0.1:3000/v1/traffic/ws-message",
    "http://127.0.0.1:3000/v1/traffic/ws-end",
    "http://127.0.0.1:3000/v1/traffic/intercept",
    "http://127.0.0.1:3000/v1/intercept/hold",
}


@patch("mitmproxy_bridge.ctx")
def test_every_callback_sends_the_bridge_token(mock_ctx, monkeypatch):
    mock_ctx.options.node_webhook = WEBHOOK
    monkeypatch.setenv("DARKRIDE_BRIDGE_TOKEN", FAKE_TOKEN)
    sent = _all_callbacks(mitmproxy_bridge.DarkRideAddon())

    assert {r.full_url for r in sent} == EXPECTED_URLS
    for req in sent:
        h = _headers(req)
        assert h.get(HEADER) == FAKE_TOKEN, req.full_url
        assert h.get("content-type") == "application/json", req.full_url


@patch("mitmproxy_bridge.ctx")
def test_token_is_read_at_call_time(mock_ctx, monkeypatch):
    """A hot-reloaded or long-lived addon picks up the value in its environment now."""
    mock_ctx.options.node_webhook = WEBHOOK
    addon = mitmproxy_bridge.DarkRideAddon()
    monkeypatch.setenv("DARKRIDE_BRIDGE_TOKEN", "a" * 64)
    with patch("mitmproxy_bridge.urllib.request.urlopen", return_value=_fake_response({"action": "pass"})) as uo:
        addon._post_to_intercept({"phase": "request"})
    assert _headers(uo.call_args.args[0]).get(HEADER) == "a" * 64


@patch("mitmproxy_bridge.ctx")
def test_no_header_without_a_token(mock_ctx, monkeypatch):
    """Started without the secret (by hand): no header is sent, and the backend refuses."""
    mock_ctx.options.node_webhook = WEBHOOK
    monkeypatch.delenv("DARKRIDE_BRIDGE_TOKEN", raising=False)
    sent = _all_callbacks(mitmproxy_bridge.DarkRideAddon())
    assert {r.full_url for r in sent} == EXPECTED_URLS
    for req in sent:
        assert HEADER not in _headers(req), req.full_url


def test_token_never_lands_in_proxied_flows(monkeypatch):
    """The secret is for callbacks only: the helper is not used on the flow being proxied."""
    monkeypatch.setenv("DARKRIDE_BRIDGE_TOKEN", FAKE_TOKEN)
    src = open(mitmproxy_bridge.__file__, encoding="utf-8").read()
    # Only the three backend Request constructions use it.
    assert src.count("headers=_callback_headers()") == 3
    assert src.count("_callback_headers(") == 4  # 3 uses + the definition
    assert "BRIDGE_TOKEN_HEADER" not in src.split("def _callback_headers", 1)[1].split("\ndef ", 1)[1]


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q"]))
