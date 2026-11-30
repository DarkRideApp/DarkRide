# Android remote control: host side — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a native client drive scrcpy-backed devices with real multi-touch, keys, text and clipboard, authenticated by a PAT on `/ws`, without ever leaving a finger stuck on the device.

**Architecture:** Pure modules under `backend/websocket/h264/` serialize scrcpy control messages, validate untrusted input events, and own the per-device control channel (write path, pointer tracking per viewer, input state). `live-stream.ts` only wires them to sockets and lifecycle events. Auth gains one shared bearer validator used by the HTTP middleware and the `/ws` upgrade, plus a broadcast/subscription filter for bearer sockets. `DeviceManager` gains a busy reason and a human-input path that never refreshes busy.

**Tech Stack:** TypeScript, Node, `ws`, vitest, drizzle/better-sqlite3.

**Spec:** `docs/specs/2026-11-29-android-remote-control-design.md`

## Global Constraints

- This repo is PUBLIC. Commits, comments and docs describe upstream behaviour and the fix only: no operator hosts, networks, private trackers or session links.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- scrcpy version is `SCRCPY_VERSION` = `3.3.4` (`backend/services/vendor-manager.ts`). Byte layouts below are from scrcpy v3.3.4 `app/src/control_msg.c`, `server/.../control/ControlMessageReader.java`, `Controller.java`. All multi-byte ints big-endian.
- Gate per task: `npx vitest run <the task's test files>`; before each commit `npm run typecheck && npm run lint`. Task 7 runs the full `npm test`.
- Existing actions `device-touch`, `device-swipe`, `device-nav`, `device-key` keep their behaviour.
- New WS actions `device-input` and `time-sync` are registered inside `registerLiveStreamEndpoints`. `device-input` requires `core.devices:manage`; `time-sync` requires nothing beyond an accepted socket.
- `device-stream-set-tier` changes from `core.devices:read` to `core.devices:manage` (it restarts scrcpy for every viewer). Call this out in the CHANGELOG.
- The `device-input` handler is synchronous from JSON parse to the last `write` (no `await`), because `index.ts` dispatches messages with an async listener that does not serialise them.
- Input events are dropped, never queued, while the control channel is not `ready`.
- `device-input` never triggers a keyframe request and never refreshes a busy claim.
- A RESET_VIDEO is never written before the first H.264 frame of the current scrcpy run (scrcpy 3.3.4 NPEs). All keyframe paths go through `ControlChannel.sendResetVideo()`.

### Wire contract (consumed by the `darkride-android` app; Task 5 copies this verbatim to `docs/device-input-protocol.md`)

Connection: `GET /ws` upgrade with `Authorization: Bearer darkride_pat_…` (or `oauth_at_…`). No `Origin` header needed. Bad token → socket opens then closes `4001`. Bearer sockets are re-validated every 60 s (close `4001`). The server pings every 10 s and terminates a socket that misses 2 pongs.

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
{ "type": "error", "error": "<text>", ... }                                                 // existing; "Insufficient scope" carries required/missing
```

`device-input-state` is the authority for enabling input; `started.input` is a hint. It is sent after every `device-stream-started` and on every change. Binary frames (wire v2) may arrive before `device-stream-started` (cached CONFIG is sent on join). frameIds start at 1 per viewer, wrap `0xFFFFFFFF → 1`, and may restart at 1 after a scrcpy restart; clients treat a large backward jump as a reset. iOS streams send `device-input-state {unavailable, backend-wda}`.

Clock: `offset = hostNow − (t0 + t1)/2`; host→display latency = `displayedAtClient + offset − frameSentAtHost`.

`GET /v1/device/list` items gain `busyReason: "frida"|"capture"|"automation"|"other"|null`. `GET /v1/auth/me` gains `effectiveScopes: string[]` (for bearer callers: the key's effective scopes; for cookie callers: the user's scopes).

viewerId lifetime: a client keeps one viewerId per viewer screen across reconnects. When `device-stream-start` arrives with a viewerId already bound to a different socket, the host releases that viewer's pointers and rebinds it to the new socket. A socket's close releases only viewers still bound to it.

### scrcpy byte layouts (v3.3.4) — verified against `control_msg.c`

| Message | Bytes |
|---|---|
| INJECT_KEYCODE (0) | `[0]=0 [1]=action u8 (down 0, up 1) [2..5]=keycode i32 [6..9]=repeat i32 [10..13]=metaState i32` → 14 |
| INJECT_TEXT (1) | `[0]=1 [1..4]=len u32 [5..]=utf8` |
| INJECT_TOUCH_EVENT (2) | `[0]=2 [1]=action u8 (down 0, up 1, move 2, cancel 3) [2..9]=pointerId i64 [10..13]=x i32 [14..17]=y i32 [18..19]=w u16 [20..21]=h u16 [22..23]=pressure u16fp [24..27]=actionButton i32 = 0 [28..31]=buttons i32 = 0` → 32 |
| INJECT_SCROLL_EVENT (3) | `[0]=3 [1..4]=x [5..8]=y [9..10]=w [11..12]=h [13..14]=i16fp(h/16) [15..16]=i16fp(v/16) [17..20]=buttons i32 = 0` → 21 |
| BACK_OR_SCREEN_ON (4) | `[0]=4 [1]=action u8` → 2 |
| SET_CLIPBOARD (9) | `[0]=9 [1..8]=sequence u64 = 0 [9]=paste u8 [10..13]=len u32 [14..]=utf8` |
| RESET_VIDEO (17) | `[0]=0x11` → 1 |

`u16fp(f)` = `min(floor(f·65536), 0xffff)`. `i16fp(f)`, f ∈ [-1,1] = `clamp(trunc(f·32768), -0x8000, 0x7fff)`.

scrcpy server facts the design relies on: it turns a `down`/`up` of a non-first pointer into `ACTION_POINTER_DOWN/UP` itself; it ignores positional events whose `w`/`h` differ from the current video size *before* touching pointer state; it marks a pointer up only on `ACTION_UP` (a `CANCEL` leaves it held); before the first frame it has no display mapping.

## Review Focus

1. **Phone drops off the network mid-drag and reconnects** (half-open socket, same viewerId): the old finger lifts before the new `down` — test `same viewerId from new socket releases old pointers before new down` (Task 5) + ping termination test (Task 6).
2. **scrcpy restarts mid-drag** (tier change, unlock crash): no stuck finger after resume, no RESET_VIDEO before first frame — tests `resume releases held pointers once capture is ready` (Task 3), `unexpected scrcpy death then respawn stays paused, not unavailable` (Task 5).
3. **Device rotates mid-gesture**: synthetic UPs use the latest size so scrcpy does not ignore them — test `release uses lastSize after a size change` (Task 3).
4. **System takes the gesture (edge back swipe → client sends `cancel`)**: device ends with no pointer held — test `cancel writes CANCEL then UP and clears held` (Task 3).
5. **A devices-only PAT tries to read traffic over `/ws`**: unfiltered broadcasts and unscoped channel subscriptions are denied for bearer sockets — tests in Task 6.

---

### Task 1: scrcpy control message serializers

**Files:**
- Modify: `backend/websocket/h264/scrcpy-control.ts` (also fix the stale `v3.3.1` comment → `v3.3.4`)
- Test: `backend/websocket/h264/scrcpy-control.test.ts`

**Interfaces:**
- Produces (all return `Buffer`):
  - `serializeKeycode(action: 0|1, keycode: number, repeat: number, metaState: number)`
  - `serializeText(text: string)` — throws `RangeError` if UTF-8 length is 0 or > 300
  - `serializeTouch(action: 0|1|2|3, pointerId: bigint, x: number, y: number, w: number, h: number, pressure: number)`
  - `serializeScroll(x: number, y: number, w: number, h: number, hscroll: number, vscroll: number)`
  - `serializeBackOrScreenOn(action: 0|1)`
  - `serializeSetClipboard(text: string, paste: boolean)` — sequence always 0
  - `serializeResetVideo()` = `Buffer.from([RESET_VIDEO_BYTE])`
  - `export const SCRCPY_LAYOUT_VERSION = '3.3.4'`

- [ ] **Step 1: Write failing tests.** Golden bytes per serializer:

```ts
it('touch down pointer 0 at (100,200) in 450x900, pressure 1', () => {
  expect(serializeTouch(0, 0n, 100, 200, 450, 900, 1).toString('hex')).toBe(
    '02' + '00' + '0000000000000000' + '00000064' + '000000c8' + '01c2' + '0384' + 'ffff' + '00000000' + '00000000');
});
it('keycode BACK(4) down', () => expect(serializeKeycode(0, 4, 0, 0).toString('hex')).toBe('00' + '00' + '00000004' + '00000000' + '00000000'));
it('scroll vscroll -1 → bytes 15..16 = f800', ...);
it('pressure 0.5 → 0x8000', ...);
it('text counts UTF-8 bytes', ...);       // 'é'.repeat(150) ok (300 B); 'é'.repeat(151) throws; '' throws
it('set clipboard paste=true', ...);      // '09' + '0000000000000000' + '01' + len + utf8
it('reset video is 0x11', ...);
it('layout version matches pinned scrcpy', () => expect(SCRCPY_LAYOUT_VERSION).toBe(SCRCPY_VERSION));
```

- [ ] **Step 2:** `npx vitest run backend/websocket/h264/scrcpy-control.test.ts` → FAIL.
- [ ] **Step 3:** Implement with `Buffer.alloc` + `writeInt32BE` / `writeUInt16BE` / `writeBigInt64BE`.
- [ ] **Step 4:** Re-run → PASS.
- [ ] **Step 5:** Commit `feat(stream): scrcpy control message serializers`.

### Task 2: Input event validator

**Files:**
- Create: `backend/websocket/h264/input-events.ts`
- Test: `backend/websocket/h264/input-events.test.ts`

**Interfaces:**
- Produces:

```ts
export type InputEvent =
  | { kind: 'touch'; action: 'down'|'up'|'move'|'cancel'; pointerId: number; x: number; y: number; w: number; h: number; pressure: number }
  | { kind: 'scroll'; x: number; y: number; w: number; h: number; hscroll: number; vscroll: number }
  | { kind: 'key'; action: 'down'|'up'; keycode: number; repeat: number; metaState: number }
  | { kind: 'text'; text: string }
  | { kind: 'clipboard'; text: string; paste: boolean }
  | { kind: 'back-or-screen-on'; action: 'down'|'up' };
export type ValidationResult = { ok: true; event: InputEvent } | { ok: false; reason: string };
export function validateInputEvent(raw: unknown): ValidationResult;   // never throws
export const MAX_EVENTS_PER_MESSAGE = 64;
export const MAX_TEXT_BYTES = 300;
export const MAX_CLIPBOARD_BYTES = 65536;
```

- [ ] **Step 1: Failing `it.each` table.** Rejects: non-object; unknown kind; `pointerId` 10, -1, 1.5; `x`/`y` NaN, Infinity, string, non-integer; `w`/`h` 0 or > 65535 or non-integer; pressure < 0 or > 1; text 0 or > 300 UTF-8 bytes; clipboard 0 or > 65536 bytes; `keycode` > 400 or negative; `repeat` > 1000; `metaState` non-int32; `hscroll` 16.5 or NaN. Accepts: one row per kind; `hscroll: -0.5` (float); touch `x: 500, w: 450` → clamped to 449; `y: -3` → 0; pressure omitted → 1 for down/move, 0 for up/cancel.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(stream): validate untrusted device-input events`.

### Task 3: Per-device control channel

**Files:**
- Create: `backend/websocket/h264/control-channel.ts`
- Test: `backend/websocket/h264/control-channel.test.ts`

**Interfaces:**
- Consumes: Task 1 serializers, Task 2 `InputEvent`.
- Produces:

```ts
export type InputState = 'ready' | 'paused' | 'unavailable';
export type InputStateReason = 'restart'|'starting'|'backend-wda'|'backend-minicap'|'backend-polling'|'fallback-polling'|'no-control-socket'|'stopped'|'no-stream';
export interface ControlSink { write(buf: Buffer): boolean; readonly writableLength: number; }   // net.Socket satisfies this
export interface ViewerCounters { events: number; rejected: number; droppedPaused: number; droppedUnheld: number; droppedBackpressure: number; stuckReleases: number; firstInputAt: number | null; }
export class ControlChannel {
  constructor(opts: { onStateChange: (s: InputState, reason: InputStateReason | null) => void; maxBuffered?: number /* default 262144 */ });
  get state(): InputState;
  get reason(): InputStateReason | null;
  attach(sink: ControlSink): void;           // sink present; 'ready' only once capture is also ready
  setCaptureReady(ready: boolean): void;     // true on first H.264 frame of a scrcpy run; false on every (re)attach of the pipeline
  detach(reason: 'restart'): void;           // → 'paused' ('restart'); keeps held pointers for release on resume
  markUnavailable(reason: InputStateReason): void; // → 'unavailable'; clears sink; held pointers dropped
  send(viewerId: string, ev: InputEvent): 'sent' | 'dropped';
  sendResetVideo(): boolean;                 // writes 0x11 only when sink attached && captureReady
  releaseViewer(viewerId: string): void;     // UP for every pointer it holds (now if ready, else on next ready); frees its slot
  takeHeld(): HeldPointers; restoreHeld(h: HeldPointers): void; // carry across device-stream-restart
  counters(viewerId: string): ViewerCounters;
  noteRejected(viewerId: string): void;
}
```

Rules:
- `ready` ⇔ sink attached ∧ captureReady. On entering `ready`, before emitting the state change, write UP for every held pointer (counted as `stuckReleases`). Initial state `unavailable` / `starting`.
- Pointer namespacing: scrcpy id = `BigInt(slot * 16 + pointerId)`; `slot` assigned per viewer on its first touch (lowest free, ≥ 0), freed by `releaseViewer`.
- `lastSize`: the `w,h` of the most recent positional event from any viewer. Every synthetic UP (resume, `releaseViewer`, cancel follow-up, down-on-held) uses `lastSize` with the pointer's last x,y clamped into it.
- `down` for an already-held (viewer, pointerId) writes the synthetic UP and the DOWN as one concatenated write. `move`/`up`/`cancel` for a pointer not held → dropped, `droppedUnheld++`.
- `cancel` → one `write` of `serializeTouch(3,…) ‖ serializeTouch(1,…)` (CANCEL then UP, concatenated), then removed from held.
- Each event is exactly one `sink.write` (whole message, never split).
- If `sink.writableLength > maxBuffered`: drop only `move`, `scroll` and `down` (a dropped `down` is not recorded as held), `droppedBackpressure++`. `up`, `cancel`, synthetic UPs and key `up` are always written.
- Every synthetic UP is one write of UP at `lastSize` concatenated with UP at the transposed size `(h, w)`, x,y clamped into each (scrcpy ignores the one whose size does not match the current video).

- [ ] **Step 1: Failing tests** with a fake sink (records buffers, settable `writableLength`):
  - `starts unavailable with reason starting`
  - `attach before first frame stays paused; first frame → releases then ready`
  - `send while paused returns dropped and increments droppedPaused`
  - `each event is exactly one sink.write of the serialized message`
  - `two viewers same pointerId map to distinct scrcpy ids`
  - `resume releases held pointers once capture is ready` — down(v1,p0) → detach('restart') → attach(new) → setCaptureReady(true): first write on new sink is UP for that id; `stuckReleases` = 1; then state change `ready`
  - `release uses lastSize after a size change` — down at 450x900, move at 900x450 (rotation), releaseViewer → first UP carries w=900,h=450, second UP w=450,h=900
  - `cancel writes CANCEL then UP and clears held` — one write, 64 bytes, actions 3 then 1
  - `down on held pointer writes UP first`
  - `move for unheld pointer is dropped and counted`
  - `viewer removal releases its pointers` (two UPs, slot reused by next viewer)
  - `releaseViewer while paused → UP on next ready`
  - `sendResetVideo writes 0x11 only when attached and capture ready`
  - `backpressure over maxBuffered drops moves and downs and counts`
  - `backpressure never drops up/cancel`
  - `synthetic release also covers the transposed size`
  - `restoreHeld after ready releases immediately`
  - `takeHeld/restoreHeld moves held pointers to a new channel, released on its first ready`
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(stream): per-device scrcpy control channel with pointer tracking`.

### Task 4: Busy reason and human input that never extends a claim

**Files:**
- Modify: `backend/services/device-manager.ts` — `busyDevices: Map<string, { at: number; reason: BusyReason }>`; `markBusy(deviceId, reason: BusyReason = 'other')`, `tryAcquireBusy(deviceId, reason = 'other')`; `refreshBusy` and `recordInteraction` keep the reason; new `noteHumanInput(deviceId)`; `DeviceStatus.busyReason`.
- Modify: `backend/services/ios-device-manager.ts` — its busy `Set` becomes the same Map shape; same signatures; `busyReason` in its status.
- Modify: `shared/types/api.ts` — `DeviceStatus` mirror gains `busyReason`.
- Modify callers: `backend/api/frida.ts:265` → `'frida'`; `backend/services/capture-session-manager.ts:128,130` → `'capture'`; `backend/services/automation-runner.ts:164` → `'automation'`.
- Modify: `backend/websocket/live-stream.ts` — the `recordInteraction` calls in the `device-stream-start` handler (iOS ~1523 and Android ~1565) become `noteHumanInput`. (Web-UI input handlers `device-touch`/`-swipe`/`-nav`/`-key` keep `recordInteraction`, unchanged.)
- Modify tests: `backend/services/automation-runner.test.ts:406,427` expect `('test-device', 'automation')`.
- Test: `backend/services/device-manager.test.ts`, `backend/api/devices.test.ts`, new `backend/services/busy-callers.test.ts`

**Interfaces:**
- Produces: `export type BusyReason = 'frida'|'capture'|'automation'|'other'`; `DeviceStatus.busyReason: BusyReason | null`; `noteHumanInput(deviceId: string): void` — synchronous; sets `lastInteraction`, clears `sleepingDevices`, never touches `busyDevices`.

- [ ] **Step 1: Failing tests:**
  - `markBusy without reason reports other`
  - `tryAcquireBusy('d','frida') → busyReason frida; markIdle → null`
  - `refreshBusy keeps the reason`
  - `noteHumanInput does not refresh busy timestamp` — fake timers: markBusy at t0; call `noteHumanInput` every 60 s until past `MAX_BUSY_IDLE`; `checkStandby()` → not busy
  - `recordInteraction still refreshes busy` (existing behaviour for agent paths)
  - `GET /v1/device/list includes busyReason`
  - `busy-callers.test.ts`: read every non-test `.ts` under `backend/` (excluding the two managers and `*.test.ts`), regex `\b(markBusy|tryAcquireBusy)\(` → each call has a second argument
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; typecheck + lint clean.
- [ ] **Step 5:** Commit `feat(devices): busy reason; human input never extends a busy claim`.

### Task 5: Wire `device-input`, input state, lifecycle and time-sync into live-stream

**Files:**
- Modify: `backend/websocket/live-stream.ts`
- Test: `backend/websocket/live-stream.test.ts` (extend), new `backend/websocket/device-input-handlers.test.ts`
- Docs: new `docs/device-input-protocol.md` (the Wire contract section verbatim); `docs/video-streaming-reliability.md` pipeline section (control socket now carries input; `clipboard_autosync=false`)

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces: the Wire contract; exported test seams `buildScrcpyServerArgs`, `attachScrcpyControlSocket`, `attachScrcpyVideoCloseHandler`, `createKeyframeCoordinator`, `triggerStreamResetForTest`.

Refactors (do first, behaviour-neutral, existing tests stay green):
- Extract `export function buildScrcpyServerArgs(o: { version: string; maxSize: number; maxFps: number; bitrate: number; iframeIntervalS: number }): string[]` from the inline spawn args in `tryStartScrcpy`, and add `'clipboard_autosync=false'`.
- Extract `export function attachScrcpyControlSocket(stream: DeviceStream, socket: Socket): void` owning: error log, `socket.on('data', () => {})` (drain device messages), `stream.scrcpyControlSocket = socket`, `stream.controlChannel.attach(socket)`, and the `close` listener: if `stream.scrcpyControlSocket === socket` (unsolicited close) → null it and `controlChannel.detach('restart')`.
- Add `controlChannel: ControlChannel` and `videoKind: 'h264' | 'jpeg' | 'none'` to `DeviceStream`; update the three hand-built fixtures in `live-stream.test.ts` (`stopStream clears pollTimer`, `buildStream`, the join-gating stream) to include `controlChannel: new ControlChannel({ onStateChange: () => {} })` and `videoKind`.

Lifecycle wiring (exact sites):
- `attachScrcpyH264Pipeline`: `controlChannel.setCaptureReady(false)` where `captureReady` resets; `setCaptureReady(true)` where it flips true on the first H.264 chunk.
- `triggerStreamReset`: `controlChannel.detach('restart')` next to the control-socket destroy.
- scrcpy unexpected-exit auto-restart branch: `detach('restart')`.
- Input-state on death/fallback (replaces any inference from `intentionalRestart`):
  - `startPollingFallback` never changes input state (polling after an unexpected death is interim; the next scrcpy run clears it).
  - `attachScrcpyExitHandler` first returns if `activeStreams.get(deviceId) !== stream`; it nulls `stream.scrcpyProcess` and leaves the channel alone.
  - In the scrcpy video-socket close handler, add a final `else` (reached when the exit handler already nulled `scrcpyProcess` and the stream is still active): `markUnavailable('fallback-polling')`, `videoKind = 'jpeg'`.
  - Also `markUnavailable`: giving-up branch (`'fallback-polling'`); not-restarting branch (`'stopped'` when there are no viewers, else `'fallback-polling'`); both relaunch sites on `!ok` or throw (`'fallback-polling'`, and start polling when viewers > 0); control connect failure (`'no-control-socket'`); `startDeviceStream` when minicap wins (`'backend-minicap'`) or polling wins (`'backend-polling'`); `stopStream` (`'stopped'`).
  - Every `markUnavailable` site first nulls `stream.scrcpyControlSocket`. `ControlChannel.detach()` is a no-op in `unavailable`. `markUnavailable` keeps held pointers (released on the next ready). `unavailable` lasts until the next `attach()`. Each successful `tryStartScrcpy` sets `videoKind = 'h264'`.
  - Tests for both event orders: `exit then close ends unavailable/fallback-polling`, `close then exit ends unavailable/fallback-polling`.
- `videoKind`: set in `startDeviceStream` (`'h264'` scrcpy, `'jpeg'` minicap/polling), changed only by fallback to polling. `device-stream-started` at all four sites (iOS start, Android start, iOS restart, Android restart) derives `backend` (`h264`→`scrcpy`; `jpeg`→`minicap` if `minicapProcess` else `polling`; iOS `wda-polling`), `video` and `input` (`h264`→`scrcpy`, `jpeg`→`legacy`, iOS `none`/`none`) from `videoKind`, and is immediately followed by `device-input-state` (current state + reason) to that socket.
- Only the keyframe coordinator's write callback (built in `startDeviceStream`) calls `controlChannel.sendResetVideo()`; `device-touch` keeps calling `keyframeCoordinator.request()` (its rate limit still applies). Extract it as `export function createKeyframeCoordinator(stream: DeviceStream)`.
- `onStateChange` → send `device-input-state` to every viewer socket of that stream.
- `stopStream(deviceId, reason: 'device-offline'|'restarted'|'idle'|'stopped' = 'stopped')`: first send `device-stream-stopped` to every viewer socket; if the channel is ready and holds pointers, write their UPs, `end()` the control socket instead of `destroy()`, and defer the scrcpy kill/`pkill` until the socket's `finish` event or 100 ms, whichever is first. The existing `device-stream-stopped` replies to a client's own stop gain `reason: 'stopped'`. `onDeviceOffline` passes `'device-offline'`; the 30 s idle stop passes `'idle'`.
- `device-stream-restart`: if the old channel is `ready`, `stopStream` releases held pointers on the old socket (above) and nothing is carried; only when it is `paused`, `const held = old.controlChannel.takeHeld()` before `stopStream(…, 'restarted')` and `new.controlChannel.restoreHeld(held)` after (if the new channel is already `ready`, `restoreHeld` writes the UPs at once); re-add every other viewer (viewers map, broadcaster, close handler) and send each `device-stream-started` + `device-input-state`.
- `device-stream-stop`: `controlChannel.releaseViewer(viewerId)` (and log `input-summary`) before removing the viewer; with no viewerId, release every viewer bound to that socket. Test: `stream stop releases the viewer's held pointers`.
- `device-stream-start`: if `viewerId` is already bound to a different socket in `stream.viewers` → `controlChannel.releaseViewer(viewerId)` and rebind. Close handlers release (and log `input-summary`) only for viewerIds whose bound socket is the closing socket.

`device-input` handler (`requires: ['core.devices:manage']`, synchronous):
- No stream for `deviceId`, or start still pending → send `device-input-state {state:'unavailable', reason:'no-stream'}` at most once per second per socket; write nothing.
- `stream.viewers.get(viewerId) !== socket` → one `{type:'error', error:'device-input: unknown viewer'}` (rate-limited 1/s); write nothing.
- `events` not an array → error; `[]` → ignore; `length > 64` → one `{type:'error', error:'device-input: too many events'}`, write nothing.
- Each event: `validateInputEvent` → `noteRejected` (log at most once per 10 s per viewer) or `controlChannel.send(viewerId, ev)`.
- `deviceManager.noteHumanInput(deviceId)` once per message.
- On viewer release: `input-summary <deviceId> viewer=<id> events=… rejected=… dropped=<paused+unheld+backpressure> released=… dur=<s since first input>` when `events > 0`.

`time-sync` handler: reply `{type:'time-sync', t0, hostNow: Date.now()}`; ignore non-finite `t0`.

Test seams: export `attachScrcpyVideoCloseHandler(deviceId, stream, socket, props, deps = { relaunch: tryStartScrcpy, kill: killDeviceProcess })` (the close/relaunch closure from `tryStartScrcpy`) and `createKeyframeCoordinator`; route the relaunch through `_startStreamOverrides?.tryStartScrcpy ?? tryStartScrcpy`. `activeStreams` is already exported; seed it directly. The `device-stream-restart` test uses `__setStartStreamOverridesForTest` with fake timers.

Tests use `registerLiveStreamEndpoints(fakeDm)` with `fakeDm = { onDeviceOffline(){}, recordInteraction(){}, noteHumanInput: vi.fn(), getDeviceStatus: async () => ({ platform: 'android' }) }`, look handlers up with `getWebsocketHandler('device-input')` (pattern: `host-shell-handlers.test.ts`), and seed `activeStreams` directly instead of starting real ones (no adb).

- [ ] **Step 1: Failing tests:**
  - `buildScrcpyServerArgs includes control=true and clipboard_autosync=false`
  - `attachScrcpyControlSocket: unsolicited close → paused/restart; close after reset destroy does not double-detach`
  - `device-stream-started advertises video=h264,input=scrcpy for an h264 stream and jpeg/legacy for minicap`
  - `join during restart advertises scrcpy + paused`
  - `joining viewer receives device-input-state right after started`
  - `device-input touch down writes 32-byte INJECT_TOUCH to the control socket`
  - `device-input does not request a keyframe and calls noteHumanInput once`
  - `65 events → one error, nothing written`; `[] → nothing, no error`
  - `invalid event skipped, valid sibling written`
  - `unknown viewer → error, nothing written`
  - `no stream → device-input-state unavailable/no-stream, rate limited`
  - `two back-to-back messages write in order` (down in msg 1, up in msg 2)
  - `same viewerId from new socket releases old pointers before new down`
  - `old socket closing after rebind releases nothing`
  - `unexpected scrcpy death then respawn stays paused, not unavailable`
  - `relaunch failure ends unavailable/fallback-polling`
  - `keyframe request before first frame after restart is dropped`
  - `stopStream sends device-stream-stopped with reason to every viewer`
  - `device-stream-restart keeps other viewers and releases held pointers on new ready`
  - `time-sync echoes t0 with hostNow`
- [ ] **Step 2:** Run `npx vitest run backend/websocket/live-stream.test.ts backend/websocket/device-input-handlers.test.ts` → FAIL.
- [ ] **Step 3:** Implement (refactors first, run existing tests green, then features). Write `docs/device-input-protocol.md`.
- [ ] **Step 4:** Run → PASS; typecheck + lint clean.
- [ ] **Step 5:** Commit `feat(stream): device-input over the scrcpy control socket`.

### Task 6: Bearer auth on `/ws`, re-validation, heartbeat, scope filter

**Files:**
- Create: `backend/auth/bearer.ts`
- Modify: `backend/auth/middleware.ts` — Path 1 and Path 1.5 call `authenticateBearer`; responses, status codes and `lastUsedAt` throttling unchanged; `AuthUser` interface moves to `bearer.ts` and is re-exported.
- Modify: `backend/websocket/index.ts` — upgrade auth: cookie first, else `Authorization` bearer; bearer sockets: `setInterval(revalidate, opts.bearerRevalidateMs ?? 60_000)` closing `4001`, cleared on close; heartbeat for all sockets: `ping` every `opts.heartbeatMs ?? 10_000`, `terminate()` after 2 missed pongs; broadcast filter + subscribe guard for bearer sockets.
- Modify: `backend/api/auth.ts` — `GET /v1/auth/me` adds `effectiveScopes`.
- Modify: `backend/api/traffic.ts:159-162` — the four `registerFilteredChannel(...)` calls (`traffic-entry`, `traffic-request-started`, `ws-frame`, `ws-connection-closed`) pass `{ requires: ['core.traffic:read'] }` (the option exists in `backend/websocket/channel-registry.ts` and `__ws:subscribe` already enforces it).
- Modify: `backend/websocket/live-stream.ts` — `device-stream-set-tier` requires `core.devices:manage`.
- Test: `backend/auth/bearer.test.ts`, new `backend/websocket/ws-auth.test.ts`; existing `middleware.test.ts` must stay green unchanged.
- Docs: `docs/ARCHITECTURE.md` auth section; `docs/api.md` (API keys: WS bearer use, the companion app needs `core.devices:read` + `core.devices:manage`, re-validation, heartbeat).

**Interfaces:**
- Produces:

```ts
export interface AuthUser { userId: number; username: string; via: 'session' | 'apikey' | 'oauth'; apiKeyId?: number; oauthTokenId?: number; sessionId?: string; csrfToken?: string; effectiveScopes: Set<string> }  // copy every field of the existing middleware AuthUser
export type BearerResult =
  | { ok: true; authUser: AuthUser }
  | { ok: false; error: 'Invalid API key' | 'API key expired' | 'API key owner is disabled' | 'Authentication required' };
export function authenticateBearer(db: AppDatabase, authorizationHeader: string | undefined): BearerResult | null; // null = not a bearer header we handle; performs the throttled lastUsedAt update
export const BEARER_BROADCAST_ALLOW: ReadonlySet<string>; // 'startup-progress','device-stream-started','device-stream-stopped','device-input-state','video-reset','video-config-change','time-sync','error','device-status','busy-timeout-warning','system:restarting'
```

Bearer socket rules (`via` apikey or oauth):
- `broadcastToAll` delivers to a bearer socket only if the type is in `BEARER_BROADCAST_ALLOW`, or is a filtered channel the socket subscribed to. Direct `socket.send` replies are not filtered.
- Actions: a bearer socket may call only actions that declare a non-empty `requires` (checked as today), plus `time-sync`, `__ws:subscribe`, `__ws:unsubscribe` and `restapi` (which runs the HTTP endpoint's own scope check). Anything else → `{type:'error', error:'Insufficient scope'}`.
- `__ws:subscribe`: already enforces `requires` silently (`index.ts`); keep it silent. Additionally deny bearer sockets any channel whose `requires` is empty.
- Heartbeat and re-validation intervals are `unref()`'d and cleared on both `close` and `error`.

- [ ] **Step 1: Failing tests:**
  - bearer: valid PAT → scopes = key ∩ user, `via apikey`, `apiKeyId`; revoked → `Invalid API key`; expired → `API key expired`; disabled owner; valid OAuth → `oauthTokenId` set, `mcp` scope expansion unchanged; `Bearer foo` → null; `lastUsedAt` updated at most once per 60 s
  - ws-auth (own http server, `setupWebSocket(server, sessionManager, db, { bearerRevalidateMs: 50, heartbeatMs: 50 })`, migrated test DB via `test-utils/create-test-db`, a test-registered handler echoing `socket.authUser`):
    - `valid PAT gets authUser via apikey`
    - `invalid PAT opens then closes 4001`
    - `cookie wins when both present`
    - `revalidation closes socket after revoke`
    - `cookie sockets are not re-validated`
    - `socket that stops answering pings is terminated` (client with `autoPong: false`)
    - `bearer socket does not receive unlisted broadcast types`
    - `bearer socket cannot subscribe to traffic-entry without the traffic scope` (asserts `subscriptions.has('traffic-entry') === false` and no delivery; no error reply)
    - `bearer socket cannot livelog/subscribe`
    - `bearer socket with core.traffic:read receives subscribed traffic-entry`
  - `/v1/auth/me returns effectiveScopes of the key for bearer callers`
  - `device-stream-set-tier with read-only scope is refused`
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS; `npm test` green.
- [ ] **Step 5:** Commit `feat(auth): bearer tokens on /ws with re-validation, heartbeat and scope filter`.

### Task 7: Changelog, full gate, on-device smoke

**Files:**
- Modify: `CHANGELOG.md` (Unreleased: `device-input`; `/ws` bearer auth + heartbeat; busy reason; `device-stream-stopped`; `set-tier` now needs `core.devices:manage`; bearer broadcast filter; traffic channels now require the traffic scope)

- [ ] **Step 1:** `npm test && npm run lint` → green.
- [ ] **Step 2:** On-device smoke on a dev host with one Android 13+ scrcpy device (needs the human's OK if the only such host is production). A throwaway `ws` client (not committed) with a PAT: start stream; `touch down/up` at centre; with Developer options → Pointer location on, a `cancel` then a tap shows one pointer; `text` "hello" into a focused field; `clipboard` "héllo👋" with paste into the same field; tier change mid-drag and mid two-finger pinch → after resume, Pointer location shows no stuck pointer. Paste the `input-summary` lines into the PR body.
- [ ] **Step 3:** Commit `docs: changelog for device-input and WS bearer auth`.
