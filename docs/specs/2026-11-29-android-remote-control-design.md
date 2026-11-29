# DarkRide Android companion: remote control — design

**Status:** draft for approval
**Date:** 2026-11-29
**Touches:** `backend/websocket/` (auth, live-stream input), `backend/auth/middleware.ts`, `backend/services/device-manager.ts` (busy reason), new Android app

## Intent

A human and an agent work the same DarkRide device together while reviewing or
debugging an app. The agent drives through MCP (Frida, traffic queries, APK
search) and reports findings in its own terminal. Some steps are faster by hand:
getting through a login, tapping to the screen that breaks, scrolling until a
request fires. The human wants to take those steps from their own phone, away
from a desk, with the device feeling close to the phone in their hand.

The phone is purely hands. Findings, traffic and analysis stay with the agent.

## Goals

1. Drive a DarkRide Android device fullscreen from an Android phone: real
   multi-touch, typing, hardware-style keys (back, home, recents, volume,
   power), clipboard paste.
2. Input that feels direct on a finger: no "tap lands late" lag from spawning
   `adb shell` per gesture, flings that fling, pinch that pinches.
3. A slim device list: which devices are online, what each is busy with
   (automation, capture, Frida), and one tap into the viewer.
4. Usable on mobile data: starts at a modest quality tier and lets the existing
   bitrate adapter take it from there.

## Non-goals

- Traffic, sessions, APK analysis, Frida or automation UIs on the phone.
- iOS target devices (WDA path). The app lists them but does not open them.
- Audio forwarding, file transfer, APK install.
- Parity with the web UI. The web UI stays the full tool.
- Reaching the host over the public internet. The app assumes the host is
  already reachable on a private network the user controls; it adds no tunnel,
  relay or discovery service.
- A device lock. Manual control never blocks or preempts an agent.

## Anti-goals (failure even if it "works")

- Touch that feels worse than the web viewer with a mouse.
- The app taking or holding a device "busy" claim, so the agent's automation or
  Frida run is refused or timed out because the human is looking.
- Credentials stored in plain prefs, logs or backups.
- A second streaming pipeline on the device that fights the existing scrcpy
  session (two encoders, port churn).

## Constraints

- Streams try minicap first and fall back to scrcpy (`startDeviceStream`,
  `live-stream.ts`). Minicap is skipped on API 33+, so every Android 13+ device
  streams via scrcpy, started with `control=true` and a control socket kept open
  (`DeviceStream.scrcpyControlSocket`). Today that socket only carries
  `RESET_VIDEO` (`h264/scrcpy-control.ts`). Input must reuse it.
- **Scope decision:** the app supports scrcpy-backed streams only. Minicap
  (API ≤ 32) and adb-polling streams show "not supported in the app" in the
  device list. Stream startup order is not changed, so the web UI is unaffected.
- On scrcpy 3.3.4 / Android 16 a `RESET_VIDEO` is a ~2 s capture reset, not a
  cheap IDR (`KEYFRAME_MIN_INTERVAL_MS` comment). Anything that triggers it on
  the hot input path makes touch worse.
- There is one encoder per device, shared by every viewer. `device-stream-set-tier`
  pins a tier stream-wide (disables auto-upstep) and restarts scrcpy, which drops
  the control socket for ~1–2 s for every viewer.
- Video reaches viewers as binary frames on `/ws` in wire format v2
  (`h264/wire-format.ts`): `[ver=2][msgType][captureTs u64][frameId u32][NAL]`.
- `/ws` authenticates only by the `darkride_sid` cookie
  (`websocket/index.ts`), and only enforces it when the users table is
  non-empty. HTTP already accepts `Bearer darkride_pat_…` (inline DB lookup in
  `auth/middleware.ts`) and `Bearer oauth_at_…` (`OAuthTokenManager`). An OAuth
  token with the `mcp` scope inherits the user's full scopes, so a narrowly
  scoped credential means a PAT.
- `authUser` is read once at connect; nothing re-validates a long-lived socket.
- The frame header timestamp is the host's send time
  (`stream-broadcaster.ts`), not device capture time; `raw_stream=true` drops
  scrcpy's PTS. The host does not know the encoded video size (scaled to
  `SCRCPY_MAX_SIZE`).
- `verifyOrigin` allows a missing `Origin` header, which a native client sends.
- The project is public and open source; the app must make no assumptions about
  any particular operator's network.
- Pinned scrcpy version: `SCRCPY_VERSION` in `services/vendor-manager`
  (3.3.4 at time of writing). Control message layouts are version-specific.

## Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | **Native Kotlin + Compose app.** Reads the existing H.264 WebSocket, decodes with `MediaCodec` onto a `SurfaceView`; input goes up the same socket and the host forwards it as scrcpy control messages. | New backend message types plus a new app. Best decode latency, true immersive fullscreen, owns back gesture and soft keyboard. | **Chosen.** |
| B | Make the web viewer mobile-friendly (installable PWA). | Cheapest, reuses `DeviceViewer.tsx`. Chrome keeps the back gesture, edge swipes and pull-to-refresh; soft keyboard fights a canvas. Fails "like my own phone". | Rejected. |
| C | Phone runs a scrcpy client directly through the ADB proxy. | Lowest latency, but bypasses DarkRide auth, busy state and bitrate handling, and needs an approved ADB key, which grants a shell on every proxied device, on a phone carried around. | Rejected. |

## Design

### Part 1 — Host (this repo)

#### 1.1 Bearer auth on `/ws`

On upgrade, if no valid session cookie is present, accept
`Authorization: Bearer darkride_pat_…` or `Bearer oauth_at_…`, producing the
same `authUser` shape the HTTP middleware builds (`via: 'apikey' | 'oauth'`,
effective scopes). Factor the bearer validation out of `auth/middleware.ts`
(PAT lookup + OAuth path) into one function both call, so the rules cannot
drift. Cookie auth is unchanged. A bad token closes with `4001`.

Bearer-authenticated sockets are re-validated every 60 s; a revoked or expired
token closes the socket with `4001`. Bearer sockets receive only an allow-list
of broadcast types, and channel subscriptions enforce their declared scopes, so
a devices-only key cannot read captured traffic. `device-stream-set-tier` moves
to `core.devices:manage`, since it restarts the stream for every viewer. This is what makes "revoke the lost
phone's PAT" actually cut it off. The app documents PATs as the credential.

Scopes: the stream and input actions keep whatever `requires` they have today;
the app's key needs exactly those. The design doc for the app lists them in its
setup screen so the user creates a narrowly scoped key.

#### 1.2 Native scrcpy input: `device-input`

New WS action `device-input`, one message per event:

```jsonc
{ "action": "device-input", "deviceId": "…", "events": [ <event>, … ] }
```

Batching lets the client send one frame's worth of moves in one message.

Event kinds. Coordinates are in **video frame pixels**, with `w`/`h` the
frame size the client is currently decoding (from `MediaCodec`'s output
format). The host passes them straight into scrcpy's position field; scrcpy
maps them to the display and ignores events whose size does not match the
current video size, which is the correct behaviour across rotation. The host
never needs to know the video size.

| kind | fields | scrcpy message |
|---|---|---|
| `touch` | `action` (`down`/`up`/`move`/`cancel`), `pointerId` (int), `x`, `y`, `w`, `h`, `pressure` (0–1) | `INJECT_TOUCH_EVENT` (multi-pointer via pointer id; `down`/`up` for secondary pointers map to `POINTER_DOWN`/`POINTER_UP` per Android `MotionEvent`, as scrcpy expects) |
| `scroll` | `x`, `y`, `w`, `h`, `hscroll`, `vscroll` | `INJECT_SCROLL_EVENT` |
| `key` | `action` (`down`/`up`), `keycode` (Android `KEYCODE_*`), `repeat`, `metaState` | `INJECT_KEYCODE` |
| `text` | `text` (UTF-8, ≤ 300 bytes per scrcpy limit; client splits longer) | `INJECT_TEXT` |
| `clipboard` | `text`, `paste` (bool) | `SET_CLIPBOARD` (sequence 0, no ack) |
| `back-or-screen-on` | `action` | `BACK_OR_SCREEN_ON` |

Implementation:

- `h264/scrcpy-control.ts` gains pure serializers, one per message type, with
  byte layouts taken from scrcpy's `ControlMessageReader.java` for the pinned
  version. Golden-byte tests per serializer. A test asserts `SCRCPY_VERSION`
  equals the version the layouts were written for, so a scrcpy bump fails CI
  until someone re-checks the layouts.
- A pure validator turns an untrusted JSON event into a typed event or a
  rejection (bounds-checked ints, `pointerId` range, finite coordinates,
  text length, unknown kinds rejected). Rejections are counted and logged at a
  rate limit, never thrown into the socket loop.
- Handler writes serialized bytes to `stream.scrcpyControlSocket`. Writes for
  one device go through a small per-device queue so bytes from concurrent
  viewers never interleave mid-message (the socket is a byte stream).
  `RESET_VIDEO` from the keyframe coordinator joins the same queue.
- `device-input` does **not** trigger the pre-emptive keyframe that
  `device-touch` does: on 3.3.4 it is a ~2 s capture reset. Keyframes are
  requested only by the client's gap detector.
- `device-input` keeps the device awake but must neither set busy nor refresh
  an existing busy claim. Today `recordInteraction` refreshes the busy
  timestamp (`device-manager.ts`); split it so human input cannot keep an
  abandoned agent claim alive past `MAX_BUSY_IDLE`.
- **Control socket state.** The host tracks it per stream and tells viewers:
  `{ type: 'device-input-state', deviceId, state: 'ready' | 'paused' | 'unavailable', reason }`.
  `paused` = scrcpy is restarting (tier change, congestion reset); `unavailable`
  = no control path for this stream (minicap, polling, iOS). Sent on change and
  once on join. While not `ready`, events are dropped, not queued (replaying a
  stale gesture is worse than losing it).
- **Cancel.** scrcpy only releases a pointer on `ACTION_UP`, so a `cancel`
  is written as CANCEL immediately followed by UP for the same pointer.
- **Viewer identity.** A client keeps one viewerId per viewer screen across
  reconnects. A `device-stream-start` with a viewerId bound to another socket
  releases that viewer's pointers and rebinds it; the server pings every 10 s
  and terminates sockets that miss two pongs, so a half-open socket cannot hold
  a finger down for long.
- **Stuck pointers.** The host tracks which pointer ids are down per stream.
  When the control socket returns after a pause, it injects `UP` for any it
  still holds before accepting new events. The app, on `paused`, cancels its
  local gesture and ignores the rest of that touch sequence until all fingers
  lift. A viewer disconnect also injects `UP` for that viewer's pointers.
- No fallback to `adb shell input`: that path is the latency this work removes.

`device-touch`, `device-swipe`, `device-nav`, `device-key` remain unchanged for
the web UI. Moving the web viewer onto `device-input` is a follow-up, not part
of this work.

#### 1.3 Capability advert

`device-stream-started` gains `input: 'scrcpy' | 'legacy' | 'none'` and
`video: 'h264' | 'jpeg' | 'none'`, derived from a stable per-stream video kind
(not process liveness, so a join during a restart still reads `scrcpy`).
`device-input-state` follows every `device-stream-started` and is the authority
for enabling input. The app marks likely-unsupported devices in its list from
platform and API level on its own; the host adds nothing to the list for this.

#### 1.4 Busy reason

`DeviceManager.markBusy` / `tryAcquireBusy` take an optional reason
(`'frida' | 'capture' | 'automation' | 'ai-tool' | 'other'`), stored alongside
the timestamp, and device status exposes `busyReason` next to `isBusy`. Every
existing caller passes its reason. Untagged callers report `'other'`.

#### 1.5 Clock sync

New action `time-sync`: client sends `{ t0 }`, host replies `{ t0, hostNow }`.
The app takes the median offset of 5 samples at connect and every 60 s
(`offset = hostNow − (t0 + t1)/2`), then reports **host-to-display latency** =
display time + offset − header send time. This is not glass-to-glass (device capture time is not on the wire);
the doc and the overlay label it honestly.

#### 1.6 Trace

Per device stream, the host counts `input.events`, `input.rejected`,
`input.dropped_paused`, `input.stuck_pointer_releases`, and logs one summary
line when a viewer leaves:
`input-summary <device> viewer=<id> events=… rejected=… dropped=… released=… dur=…`.

### Part 2 — Android app

**Repository:** a separate repository, `darkride-android`. This repo holds
only the host side (Part 1) and this design. The app depends on the host only
through the `/ws` contract above.

**Stack:** Kotlin, Jetpack Compose, single activity, minSdk 29, OkHttp
WebSocket, `MediaCodec` async mode onto a `SurfaceView`. No DI framework; a
small hand-wired `AppGraph`. Build, signing and release are owned by the app
repository.

**Module layout (one concern per package, testable in plain JVM where possible):**

- `wire/` — wire format v2 parser, frame-gap detector (pure).
- `video/` — `MediaCodec` decoder wrapper: configure from CONFIG (SPS/PPS),
  queue KEYFRAME/DELTA, reset on codec error, drop deltas until next keyframe
  after any gap or reset, request keyframe on gap (`device-stream-request-keyframe`).
- `input/` — maps Android `MotionEvent` to `device-input` events: view
  coordinates → video coordinates through the letterbox transform (pure,
  tested), pointer id tracking, move coalescing to at most one batch per
  display frame (`Choreographer`), cancel on lost focus.
- `net/` — one WebSocket per open device, auth header, reconnect with capped
  backoff on network change, re-`device-stream-start` and wait for keyframe on
  reconnect.
- `devices/` — device list from the REST API (via `restapi` over the same
  socket or plain HTTPS, builder's call), busy reason, online state.
- `settings/` — host URL + API key, stored with Android Keystore-backed
  encryption, excluded from backup.

**Screens:**

```
Setup                    Devices                      Viewer (immersive)
┌──────────────────┐     ┌──────────────────────┐     ┌──────────────────┐
│ Host URL         │     │ Pixel 7 Pro   ● online│     │                  │
│ [https://…     ] │     │   Frida attached      │     │  device screen   │
│ API key          │     │ Pixel 6       ● online│     │  edge to edge    │
│ [darkride_pat_…] │     │   idle                │     │                  │
│ Scopes needed: … │     │ Galaxy A54    ○ offline│    │                 ⟨│ ← edge handle
│ [ Test & save ]  │     └──────────────────────┘     └──────────────────┘
└──────────────────┘
```

- **Viewer:** immersive sticky fullscreen, screen kept on, orientation follows
  the stream's aspect. System back gesture → device `BACK`. A thin edge handle
  slides out a toolbar: home, recents, keyboard, paste clipboard, volume ±,
  power, quality tier (auto / low / high), stats overlay toggle, exit.
  An "agent busy: Frida" style chip shows the device's busy reason without
  blocking input. `device-input-unavailable` shows a clear banner.
- **Keyboard:** the viewer's container view provides the `InputConnection`.
  Printable ASCII/Latin-1 → `text` events; anything scrcpy cannot inject as key
  events (emoji, non-Latin scripts) → `clipboard` with paste, which overwrites
  the device clipboard; enter, backspace, arrows → `key` events.
- **Quality:** the app does not touch the tier on connect; the existing auto
  adapter handles it (in the remote case the phone is usually the only viewer).
  The toolbar's manual tier uses today's `device-stream-set-tier` semantics:
  it pins stream-wide and restarts scrcpy, and the toolbar says so.
- **Transport:** HTTPS by default. Cleartext `http://` is allowed only after an
  explicit per-host confirmation in setup (for hosts reached over an already
  encrypted private network). User-installed CAs are trusted for the configured
  host so a self-signed reverse proxy works.
- **Stats overlay:** fps decoded, frame gaps, keyframe requests, reconnects,
  input events sent, input state, and host-to-display latency (1.5).

### Measurable outcome

- Primary: the user completes a real flow on a farm device from the phone
  (log into an app, reach a target screen, trigger a request) without reaching
  for the laptop.
- Evidence: host `input-summary` lines show sessions with events, zero
  rejections and zero stuck-pointer releases outside restarts; the app's stats
  overlay shows host-to-display latency (p50/p95) and gap counts on wifi and on
  mobile data. Record both in the PR.

## Testing

- **Host (vitest, gate lane):** golden bytes for every serializer; validator
  accept/reject table; per-device write queue never interleaves two messages
  under concurrent writers; `/ws` bearer auth accepts PAT and OAuth, rejects
  revoked, expired and malformed tokens, cookie path unchanged; re-validation
  closes a socket after revoke; input-state transitions across a simulated
  scrcpy restart; stuck-pointer `UP` injection on resume and on viewer
  disconnect; `device-input` never refreshes busy; busy reason recorded per
  caller; capability advert; time-sync reply.
- **App (JVM unit, gate lane):** wire parser incl. version mismatch; gap
  detector; letterbox coordinate mapping in both orientations; pointer tracking
  for multi-touch sequences; move coalescing; reconnect state machine;
  text splitting at the scrcpy limit.
- **App (instrumented):** decode a recorded H.264 fixture (CONFIG + IDR + P
  frames) through the real `MediaCodec` path; decoder recovers after an injected
  gap.
- **End to end:** manual checklist in `docs/testing-video-pipeline.md` style,
  run against a real device: tap, long-press, drag, fling, pinch, type, paste,
  back, home, network switch mid-session.
- **Evals:** none. Nothing here calls a model, so there is no latent-space
  behaviour to evaluate.

## Left to the builder

- Whether the device list uses `restapi` over the socket or plain HTTPS.
- Exact toolbar iconography and layout.
- Reconnect backoff constants and the metered-network tier choice.
- Whether `device-input` gets its own scope or reuses the existing
  device-control scope (prefer reuse unless the existing one is broader than
  input).
