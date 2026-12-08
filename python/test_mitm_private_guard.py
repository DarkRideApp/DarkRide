"""
Tests for mitm_private_guard.py, the addon that keeps DarkRide's server-side
TLS-profile proxies off private and internal addresses.

Nothing here connects anywhere but 127.0.0.1. The unit tests script the
resolver; the end-to-end test runs a real mitmdump whose resolver is stubbed
to answer 127.0.0.1 for every name.
"""
import asyncio
import os
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch

import pytest
from mitmproxy.connection import ConnectionState, Server
from mitmproxy.proxy.server_hooks import ServerConnectionHookData

sys.path.insert(0, os.path.dirname(__file__))

import mitm_private_guard  # noqa: E402
from mitm_private_guard import PRIVATE_ADDRESS_ERROR, PrivateAddressGuard, is_private_ip  # noqa: E402

HERE = Path(__file__).parent


@pytest.mark.parametrize("ip", [
    "127.0.0.1", "10.0.0.5", "172.16.0.1", "192.168.100.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "::1", "::", "fe80::1", "fd12::1", "::ffff:127.0.0.1", "::ffff:0:127.0.0.1", "::127.0.0.1",
    "64:ff9b::7f00:1", "64:ff9b:1::1", "2001:db8::1", "2002:7f00:1::", "2002:a9fe:a9fe::", "fe80::1%eth0",
])
def test_private_addresses(ip):
    assert is_private_ip(ip)


@pytest.mark.parametrize("ip", ["198.51.100.7", "203.0.113.9", "2606:4700::1111", "::ffff:198.51.100.7", "2002:c633:6407::1"])
def test_public_addresses(ip):
    assert not is_private_ip(ip)


class ScriptedResolver:
    """Each lookup of a name takes the next answer; the last one repeats."""

    def __init__(self, answers):
        self.answers = {k: list(v) for k, v in answers.items()}
        self.calls = []

    async def __call__(self, host, port, **_kw):
        self.calls.append(host)
        seq = self.answers.get(host)
        if not seq:
            raise socket.gaierror(socket.EAI_NONAME, "Name or service not known")
        addr = seq.pop(0) if len(seq) > 1 else seq[0]
        family = socket.AF_INET6 if ":" in addr else socket.AF_INET
        return [(family, socket.SOCK_STREAM, 6, "", (addr, port))]


class FakeProbe:
    """Stands in for the guard's TCP probe: records each address tried; the ones in `down` refuse."""

    def __init__(self, down=()):
        self.down = set(down)
        self.tried = []

    async def __call__(self, host, port, **_kw):
        self.tried.append(host)
        if host in self.down:
            raise ConnectionRefusedError(f"refused {host}")

        class Writer:
            def close(self):
                pass

            async def wait_closed(self):
                pass

        return None, Writer()


def _connect(guard, server, resolver, probe=None):
    data = ServerConnectionHookData(client=None, server=server)
    probe = probe or FakeProbe()

    async def go():
        loop = asyncio.get_running_loop()
        with patch.object(loop, "getaddrinfo", resolver), patch.object(mitm_private_guard.asyncio, "open_connection", probe):
            await guard.server_connect(data)

    with patch.object(mitm_private_guard.ctx, "log", create=True):
        asyncio.run(go())
    return probe


def test_rebinding_name_is_pinned_to_the_address_that_was_checked():
    # First answer public, second loopback: the second lookup is the one a rebinding attack needs.
    resolver = ScriptedResolver({"rebind.example": ["198.51.100.7", "127.0.0.1"]})
    guard = PrivateAddressGuard()
    server = Server(address=("rebind.example", 443))
    _connect(guard, server, resolver)
    assert server.error is None
    assert server.address == ("198.51.100.7", 443)  # mitmproxy connects here, with no lookup of its own
    assert resolver.calls == ["rebind.example"]

    # Once connected the name comes back, so SNI, certificate checks and client-cert matching see it.
    server.state = ConnectionState.OPEN
    guard.server_connected(ServerConnectionHookData(client=None, server=server))
    assert server.address == ("rebind.example", 443)


def test_name_that_resolves_privately_is_refused():
    for answer in ("127.0.0.1", "10.0.0.5", "169.254.169.254", "fd12::1"):
        server = Server(address=("intranet.example", 80))
        _connect(PrivateAddressGuard(), server, ScriptedResolver({"intranet.example": [answer]}))
        assert server.error == PRIVATE_ADDRESS_ERROR, answer


def _answers(*addresses):
    async def resolve(host, port, **_kw):
        return [(socket.AF_INET6 if ":" in a else socket.AF_INET, socket.SOCK_STREAM, 6, "", (a, port)) for a in addresses]
    return resolve


def test_any_private_answer_among_several_is_refused_before_anything_connects():
    server = Server(address=("mixed.example", 80))
    probe = _connect(PrivateAddressGuard(), server, _answers("198.51.100.7", "::1"))
    assert server.error == PRIVATE_ADDRESS_ERROR
    assert probe.tried == []


def test_tries_each_checked_address_in_order_and_pins_the_first_that_answers():
    server = Server(address=("multi.example", 443))
    probe = _connect(PrivateAddressGuard(), server, _answers("198.51.100.7", "2001:4860::1", "203.0.113.9"),
                     FakeProbe(down={"198.51.100.7"}))
    assert probe.tried == ["198.51.100.7", "2001:4860::1"]
    assert server.error is None and server.address == ("2001:4860::1", 443)


def test_refuses_with_a_connect_error_when_no_checked_address_answers():
    server = Server(address=("dark.example", 443))
    probe = _connect(PrivateAddressGuard(), server, _answers("198.51.100.7", "203.0.113.9"),
                     FakeProbe(down={"198.51.100.7", "203.0.113.9"}))
    assert probe.tried == ["198.51.100.7", "203.0.113.9"]
    assert server.error == "cannot connect to dark.example:443: no address answered"
    assert server.address == ("dark.example", 443)


def test_name_entry_is_dropped_on_disconnect_and_keyed_by_connection_id():
    guard = PrivateAddressGuard()
    server = Server(address=("public.example", 80))
    _connect(guard, server, ScriptedResolver({"public.example": ["198.51.100.7"]}))
    assert guard._names == {server.id: "public.example"}
    guard.server_disconnected(ServerConnectionHookData(client=None, server=server))
    assert guard._names == {}
    assert server.address == ("public.example", 80)


def test_upstream_proxy_connection_is_skipped_and_logged():
    guard = PrivateAddressGuard()
    server = Server(address=("127.0.0.1", 80))
    server.via = ("http", ("198.51.100.7", 8080))
    data = ServerConnectionHookData(client=None, server=server)
    with patch.object(mitm_private_guard.ctx, "log", create=True) as log:
        asyncio.run(guard.server_connect(data))
    assert server.error is None
    assert "upstream proxy" in log.warn.call_args.args[0]


def test_private_ip_literal_is_refused_and_public_one_left_alone():
    resolver = ScriptedResolver({})
    private = Server(address=("127.0.0.1", 80))
    _connect(PrivateAddressGuard(), private, resolver)
    assert private.error == PRIVATE_ADDRESS_ERROR
    public = Server(address=("198.51.100.7", 80))
    _connect(PrivateAddressGuard(), public, resolver)
    assert public.error is None and public.address == ("198.51.100.7", 80)
    assert resolver.calls == []


def test_unresolvable_name_is_refused_rather_than_left_to_a_second_lookup():
    server = Server(address=("nowhere.example", 80))
    _connect(PrivateAddressGuard(), server, ScriptedResolver({}))
    assert server.error and "cannot resolve nowhere.example" in server.error


def test_name_is_restored_when_the_connect_fails():
    guard = PrivateAddressGuard()
    server = Server(address=("public.example", 80))
    _connect(guard, server, ScriptedResolver({"public.example": ["198.51.100.7"]}))
    guard.server_connect_error(ServerConnectionHookData(client=None, server=server))
    assert server.address == ("public.example", 80)


# ── End to end through a real mitmdump ─────────────────────────────

# Loaded before the guard: every name resolves to 127.0.0.1 inside mitmdump, as a rebinding
# name would on its second lookup. The Node side's own check is assumed to have seen a public answer.
DNS_STUB = '''
import asyncio, socket
async def _getaddrinfo(self, host, port, *a, **kw):
    try:
        socket.inet_pton(socket.AF_INET, host)
        addr = host
    except OSError:
        addr = "127.0.0.1"
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (addr, port))]
asyncio.BaseEventLoop.getaddrinfo = _getaddrinfo
'''


class _Recorder(BaseHTTPRequestHandler):
    hits = []

    def do_GET(self):  # noqa: N802
        _Recorder.hits.append(self.path)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"internal-only")

    def log_message(self, *_a):
        pass


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _through_proxy(proxy_port, target):
    """CONNECT to target through the proxy, then GET /secret in the tunnel. Returns the proxy's CONNECT status line."""
    with socket.create_connection(("127.0.0.1", proxy_port), timeout=10) as s:
        s.sendall(f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n".encode())
        reply = s.recv(4096).decode(errors="replace")
        status = reply.split("\r\n", 1)[0]
        if " 200 " in status:
            s.sendall(f"GET /secret HTTP/1.1\r\nHost: {target}\r\nConnection: close\r\n\r\n".encode())
            while s.recv(4096):
                pass
        return status


@pytest.fixture
def mitmdump_with(tmp_path):
    mitmdump = Path(sys.executable).parent / "mitmdump"
    if not mitmdump.exists():
        pytest.skip("mitmdump is not installed next to this Python")
    stub = tmp_path / "dns_stub.py"
    stub.write_text(DNS_STUB)
    procs = []

    def start(*scripts, options=()):
        port = _free_port()
        args = [str(mitmdump), "--set", f"confdir={tmp_path}", "--listen-host", "127.0.0.1",
                "--listen-port", str(port), "-s", str(stub)]
        for script in scripts:
            args += ["-s", str(script)]
        for option in options:
            args += ["--set", option]
        proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        procs.append(proc)
        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                socket.create_connection(("127.0.0.1", port), timeout=0.5).close()
                return port
            except OSError:
                time.sleep(0.1)
        raise RuntimeError("mitmdump did not start")

    yield start
    for proc in procs:
        proc.terminate()
        proc.wait(timeout=10)


@pytest.fixture
def loopback_server():
    _Recorder.hits = []
    server = HTTPServer(("127.0.0.1", 0), _Recorder)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield server.server_address[1]
    server.shutdown()


def test_real_mitmdump_refuses_a_name_that_resolves_to_loopback(mitmdump_with, loopback_server):
    proxy = mitmdump_with(HERE / "mitm_private_guard.py")
    status = _through_proxy(proxy, f"rebind.example:{loopback_server}")
    assert " 502 " in status
    assert _Recorder.hits == []


def test_real_mitmdump_without_the_guard_reaches_loopback(mitmdump_with, loopback_server):
    # The control: the same request through the same proxy, without the guard, reaches the loopback server.
    proxy = mitmdump_with()
    assert " 200 " in _through_proxy(proxy, f"rebind.example:{loopback_server}")
    assert _Recorder.hits == ["/secret"]


# Test-only addon: lets the loopback test server through the guard (it is private, and the guard is right
# to refuse it in production). It reaches the guard through the addon chain of this mitmdump process only.
LOOPBACK_ALLOWED = '''
from mitmproxy import ctx
class LetTheLoopbackTestServerThrough:
    def running(self):
        guard = ctx.master.addons.get("privateaddressguard")
        strict = guard.is_private
        guard.is_private = lambda ip: ip != "127.0.0.1" and strict(ip)
addons = [LetTheLoopbackTestServerThrough()]
'''


def _self_signed(tmp_path, name):
    import datetime
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName(name)]), critical=False)
            .sign(key, hashes.SHA256()))
    cert_path, key_path = tmp_path / "server.crt", tmp_path / "server.key"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                           serialization.NoEncryption()))
    return cert_path, key_path


@pytest.fixture
def tls_server(tmp_path):
    """A TLS server on 127.0.0.1 that records the SNI of each handshake and the request lines it gets."""
    import ssl

    cert, key = _self_signed(tmp_path, "public.example")
    seen = {"sni": [], "requests": []}
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    context.set_alpn_protocols(["http/1.1"])
    context.sni_callback = lambda _sock, name, _ctx: seen["sni"].append(name)
    listener = socket.create_server(("127.0.0.1", 0))
    stop = threading.Event()

    def serve():
        listener.settimeout(0.2)
        while not stop.is_set():
            try:
                conn, _ = listener.accept()
            except OSError:
                continue
            try:
                with context.wrap_socket(conn, server_side=True) as tls:
                    tls.settimeout(5)
                    request = tls.recv(4096).decode(errors="replace")
                    seen["requests"].append(request.split("\r\n", 1)[0])
                    tls.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\npublic ok")
            except (OSError, ssl.SSLError):
                pass  # the guard's reachability probe connects and closes without a handshake

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    yield listener.getsockname()[1], seen
    stop.set()
    thread.join(timeout=5)
    listener.close()


def test_real_mitmdump_with_the_bridge_pins_tls_and_keeps_the_name_as_sni(mitmdump_with, tls_server, tmp_path):
    import ssl

    port, seen = tls_server
    hook = tmp_path / "loopback_allowed.py"
    hook.write_text(LOOPBACK_ALLOWED)
    # The same scripts, in the same order and with the same options, as ServerMitmproxyPool.spawnArgs()
    # (backend/services/server-mitmproxy-pool.ts; its test pins that order), after the two test-only addons.
    proxy = mitmdump_with(hook, HERE / "mitm_private_guard.py", HERE / "mitmproxy_bridge.py",
                          options=["node_webhook=", "tls_profile=chrome"])

    with socket.create_connection(("127.0.0.1", proxy), timeout=15) as raw:
        raw.sendall(f"CONNECT public.example:{port} HTTP/1.1\r\nHost: public.example:{port}\r\n\r\n".encode())
        assert " 200 " in raw.recv(4096).decode(errors="replace").split("\r\n", 1)[0]
        client = ssl.create_default_context()
        client.check_hostname = False
        client.verify_mode = ssl.CERT_NONE
        client.minimum_version = ssl.TLSVersion.TLSv1_2
        with client.wrap_socket(raw, server_hostname="public.example") as tls:
            tls.sendall(b"GET /hello HTTP/1.1\r\nHost: public.example\r\nConnection: close\r\n\r\n")
            body = b""
            while chunk := tls.recv(4096):
                body += chunk

    assert body.startswith(b"HTTP/1.1 200") and body.endswith(b"public ok")
    assert seen["requests"] == ["GET /hello HTTP/1.1"]
    assert seen["sni"] == ["public.example"]  # the name, not 127.0.0.1
