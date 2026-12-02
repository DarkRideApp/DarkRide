"""
mitmproxy addon for a phone's always-on capture tunnel while nothing is
being captured (iOS, see backend/services/ios/ios-capture-tunnel.ts).

DarkRide runs mitmdump in WireGuard mode with this addon and
`--ignore-hosts .*`: every connection is forwarded untouched, nothing is
decrypted and nothing is recorded, so the phone keeps its internet through
the tunnel. Starting a capture swaps this process for one running
mitmproxy_bridge.py on the same port and keys.

It prints the two lines DarkRide's process manager reads, as the bridge does:
"[DarkRide] READY" once listening, and "[DarkRide] CLIENT" when the phone
connects (at most every few seconds).
"""
import time

from mitmproxy import ctx

CLIENT_REPORT_EVERY_S = 5.0


class Passthrough:
    def __init__(self):
        self._last_client_report = float("-inf")

    def running(self):
        ctx.log.info("[DarkRide] READY")

    def client_connected(self, client):
        now = time.monotonic()
        if now - self._last_client_report >= CLIENT_REPORT_EVERY_S:
            self._last_client_report = now
            ctx.log.info("[DarkRide] CLIENT")


addons = [Passthrough()]
