# Device input protocol

Wire contract between the host and native clients (the Android remote-control app) for viewing and driving a device over the `/ws` WebSocket.

## Wire contract

Connection: `GET /ws` upgrade with `Authorization: Bearer darkride_pat_…` (or `oauth_at_…`). No `Origin` header needed. Bad token → socket opens then closes `4001`. Bearer sockets are re-validated every 60 s (close `4001`); a socket whose re-validated scopes no longer include `core.devices:read` gets `device-stream-stopped {reason: "stopped"}` for each stream it was viewing, and its pointers and keys are released. The server pings every 10 s and terminates a socket that misses 2 pongs.

Client → host (JSON text):

```jsonc
{ "action": "device-stream-start", "deviceId": "<id>", "viewerId": "<uuid>" }     // existing; idempotent per viewerId
{ "action": "device-stream-stop", "deviceId": "<id>", "viewerId": "<uuid>" }      // existing
{ "action": "device-stream-request-keyframe", "deviceId": "<id>", "viewerId": "<uuid>", "reason": "gap"|"decode-error"|"watchdog" } // existing
{ "action": "device-stream-set-tier", "deviceId": "<id>", "tier": "auto"|0|1|2|3|4 }  // existing; 0 = 8 Mbps … 4 = 500 kbps; "auto" only clears a pin
{ "action": "device-input", "deviceId": "<id>", "viewerId": "<uuid>", "events": [ /* 1..64; [] ignored */ ] }
{ "action": "time-sync", "t0": <client epoch ms> }
```

`events[]` kinds (ints are integers; coordinates are video-frame pixels; `w`/`h` = size of the video the client is decoding):

```jsonc
{ "kind": "touch", "action": "down"|"up"|"move"|"cancel", "pointerId": 0..9, "x": int, "y": int, "w": 1..65535, "h": 1..65535, "pressure": 0..1 /* optional: down/move 1, up 0 */ }
{ "kind": "scroll", "x": int, "y": int, "w": int, "h": int, "hscroll": -16..16 /* float */, "vscroll": -16..16 /* float */ }
{ "kind": "key", "action": "down"|"up", "keycode": 0..400, "repeat": 0..1000, "metaState": int32 }
{ "kind": "text", "text": "<1..300 UTF-8 bytes; scrcpy drops characters without a key mapping, so clients send only printable ASCII/Latin-1 here>" }
{ "kind": "clipboard", "text": "<1..65536 UTF-8 bytes>", "paste": bool }   // overwrites the device clipboard
{ "kind": "back-or-screen-on", "action": "down"|"up" }
```

Touch x/y outside `[0,w-1]×[0,h-1]` are clamped, not rejected.

Host → client (JSON text; clients must ignore unknown `type`s and unknown fields):

```jsonc
{ "type": "startup-progress", "phase": "...", "message": "..." }                           // existing, first message
{ "type": "device-stream-started", "deviceId", "banner", "liveVideo", "backend": "scrcpy"|"minicap"|"polling"|"wda-polling", "video": "h264"|"jpeg"|"none", "input": "scrcpy"|"legacy"|"none", "screenWidth", "screenHeight" }
{ "type": "device-input-state", "deviceId", "state": "ready"|"paused"|"unavailable", "reason": "restart"|"starting"|"backend-wda"|"backend-minicap"|"backend-polling"|"fallback-polling"|"no-control-socket"|"stopped"|"no-stream"|null }
{ "type": "device-stream-stopped", "deviceId", "reason": "device-offline"|"restarted"|"idle"|"stopped" }
{ "type": "video-reset", "deviceId", "reason": "congestion"|"manual", "newBitrate" }      // existing
{ "type": "video-config-change", ... }                                                      // existing
{ "type": "time-sync", "t0": <echoed>, "hostNow": <host epoch ms> }
{ "type": "error", "error": "<text>", ... }                                                 // existing; "Insufficient scope" carries required/missing (["core.admin:*"] for an action that declares no scope)
```

A `device-stream-restart` that fails sends the requester an `error` and every other viewer `device-stream-stopped {reason: "stopped"}` after the `restarted` one.

Pointers: at most 10 are held down on a device at once, across all viewers (scrcpy's limit). A `down` for a new pointer beyond that is dropped and counted; its later `move`/`up` are dropped as unheld. Held pointers and keys are always released: by the viewer, when the viewer leaves, when input is next ready, or, when a stream ends with input paused or unavailable (no control socket to write to), by the device's next stream before it first reports `ready`.

Unsubscribed broadcasts a token socket without `core.admin:*` receives: `startup-progress` and `system:restarting`, plus `device-status` and `busy-timeout-warning` when it holds `core.devices:read`. Stream messages go to a stream's viewers only.

`device-input-state` is the authority for enabling input; `started.input` is a hint. It is sent after every `device-stream-started` and on every change. Binary frames (wire v2) may arrive before `device-stream-started` (cached CONFIG is sent on join). frameIds start at 1 per viewer, wrap `0xFFFFFFFF → 1`, and may restart at 1 after a scrcpy restart; clients treat a large backward jump as a reset. iOS streams send `device-input-state {unavailable, backend-wda}`. They take the legacy `device-touch` events instead and act on each gesture when its `up` arrives (a tap, a long press held 0.5 s, or a swipe), and send `device-touch-state {deviceId, available, reason?}` after `device-stream-started` and when touch comes up, plus `device-touch-error {deviceId, gesture, error}` when a gesture fails.

Clock: `offset = hostNow − (t0 + t1)/2`; host→display latency = `displayedAtClient + offset − frameSentAtHost`.

`GET /v1/device/list` items gain `busyReason: "frida"|"capture"|"automation"|"other"|null`. `GET /v1/auth/me` gains `effectiveScopes: string[]` (for bearer callers: the key's effective scopes; for cookie callers: the user's scopes).

viewerId lifetime: a client keeps one viewerId per viewer screen across reconnects. When `device-stream-start` arrives with a viewerId already bound to a different socket, the host releases that viewer's pointers and rebinds it to the new socket. A socket's close releases only viewers still bound to it.

