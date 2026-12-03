import os
import sys
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))

import mitm_passthrough  # noqa: E402
import mitmproxy_bridge  # noqa: E402


def _logged(addon_module, calls):
    with patch.object(addon_module.ctx, "log", create=True) as log:
        calls()
        return [c.args[0] for c in log.info.call_args_list]


def test_passthrough_says_ready():
    addon = mitm_passthrough.Passthrough()
    assert _logged(mitm_passthrough, addon.running) == ["[DarkRide] READY"]


def test_passthrough_reports_clients_at_most_every_few_seconds():
    addon = mitm_passthrough.Passthrough()
    clock = iter([100.0, 101.0, 106.0])
    with patch.object(mitm_passthrough.time, "monotonic", lambda: next(clock)):
        lines = _logged(mitm_passthrough, lambda: [addon.client_connected(None) for _ in range(3)])
    assert lines == ["[DarkRide] CLIENT", "[DarkRide] CLIENT"]


def test_bridge_reports_clients_the_same_way():
    addon = mitmproxy_bridge.DarkRideAddon()
    clock = iter([50.0, 52.0, 55.5])
    with patch.object(mitmproxy_bridge.time, "monotonic", lambda: next(clock)):
        lines = _logged(mitmproxy_bridge, lambda: [addon.client_connected(None) for _ in range(3)])
    assert lines == ["[DarkRide] CLIENT", "[DarkRide] CLIENT"]
