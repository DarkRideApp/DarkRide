# iOS automation tooling — research and recommendation

**Date:** 2026-11-30
**Status:** research, plus Phase A and the Phase B tooling swap implemented (2026-11-30) for everything that
needs no signing identity. See "Implementation notes" at the end for what was verified and what corrected
this document. Real-device validation is still outstanding (Appendix A).
**Question:** which tooling brings the iOS pipeline to parity with the Android pipeline?

> **How this was researched.** The DarkRide state below was read directly from the tree at
> `c1cd34e`. The external tooling facts come from upstream source, CLI usage text, release
> notes and third-party write-ups as of 2026-11-30. **Nothing here was run against a real
> iPhone.** Items that depend on device behaviour are marked *verify on device* and collected
> in Appendix A.

## Summary

1. **iOS is mostly built but not wired.** `python/ios_bridge.py` (1,538 lines) and
   `IosDeviceManager` (597 lines) already implement discovery, pairing, WDA lifecycle,
   tap/swipe/screenshot/DOM/element-find, app listing, crash logs, syslog and a live view.
   The `ios-device` provider is never registered, most of `DeviceAPIImpl` still hard-routes
   to the Android bridge, and the automation runner runs ADB commands against iOS devices.
   Finishing that wiring is the highest-leverage work and needs no new tooling.
2. **Adopt go-ios (MIT) as the iOS device backbone**, invoked as a CLI subprocess, and
   **retire the pymobiledevice3 library imports**. It covers every native capability on the
   parity list, removes the admin `tunneld` dependency, and has no copyleft.
3. **Keep WebDriverAgent (BSD) as the UI-automation runner.** Touch synthesis and the
   accessibility tree are only available inside a signed XCTest runner; no host-side tool
   changes that. go-ios can download a prebuilt WDA, sign it on any OS, install it and run
   it through `testmanagerd` without Xcode.
4. **The roadmap's core blocker is smaller than documented.** "One-time macOS session to
   compile WDA" is not required, and **DarkRide itself never needs an Apple account** (§5.4).
   Only UI automation and Frida need a signing identity, and that belongs to each *user*:
   a free Apple ID works but re-provisions every 7 days from Xcode; a paid account
   (US$99/yr) can mint an identity from any OS via go-ios + the App Store Connect API that
   lasts a year. Everything else — capture, screenshots, logs, crashes, performance, app
   management — works with no account at all.
5. **Build the go-ios integration in TypeScript, not Python** (§7). The Python bridge
   existed for pymobiledevice3's library; nothing on the iOS side needs Python once it is
   gone.
6. **Parity is achievable for everything except:** shell/root access, pulling IPAs from the
   device, and emulators off macOS. Those are Apple platform limits, not tooling gaps.

## 1. Where iOS stands in the tree

| Area | Status | Evidence |
|---|---|---|
| Discovery, device info, pairing | Works | `ios_bridge.py` `list_devices`/`device_info`/`pair`; polled every 5 s by `ios-device-manager.ts:73` |
| WDA install/launch/stop | Implemented, **not runnable out of the box** | `install_wda` needs `data/ios/WDA.ipa` (`ios_bridge.py:380`), which does not exist in the tree; iOS 17+ launch needs an **external admin `tunneld`** on `127.0.0.1:49151` (`:195`) |
| Screenshot, DOM, tap, swipe, find-element | Implemented | `wda_*` methods `ios_bridge.py:531-884`; native screenshot fallback `:1157-1255` |
| Crash logs, process list, syslog | Implemented, REST only | `:1347-1382`, `SyslogManager` `:970-1127` |
| Traffic capture | Works, manual setup | `capture-handlers.ts:286` starts mitmproxy and skips all on-device setup; user scans the WireGuard QR and trusts the CA by hand |
| Device commands | reboot / shutdown / sleep | `api/devices.ts:250-264` |

### Broken seams (verified)

| Seam | Problem | Where |
|---|---|---|
| Provider registration | `createIosDeviceProvider` is imported and never registered; `IosDeviceManager` lacks the `isAvailable()` / `getDevices()` the provider interface requires | `backend/index.ts:146` vs `:306`; `services/providers/ios-device.ts:9-19` |
| `DeviceAPIImpl` | `click`, `longClick`, `setText`, `clickAny`, `startApp`, `stopApp`, `getAppInfo`, `deviceInfo`, `getCurrentAppId`, `updateDOM` have no iOS branch and call `callBridge()` | `services/device-api.ts:249` onwards |
| `callBridge` on iOS | Runner passes `bridgePort=0`, so every such call throws "running deviceless"; the comment claiming iOS never calls it is wrong | `device-api.ts:200`; `automation-runner.ts:676` |
| Runner | `screenKeepAlive` runs `dumpsys power` + `unlockDevice` on iOS; the HTTPS-capture path and `setProxy` call ADB/WireGuard code directly | `automation-runner.ts:226-238`, `:248-278` |
| Live view | 5 fps PNG polling; key input dropped silently; frames labelled `image/jpeg` though WDA returns PNG | `websocket/live-stream.ts:461`, `:2064`; `DeviceViewer.tsx:352` |
| AI tools | `capture_screenshot` returns an error for iOS although `screenshotWithFallback` exists | `services/ai-tool-definitions.ts:3193` |
| Busy lock | Two independent busy sets (`deviceManager.tryAcquireBusy` vs `iosDeviceManager.markBusy`) | `automation-runner.ts:164`; `capture-session-manager.ts:127` |
| Ports | iOS bridge 9200 and WDA forwards 9210-9299 overlap Android stream forwards 9200-9399 | `live-stream.ts:82`; `ios_bridge.py:382` |
| Tests | Zero iOS cases in `device-api.test.ts` / `automation-runner.test.ts`; `test_ios_bridge.py` mocks pymobiledevice3 and skips WDA, native and syslog paths | — |
| Docker | Image installs `libusb-1.0-0` but not `usbmuxd`, so no iOS tool can reach a device inside the container | `Dockerfile:40-50` |

## 2. The Android surface used as the parity baseline

From the Android pipeline: discovery via `adb devices` polling; `getprop` properties;
root check; `adb install`; app list; start/stop app; pull APK; file push/pull; shell + PTY;
screenshot; `uiautomator dump` + WebView enrichment; click/longClick/setText/pressKey/swipe;
wake/unlock; WireGuard + mitmproxy capture; battery; Frida (server + gadget injection);
scrcpy/minicap live view; keep-awake/standby.

Note what Android **does not** have today, so parity does not require it on iOS: a
structured logcat pipeline (only the shell PTY), crash reporting, and CPU/memory stats.
With go-ios, iOS would land *ahead* of Android on all three.

## 3. The candidates

| Tool | License | Hosts | iOS 17+ services | Real-device UI automation | Verdict for DarkRide |
|---|---|---|---|---|---|
| **go-ios** v1.3.2 | MIT | Win / Linux / macOS | Yes, userspace tunnel (no admin) | Runs/signs a WDA or DeviceKit runner via `testmanagerd` | **Adopt** — backbone |
| **WebDriverAgent** | BSD (`LICENSE`; `package.json` says Apache-2.0) | any, once installed | n/a (on-device) | The reference runner: tree, input, keys, apps, alerts, MJPEG | **Adopt** — UI runner |
| pymobiledevice3 11.x | GPL-3.0-or-later | Win / Linux / macOS | Yes (per-command no-root tunnel in current versions; DarkRide's bridge still uses an admin `tunneld`) | Only as a WDA client; HID touch is iOS 27+ and coordinate-only | **Retire** — licensing (§6); everything needed is in go-ios |
| DeviceKit (mobile-next) | **FSL-1.1**, Apache-2.0 future — non-compete, not open source | any | n/a (on-device) | JSON-RPC runner, richer than WDA (H.264, buttons) | **Do not adopt** — licence conflicts with the commercial licence; mobilecli's signer needs a paid team + wildcard profile |
| Appium XCUITest driver | Apache-2.0 | macOS-centric; Win/Linux only with a tunnel and a preinstalled WDA | Partial (iOS 18+) | Via WDA | **Reject** — heavy dependency for no capability gain; tunnel needs root |
| `appium-ios-device` / `appium-ios-remotexpc` (Node) | Apache-2.0 | "expects macOS" | Tunnel needs root TUN/TAP | Launch a preinstalled xctest runner only | **Reject** — would be a tidy npm fit but is incomplete and macOS-assuming |
| libimobiledevice | LGPL library / GPL tools | Win / Linux / macOS | **No** | No | **Reject** — no RemoteXPC/tunnel, dead end on iOS 17+ |
| `xcrun devicectl` | proprietary | macOS only | Yes | No tree, no input, no screenshot | **Reject** — macOS-only; useful later for simulators |
| idb 1.6 | MIT | macOS (Xcode 26+) | n/a | Simulator only in source | **Reject** |
| Maestro | Apache-2.0 | — | — | Physical iOS refused by the CLI | **Reject** |
| idevice (Rust) + `ios4` | — | research stage, breaking changes | Yes | XCTest / WDA bootstrap, HID | **Watch** |
| rxctools (`rxc`) | — | macOS / Linux | iOS 17+ | No | **Watch** — devicectl clone for Linux |

## 4. go-ios: what it covers

Single static Go binary (`npm i -g go-ios`, or GitHub release assets), JSON output by
default, MIT. Latest release v1.3.2 (2026-08-11). Used in production by Sauce Labs and
HeadSpin per its README. Primary maintainer is one person with a steady contributor base.

### 4.1 Prerequisites per host

| Host | usbmuxd | iOS 17+ tunnel |
|---|---|---|
| Windows | iTunes **or** the Apple Devices app (Store) provides the Apple Mobile Device Service | `ios tunnel start --userspace` — no admin, no wintun.dll. Kernel tunnel (`tunnel start` as admin) is the alternative |
| Linux | `apt install usbmuxd` | same |
| macOS | built in | same |
| Docker | mount the host usbmuxd socket | `--userspace` works unprivileged inside the container *verify on device* |

### 4.2 Per-device prerequisites

Pairing (Trust), Developer Mode (`ios devmode enable` — reboots the device), a mounted
developer disk image (`ios image auto`; first download needs internet, later mounts are
cached; **re-run after every reboot**), and a running tunnel agent on the host. For XCTest
runners the device also needs *Settings → Developer → Enable UI Automation*, which prompts
for the passcode roughly once a day.

### 4.3 Capability map against the parity list

| DarkRide capability | go-ios command | Notes |
|---|---|---|
| Discovery | `ios list` (UDIDs only), `ios lockdown get`, `ios listen` | Use `list`, not `list --details`: `--details` reads lockdown for every device and fails the whole call if one is unpaired or locked. `listen` is push-based and could replace 5 s polling |
| Device properties | `ios info`, `ios lockdown get`, `ios mobilegestalt`, `ios batterycheck`, `ios diskspace` | |
| App install / uninstall | `ios install --path=<ipa\|app>`, `ios uninstall` | IPA must be signed for the device (§5.3) |
| App list | `ios apps [--system\|--all\|--list\|--filesharing]` | |
| Start / stop app | `ios launch <bundle> [--arg] [--env] [--wait] [--kill-existing]`, `ios kill`, `ios ps` | `--wait` keeps the connection for console output |
| File push / pull | `ios fsync` (app container via House Arrest), `ios file ls/pull/push` (RemoteXPC, iOS 17+) | App sandbox only; no `/data/data` equivalent |
| Screenshot | `ios screenshot [--output]`, `ios screenshot --stream --port` (MJPEG server) | No WDA needed |
| Logs | `ios syslog [--parse]`, `ios ostrace --pid/--process/--subsystem/--follow` | Structured, device-side filters, survives process restarts |
| Crash reports | `ios crash ls/cp/rm` | `.ips` JSON since iOS 15; symbolication is out of scope (§9) |
| Performance | `ios sysmontap` (CPU/mem), `ios instruments notifications`, `ios batteryregistry` | Exceeds Android. (`instruments fps\|network` exist on `main` but **not in v1.3.2**.) |
| Network | `ios pcap --pid/--process`, `ios profile add` (CA profile; one tap, silent if supervised), `ios httpproxy` (supervised only) | |
| Location | `ios setlocation`, `ios setlocationgpx`, `ios resetlocation` | |
| Device state | `ios devicestate list/enable` (thermal, slow network), `ios lang`, `ios timeformat` | |
| Device commands | `ios reboot`, `ios shutdown`, `ios erase`, `ios pair`, `ios devmode` | |
| Port forwarding | `ios forward` (multi-port) | |
| Signing | `ios sign app`, `ios sign certificate\|provision appstoreconnect` | Cross-platform (bundled `go-codesign`); zsign not needed |
| Tests | `ios runtest`, `ios runxctest` (JUnit output) | |
| WebViews | `ios webinspector cdp` (CDP bridge), `eval`, `list` | Possible route to the WebView enrichment Android gets |
| HID | `ios hid button\|orientation\|muteswitch\|hinge` | **Not in v1.3.2** (only on `main`); iOS 27+ only and no touch even there — not an input path for current fleets |

### 4.4 Caveats

- Every `ios <cmd>` is a short-lived process (usbmuxd → lockdown → tunnel lookup). Measure
  the per-invocation cost in the spike; keep high-frequency UI traffic on the WDA HTTP
  connection and use go-ios for lifecycle.
- The REST API (`restapi/`) is explicitly experimental; it now requires `GO_IOS_API_KEY`.
  Treat as a possible later optimisation, not the integration path.
- The CLI surface changed substantially across 2026 (v1.0.x → v1.3.x). Pin a version and
  wrap it behind one module.

## 5. UI automation needs a signed on-device runner

Apple exposes the accessibility tree (`XCUIElement.snapshot()`) and touch synthesis only to
code running inside an XCTest runner on the device. Every tool that drives a real iPhone
step by step (Appium, mobilecli, Maestro's driver, pymobiledevice3's `wda` commands,
go-ios's `ui`) therefore runs such a runner and talks to it over a forwarded port.

### 5.1 Why not the Accessibility Inspector service

Xcode's Accessibility Inspector tree is readable from the host with no signed runner, and
go-ios exposes it (`ios ax`). It was measured by the `ios-agent` project (ADR 16, Oct 2026)
on an iPhone 17 Pro Max / iOS 26.6: it walks focus one element at a time at 60-80 ms each,
returns no frames, scrolls the screen as it reads, and took 3.3-4.4 s on the Settings root
versus WDA's ~3.7 s. It is not a usable substitute; do not plan around it.

### 5.2 What go-ios provides

| Step | Command |
|---|---|
| Fetch a prebuilt runner | `ios ui download wda --output=<dir>` (fetches `WebDriverAgentRunner-13.2.0.zip` from `deviceboxhq.com`) |
| Sign + install | `ios ui install wda --p12file=<p12> --profile=<mobileprovision> [--bundleid=…]`, or `ios sign app … --install` |
| Run + forward | `ios ui run wda [--host-port=<port>]` — starts the runner through `testmanagerd`, forwards port 8100, polls `/status` |
| Drive | Either the WDA HTTP API directly, or `ios ui tap/swipe/longpress/type/button/screenshot/source/app/stream --driver=wda` |

Two things to get right:

- **Always pass `--driver=wda`.** go-ios's default UI driver is **DeviceKit**, and
  `--driver=auto` prefers it. A missed flag would silently put an FSL-licensed runner in the
  dependency path.
- **The prebuilt runner is WDA 13.2.0**; upstream WDA is at 16.12.x and documents support for
  iOS 26.4+. go-ios's own device tests pass with the prebuilt on iOS 26.5, but validate on
  the fleet, or build WDA once on a macOS CI runner and pass `--path`.

### 5.3 What WDA adds over the current bridge

Missing from `ios_bridge.py` today: `POST /session/:id/wda/apps/launch|terminate|state`,
`/wda/activeAppInfo`, `POST /wda/keys` and `POST /element/:uuid/value` (type text, Unicode
works), `/wda/touchAndHold`, W3C `POST /actions` (multi-touch, press-move-release),
`/alert/accept|dismiss`, `/wda/setPasteboard`, `GET /source?format=json`, MJPEG on port
9100, `/wda/video/start|stop`.

Prefer `source?format=json`: it carries `rawIdentifier` (the real accessibility id),
`placeholderValue` and `isFocused`. In the XML form `name` is *identifier-or-label*, and an
empty text field reports its placeholder as `value` — both will produce wrong selectors if
mapped naively.

### 5.4 Signing identities: what DarkRide ships, what users bring

DarkRide itself never needs an Apple account. go-ios is MIT and redistributable; WDA is
BSD and can be built **unsigned** on a GitHub-hosted macOS runner (`xcodebuild
build-for-testing … CODE_SIGNING_ALLOWED=NO`, as Appium does) and published as a release
asset — no certificate involved. That also removes the `deviceboxhq.com` dependency and
lets the project pin a current WDA.

What DarkRide **cannot** do is ship a runner that works on everyone's phones. A development
profile is bound to one team *and* to specific device UDIDs, and Apple offers no identity
that installs on arbitrary devices. Each user who wants UI automation therefore supplies
their own identity — the same model as Appium, Maestro and mobile-mcp.

| Tier | User brings | Host OS | DarkRide gets |
|---|---|---|---|
| **0 — native** | nothing (no Apple account) | any | discovery, pairing, device info, install of already-signed IPAs, app list, launch/kill, screenshots + MJPEG, `syslog`/`ostrace`, crash logs, `sysmontap`/`instruments`, app-container files, location, CA profile, pcap, device commands |
| **1 — automation** | a signing identity (`.p12` + profile) or an App Store Connect API key | any | everything above + WDA install/run → tap, swipe, type, accessibility tree, live control, `device.*` automation |
| **2 — simulators** | nothing | macOS + Xcode | UI automation with no signing at all (Phase D) |

WDA can drive **any** app on the device, including App Store apps; only the runner must be
signed. Re-signing the *target* app is needed only for Frida instrumentation.

Where a user's identity comes from (limits are Apple's, from "Developer account overview"):

| Account | How the identity is produced | macOS? | Lifetime | Limits |
|---|---|---|---|---|
| Free Apple ID ("Personal Team") | Xcode with the iPhone connected — certificates and profiles are "managed directly in Xcode"; export `.p12` from Keychain Access and copy the profile | **Yes, weekly** | 7 days | 10 App IDs, 3 devices, 3 apps per device; no wildcard profile; must trust the developer under Settings → General → VPN & Device Management |
| Free Apple ID + AltStore / SideStore | Unofficial free-provisioning client on Windows/macOS or on-device; re-signs automatically | No | 7 days, auto-refreshed | Same Apple limits; not an Apple-supported API |
| Paid Developer Program (US$99/yr), exported identity | Export `.p12` + profile once from Xcode or the portal | Once | ~1 year | 100 devices per product family per year |
| Paid Developer Program, API | `ios sign provision appstoreconnect --bundleid=<id> --asc-key-id … --asc-issuer-id … --asc-private-key=<p8>` | **No** | ~1 year | Needs an App Store Connect **team** API key (Account Holder or Admin) |

DarkRide should implement the first and last rows as first-class: an upload form for
`.p12` + `.mobileprovision` (stored in the credentials store), and an App Store Connect
key form that drives `sign provision`. Parse `ExpirationDate` from the profile and warn
before it lapses. The AltStore route is documentation, not code.

Free-account gotchas that will surface in support:

- `com.facebook.WebDriverAgentRunner` is already registered to another team; free accounts
  need a **unique bundle ID** (`--bundleid` on both `ios ui install` and `ios ui run wda`).
- Free profiles are explicit App IDs, so the runner's nested bundles must live inside the
  app's ID. *Verify on device* that go-ios's signer remaps them; Appium's `resigner` tool
  is the fallback.
- WDA occupies one of the three free app slots on the device.

For testing without a paid account or a Mac of your own: build and install WDA once from
Xcode on any Mac with the free Personal Team, then launch it from Windows or Linux with
`ios ui run wda --bundleid=<unique id>`; repeat on a Mac weekly, or use AltServer. A paid
account is worth it only when that weekly churn hurts, or to test the App Store Connect
provisioning flow, which cannot be exercised without one.

## 6. Licensing

DarkRide is AGPL-3.0 with a dual commercial licence through the CLA (`COMMERCIAL.md`). That
makes the licence of each iOS dependency a first-order decision.

| Component | Licence | Compatible with the AGPL build | Covered by the commercial licence |
|---|---|---|---|
| go-ios (CLI subprocess) | MIT | Yes | Yes |
| go-ios (Go module) | MIT | Yes | Yes — not applicable anyway, DarkRide is TS/Python |
| WebDriverAgent runner (installed on device) | BSD / Apache-2.0 | Yes | Yes |
| **pymobiledevice3, imported as a library** | GPL-3.0-or-later | Yes (GPL-3.0 and AGPL-3.0 are mutually compatible) | **No** — `ios_bridge.py` is a combined work with GPL code that the project cannot relicense |
| pymobiledevice3, CLI subprocess | GPL-3.0-or-later | Yes (mere aggregation) | Yes, but it ships a GPL binary alongside |
| DeviceKit runner | FSL-1.1 | **No** — not an open-source licence, non-compete clause | No |
| apkid (for comparison) | GPL-3.0 | — | The project already keeps this **optional and out of `requirements.txt`** for exactly this reason |

`python/ios_bridge.py` currently imports pymobiledevice3 as a library in about ten places
(`create_using_usbmux`, `InstallationProxyService`, `DiagnosticsService`,
`ScreenshotService`, `auto_mount`, `RemoteServiceDiscoveryService`, `DvtProvider`,
`CrashReportsManager`, `OsTraceService`). That is inconsistent with how `requirements.txt`
treats `apkid`, and it means the iOS bridge cannot be offered under the commercial licence
as written. Moving to go-ios resolves this. If pymobiledevice3 were kept, it would need to
become subprocess-only.

*I am not a lawyer; treat the above as a flag for proper review, not a legal opinion.*

## 7. Recommended architecture

```
usbmuxd (host)                        iPhone
   │                                    │
   │  go-ios CLI (MIT, subprocess)      │  WebDriverAgent runner (signed, on device, :8100 / MJPEG :9100)
   ├─ ios tunnel start --userspace ─────┤   ▲ launched via testmanagerd by `ios ui run wda`
   ├─ ios list / listen                │   │
   ├─ ios image auto                   │   │
   ├─ install / launch / kill / apps   │   │
   ├─ syslog / ostrace / sysmontap ────────┘
   ├─ crash / pcap / profile / sign    │
   └─ ios ui run wda  + ios forward ┬──┘
                                     │
Backend (TypeScript)                 │
  GoIosClient ───────────────────────┘   lifecycle + native capabilities
  WdaClient ──────────────────────────── direct HTTP to the forwarded port: tree, input, apps, stream
  IosDeviceManager ───────────────────── one implementation, registered as the `ios-device` provider
```

**Decision: the go-ios wrapper lives in TypeScript.** The Python bridge existed because
pymobiledevice3 is a Python library; with go-ios that reason disappears. Nothing on the
iOS side needs Python any more: go-ios is a JSON-emitting CLI and WDA is HTTP.

- **One runtime for iOS.** Today a call travels Node → HTTP JSON-RPC → Flask → asyncio
  bridge → pymobiledevice3. In TypeScript it is Node → go-ios, or Node → WDA.
- **One debugger, one logger, one test runner.** Stack traces run from the REST endpoint
  to the device call; go-ios stderr goes into the existing `log()`; iOS cases sit in the
  same `vitest` suites as the Android ones instead of a separate `pytest` module.
- **Shared types instead of hand-synced copies.** `DOMNode`, `Selector`, `DeviceStatus`
  and `BridgeErrorCode` are defined once in `shared/types`. The bridge re-implements the
  `DOMNode` mapping in Python and mirrors the error codes by hand.
- **Smaller install.** pymobiledevice3 and `libusb` leave `requirements.txt` and the Docker
  image, and with them the GPL dependency.
- **The hot path loses a hop.** UI automation talks to WDA directly from Node.

The cost is re-implementing the bridge's method surface, which the tooling swap requires
regardless of language. Python stays where it has a real reason to exist: the Android
bridge, because uiautomator2 is Python-only. (Frida has official Node bindings too, so a
future iOS Frida feature does not force the choice back.)

Suggested layout under `backend/services/ios/`:

| File | Responsibility |
|---|---|
| `go-ios-binary.ts` | download the pinned release, verify SHA-256, cache (mirror `FridaReleaseManager`) |
| `go-ios-client.ts` | typed wrapper per command, JSON parsing, exit code → `BridgeErrorCode` mapping, optional `-v`/`-t` passthrough for debugging |
| `ios-tunnel-supervisor.ts` | long-lived `ios tunnel start --userspace`, restart with backoff, readiness on `127.0.0.1:60105` (the real default; the help text's 28100 is wrong) |
| `wda-client.ts` | WDA HTTP: session, `source` (JSON), input, apps, alerts, MJPEG proxy |
| `ios-device-manager.ts` | orchestrates the above; implements the provider interface |

Concretely:

- **Binary management.** Follow the `FridaReleaseManager` pattern: pin a go-ios version,
  download the platform asset at first use, verify SHA-256, cache under `data/`. Avoid the
  `go-ios` npm package's postinstall behaviour on Windows unless it is verified.
- **Tunnel manager.** One long-lived `ios tunnel start --userspace` per host, supervised
  with restart, exposing the tunnel-info API on `127.0.0.1:60105`. On device connect:
  `ios image auto`, then `ios ui run wda --host-port=<port>`.
- **Ports.** Give iOS its own range (for example 9400-9499) for WDA, MJPEG and future
  forwards; fix the stale `bridge_port` schema comment.
- **Streaming.** Replace 200 ms PNG polling with the WDA MJPEG stream (`/stream`, port 9100)
  piped over the WebSocket, or `ios screenshot --stream`. Send the correct MIME type.
- **Logs.** Stream `ios ostrace --process=<app> --follow` as NDJSON into the existing
  `ios-syslog` relay instead of 500 ms ring-buffer polling.
- **Busy lock.** One busy set for both platforms, owned by the provider layer.
- **Frida.** Frida already auto-injects Gadget into debuggable apps on non-jailbroken
  devices and works over usbmuxd from Windows and Linux (`frida-ps -U`). The missing piece
  is making the app debuggable: `ios sign app` can re-sign an IPA with `get-task-allow`.
  Requirements: Developer Mode, DDI mounted, a signing identity, and a **decrypted** IPA.
- **Capture.** Keep the WireGuard QR flow. Add `ios profile add` for the mitmproxy CA (one
  tap on the device; silent on supervised devices) and offer `ios pcap --process` as a
  VPN-free packet capture.

## 8. Phased plan, mapped to the existing roadmap

### Phase A — finish wiring (roadmap Phase 2 + 3; no new tooling)

1. Implement `IosDeviceManager.isAvailable()` / `getDevices()` and register
   `createIosDeviceProvider(...)` at `index.ts:~306`; update emulator spec §6.4.
2. Route the `DeviceAPIImpl` methods listed in §1 through `iosManager` (DOM match →
   `wdaTap`, or `wdaFindElement` + `wdaClickElement`).
3. Gate `screenKeepAlive`, the HTTPS-capture path, `setProxy` and `setTlsProfile` on
   platform; make iOS capture go through `CaptureModeRegistry`.
4. Fix `capture_screenshot` for iOS, filter iOS out of the Frida and Automations device
   pickers, fix the frame MIME type, separate the port ranges.
5. Add iOS cases to `device-api.test.ts` and `automation-runner.test.ts`.

This alone makes the Phase 2/3 items the roadmap lists as pending actually reachable.

### Phase B — tooling swap (go-ios replaces pymobiledevice3)

1. `GoIosClient` + binary manager; tunnel manager with `--userspace`.
2. Replace discovery, info, pairing, install, apps, launch/kill, screenshot, crash, syslog,
   processes with go-ios calls; delete the library imports and the `pymobiledevice3`
   requirement.
3. WDA via `ui download` → `ui install` → `ui run wda` with a credentials-store identity;
   retire `data/ios/WDA.ipa`.
4. Add `usbmuxd` to the Dockerfile; document iTunes/Apple Devices for Windows.
5. Unit-test the go-ios client, tunnel supervisor and WDA client against recorded go-ios
   JSON output and a mock WDA server, covering the native and syslog paths
   `test_ios_bridge.py` never did. Delete `python/ios_bridge.py` and its test.

### Phase C — capability completion (roadmap Phase 4-6)

1. WDA app launch/terminate/state, `activeAppInfo`, type/keys, long press, W3C gestures,
   alert handling; `source?format=json`.
2. MJPEG live view; `ostrace` log streaming; `sysmontap` / `instruments` performance panel.
3. `ios profile add` for the CA certificate; `ios httpproxy` on supervised devices.
4. `ios sign app` re-sign + Frida Gadget for user-supplied IPAs.
5. IPA install/uninstall/list for signed IPAs.

### Phase D — macOS-only extras (optional, later)

Simulators via `xcrun simctl` (needs macOS hosts, as the Android emulator providers need
KVM), symbolication via `atos`, and `xcodebuild test`.

## 9. Hard limits to set expectations

| Limit | Why | Mitigation |
|---|---|---|
| No shell, no root | iOS has no `adb shell` equivalent without a jailbreak | Surface `syslog`/`ostrace`, `ps`, app-container files instead |
| Cannot pull an installed IPA | App Store binaries are FairPlay-encrypted | Accept user-supplied IPAs; jailbroken-device support is a separate roadmap item |
| Cannot install an App Store IPA as-is | Must be re-signed with `get-task-allow` by a developer identity | `ios sign app` + credentials store |
| UI automation needs a signed runner + Apple identity | XCTest-only APIs | Paid account for Mac-free operation; free accounts re-sign weekly |
| Passcode prompt roughly daily for "Enable UI Automation" | Apple security layer; no supported automation | Recommend passcode-less lab devices; `ios mdm clear-passcode` exists for supervised devices |
| WDA snapshot latency ~0.4-3.7 s; up to ~60 s for the first snapshot after an app is backgrounded | XCTest waits for app quiescence | Keep timeouts generous; activate SpringBoard before snapshotting after `home` |
| HID touch injection is iOS 27+ only and buttons-only in go-ios | New CoreDevice service | Not a path for the current fleet |
| Simulators need macOS | Apple toolchain | Phase D |

## 10. Risks and unknowns

| Risk | Severity | Notes |
|---|---|---|
| go-ios is primarily one maintainer | Medium | Production users (Sauce Labs, HeadSpin), active releases, real-device e2e in CI. Pin the version and isolate behind one module |
| Prebuilt WDA and DeviceKit come from `deviceboxhq.com`, not GitHub Releases | Medium | Third-party host run by the go-ios author. Pin artefacts and verify checksums if published (*unknown*); or build WDA on a macOS runner once |
| Prebuilt WDA is 13.2.0 vs upstream 16.12.x | Medium | Validate on the iOS versions in the fleet |
| Private Apple APIs drift with every iOS/Xcode release | Medium | WDA has a history of per-Xcode fixes (26.2, 26, 27); budget maintenance |
| Nothing in this document was run on hardware | — | Do the Appendix A spike before committing to Phase B |
| Per-invocation cost of `ios <cmd>` unknown | Low | Measure; keep UI traffic on persistent WDA HTTP |
| `--userspace` tunnel inside Docker unverified | Low | Test; fall back to running the tunnel on the host and pointing go-ios at it |
| Userspace tunnel vs kernel tunnel reliability on Windows | Low | go-ios 1.3.1 improved the error reporting; kernel tunnel is the fallback |

## Appendix A — spike checklist (1-2 days, one real iPhone on iOS 17+)

Run on Windows (with iTunes/Apple Devices installed) and on Linux.

```bash
ios version                                  # expect 1.3.2
ios list --details
ios pair --udid=<udid>
ios devmode get  --udid=<udid>               # enable on-device if needed; reboot; then: ios devmode enable --enable-post-restart
ios tunnel start --userspace                 # leave running; confirm http://127.0.0.1:60105/health answers
ios image auto --udid=<udid>                 # time first mount and re-mount
ios info --udid=<udid>
ios apps --list --udid=<udid>
ios launch com.apple.Preferences --udid=<udid> && ios kill com.apple.Preferences --udid=<udid>
ios screenshot --udid=<udid> --output=shot.png          # time it
ios syslog --udid=<udid>                                # Ctrl+C after a few seconds
ios ostrace --process=Preferences --udid=<udid>
ios sysmontap --udid=<udid>
ios crash ls --udid=<udid>
ios ui download wda --output=./wda
ios ui install wda --udid=<udid> --p12file=<p12> --p12password=<pw> --profile=<mobileprovision>
ios ui run wda --udid=<udid> --host-port=9400           # in a second terminal
ios ui status --driver=wda --wda-url=http://127.0.0.1:9400
time ios ui source --driver=wda --wda-url=http://127.0.0.1:9400 --output=source.json   # also fetch ?format=json via `ios ui api`
ios ui tap --driver=wda --x=100 --y=200 --wda-url=http://127.0.0.1:9400
ios ui app launch com.apple.Maps --driver=wda --wda-url=http://127.0.0.1:9400
ios profile add mitmproxy-ca.pem --udid=<udid>          # expect one on-device tap
```

Record: time per `ios` invocation, WDA `/source` latency, MJPEG frame rate, tunnel
reconnect behaviour after device sleep/reboot, and whether `ios` writes logs to stdout or
stderr in JSON mode.

## Appendix B — sources

- go-ios repository (`danielpaulus/go-ios`, `main` at v1.3.2): `README.md`, `main.go` usage
  block, `cmd_ui.go`, `cmd_device_ui_install.go`, `cmd_device_ui_run.go`,
  `cmd_device_hid.go`, release notes v1.0.217 → v1.3.2, issue #469 (Windows prerequisites).
- WebDriverAgent `README` and licence; Appium XCUITest driver docs ("Run Preinstalled WDA",
  "Remote XPC Tunnels"); `appium-ios-device` and `appium-ios-remotexpc` READMEs.
- pymobiledevice3 PyPI metadata (11.64.0, GPL-3.0-or-later) and developer CLI reference.
- mobile-next `devicekit-ios` `README` and `LICENSE`; mobilecli licensing via the
  `jev-ios-bridge` research note.
- `hugues-vnsgn/jev-ios-bridge` `docs/research/physical-iphone-device-layer.md`
  (2026-09-24) — the most thorough public comparison of WDA / DeviceKit / Maestro / idb /
  pymobiledevice3 / devicectl.
- `emazaheri/ios-agent` ADR 16 (Accessibility Inspector tree measurements) and
  `docs/real-device-setup.md` (WDA snapshot latency).
- Apple: "Interacting with devices using the command line" (devicectl), "App Store Connect
  API — get started", "Program enrollment", "Developer account overview" (Personal Team
  limits: 10 App IDs, 3 devices, 3 apps per device, 7-day profiles, "managed directly in
  Xcode"), crash-report symbolication docs.
- Appium XCUITest driver: "Manual Configuration for a Generic Device" (unsigned prebuilt
  WDA, `resigner`, free-account bundle-ID constraints), "Real Device Provisioning Profile".
- `emazaheri/ios-agent` "Use a physical iPhone" (free Apple IDs need their own bundle ID;
  signing in to Accounts alone creates no certificate).
- Frida docs, "iOS" (non-jailbreak mode).
- DarkRide: `python/ios_bridge.py`, `backend/services/ios-device-manager.ts`,
  `backend/services/providers/ios-device.ts`, `backend/services/device-api.ts`,
  `backend/services/automation-runner.ts`, `backend/websocket/live-stream.ts`,
  `backend/services/capture-handlers.ts`, `backend/index.ts`, `ROADMAP.md`,
  `COMMERCIAL.md`, `python/requirements.txt`, `Dockerfile`.

## Implementation notes (2026-11-30)

Phase A (wiring) and the Phase B tooling swap were implemented for everything that needs no signing identity.
Code is in `backend/services/ios/` (go-ios client, binary manager, tunnel supervisor, WDA client) and
`backend/services/ios-device-manager.ts`. `python/ios_bridge.py` and the `pymobiledevice3` requirement are gone.

### Verified on this machine (Windows, Apple Devices app installed, no iPhone attached)

- The pinned `go-ios-win.zip` downloads, matches its published sha256, and contains `ios.exe`.
- `ios version` → `{"version":"1.3.2"}`; `ios list` → `{"deviceList":[]}` in ~250 ms per invocation, through the
  real Apple Mobile Device service on `127.0.0.1:27015`.
- `ios tunnel start --userspace` runs **without administrator rights** on Windows, is ready in ~1.3 s, and its
  HTTP API answers on `127.0.0.1:60105`. A second supervisor adopts it; stopping it leaves no process behind.
- Error output and exit codes match the source (below).

### Verified on Linux (Ubuntu 24.04, x64, usbmuxd installed but not running, no iPhone attached)

- The v1.3.2 Linux archive holds **`ios-amd64` and `ios-arm64` and no plain `ios`**, so the first version of
  the downloader could never install go-ios on Linux. It now picks the entry by `process.arch` and installs it
  as `ios`. The macOS archive holds one universal `ios`, the Windows one `ios.exe`. All three match their
  pinned sha256.
- `ios version` → `{"version":"1.3.2"}` in ~0.6 s.
- With no usbmuxd socket, `ios list` fails with
  `failed getting device list: dial unix /var/run/usbmuxd: connect: no such file or directory`. This is now
  classified as `USBMUXD_UNAVAILABLE`, so the provider shows the install-usbmuxd hint.
- `ios tunnel start --userspace` runs as an ordinary user (uid 1000): `/health` answers 200 within ~1 s,
  `/ready` stays 503 while no device can be swept, `/tunnels` is `[]`, and SIGTERM stops it cleanly.

### Corrections to this document, from the go-ios v1.3.2 source and from running it

| Earlier claim | Reality |
|---|---|
| Tunnel-info API on port 28100 | **60105** (`defaultHttpApiPort`). 28100 appears only in stale help text. Endpoints: `GET /health`, `/ready`, `/tunnels`, `/tunnel/{udid}` (GET/DELETE), `/shutdown`. |
| Command output is always JSON on stdout | Results are JSON on **stdout**; all **log lines are JSON on stderr** (`{"time","level","msg",…}`). A WARN "agent is not running" is printed on every call without an agent. Some results exist only as logs: `launch` reports the pid as an INFO line on stderr, and `pair`, `install`, `uninstall`, `kill`, `reboot`, `shutdown` print nothing on stdout. |
| Failure = non-zero exit | Mostly, but **`image auto`, `reboot` and `shutdown` log an ERROR and still exit 0**. The client treats an ERROR log as failure. |
| `ios list --details` for discovery | Reads lockdown for every device and aborts if any fails. Use `list` + `lockdown get`. |
| `ios apps --list` | Prints plain text, not JSON. Use `ios apps` (a JSON array of plist dictionaries). |
| `ios tunnel start` needs no special handling | It writes pair records to its **working directory** by default; DarkRide passes `--pair-record-path` and a private cwd. |
| `ios image auto` caches somewhere sensible | Defaults to `./devimages` relative to the cwd; DarkRide passes `--basedir`. |
| The userspace tunnel covers iOS 17+ | **iOS 17.4 and later only**, and Wi-Fi-attached devices are skipped (from `manualPairingTunnelStart` and `shouldSkipDevice`). |
| `instruments fps\|network`, `hid`, `kill --watch` available | These are on `main`, **not in v1.3.2** (the pinned release). The README on `main` documents them. |
| Python bridge needed `data/ios/WDA.ipa` compiled on macOS | go-ios downloads a prebuilt runner (`ios ui download wda`); nothing in DarkRide needs a Mac. |
| "No Apple USB stack on this machine" (an early guess) | It was installed and running; the service name I queried did not match. |

go-ios has no "sleep device" command, so `device sleep` on iOS locks the screen through WebDriverAgent.

### Bugs found while implementing (kept as a record of what to watch for)

- **The automation sandbox exposes every prototype member of `DeviceAPIImpl` to scripts and reads each one**
  (`automation-sandbox.ts` `discoverMethods`). An iOS helper written as a throwing getter broke every Android
  run, and a helper method would have been callable from scripts outside the scope gating. iOS helpers are
  therefore instance fields, with regression tests and the existing `automation-host-scopes` guard.
- Registering the `ios-device` provider makes `DeviceManager.pollDevicesFromProviders` reconcile iOS UDIDs as
  adb devices (root check, getprop, stay-awake). It now skips that provider.
- iOS rule automations skipped ATX-free mode and would have called the Android bridge.
- Discovery cached a battery-less device-info object, so the status endpoint showed no battery for 10 s.

Found in review, fixed with regression tests:

- **Live-view taps missed by the screen scale.** The viewer scales clicks into the screen size the stream
  reports, the iOS stream reported 0×0, so clicks arrived in screenshot pixels while WebDriverAgent taps in
  points (2× or 3× smaller). The stream now reports WebDriverAgent's window size in points.
- **`capture_screenshot` (AI tool) said every iPhone was offline.** It checked `DeviceManager`'s online set,
  which deliberately excludes iOS. It now asks the iOS manager.
- **Two devices starting WebDriverAgent together could get the same port** (the free-port probe passes until
  go-ios binds it, seconds later), and the second device would then drive the first one's runner. Ports are now
  held from allocation until the runner ends.
- **Starts were not cancellable.** A WebDriverAgent start still in flight survived `stopWda`, unplugging the
  device and server shutdown, leaving a runner behind; a developer-image mount (up to 10 minutes) survived
  shutdown. Starts now check a per-device epoch and `stopped`; `stop()` aborts the mount.
- **Opening the live view or starting an automation could stall for minutes** waiting for WebDriverAgent
  (before the run's own timeout and cancel exist). `launchWda` takes `waitMs`: 10 s for the live view, 30 s
  for an automation; the start carries on in the background.
- **A failed syslog start stayed "running" forever**, and stopping a stream while it was starting leaked the
  `ostrace` process.
- **Capture could release an automation's iOS lock**: it marked the device busy without checking and idle on
  stop. It now uses `tryAcquireBusy` like Android.
- **The iOS-only endpoints accepted Android serials** (`ios-prepare` would start the tunnel agent and run
  `image auto` against them). They now answer 400 for a device that is not an iPhone.
- iOS `click(selector, timeout)` ignored `timeout`, wrote an extra `getDOM` entry to the execution log, and
  could hide a WebDriverAgent failure. "trust" anywhere in an error read as "not paired", so an untrusted
  free-account WebDriverAgent got pairing advice; it is now `DEVELOPER_NOT_TRUSTED` with the Settings path.

Found by checking the code against the go-ios v1.3.2 source and the WebDriverAgent it installs:

- **Every tap would have 404ed.** `ios ui download wda` fetches WebDriverAgent **13.2.0**, whose route table
  (`WebDriverAgentLib/Commands`, `FBRoute`) has `POST /session/:id/wda/tap` with `x`/`y` in the body, and no
  `/wda/tap/:uuid`. The client called `/wda/tap/0`. Fixed, and a test now runs every `WdaClient` method against
  the 13.2.0 route table. Every other route and body the client uses exists in 13.2.0.
- **The default runner bundle id was one nobody would have.** go-ios installs WebDriverAgent as
  `com.deviceboxhq.goios.WebDriverAgentRunner.xctrunner`, and a free Apple ID needs its own prefix anyway.
  DarkRide now finds an installed runner by name (`*WebDriverAgentRunner*`, preferring `.xctrunner`), then falls
  back to go-ios's default; `ios_wda_bundle_id` still overrides.
- `ios ui run wda` and `ostrace --follow` are missing from the v1.3.2 `--help` text but present in the source
  (`cmd_device_ui_run.go`, `main.go`); the help is stale, the commands are fine.
- **The scheduler never picked an iPhone**, and the capture-session screenshot endpoint said every iPhone was
  offline: both asked `DeviceManager`, which never marks iOS devices online. They now ask the iOS manager.
- **WebDriverAgent finishing after the live view's wait** left viewers at 0×0, sending pixel taps. Touches are
  now dropped until the size is known, the size is re-checked every ~2 s, and viewers are re-announced with it.
  Script UI calls wait for a start in progress rather than failing "not running".

### Faster live view without signing

`ios screenshot --stream` (go-ios v1.3.2, `ios/instruments/screenshot.go`) keeps one instruments connection open,
takes screenshots back to back, converts each PNG to JPEG and serves them as multipart MJPEG. It removes the
per-frame process start and connection setup of `ios screenshot`. Two problems in v1.3.2: it listens on
`0.0.0.0` with no flag to change it and no authentication, and when a screenshot fails its capture loop stops
while the HTTP server keeps running. DarkRide therefore uses it only behind the `ios_fast_stream` setting (off by
default, documented with a warning), treats 10 s without a frame as a dead stream, and falls back to polling.
A bind-address flag for go-ios would remove the warning; the setting can then default on.

The faster routes not taken yet: WebDriverAgent's own MJPEG server (needs signing), DeviceKit's H.264 stream
(needs signing; licence unchecked), and USB screen mirroring (the QuickTime protocol; no signing, 30–60 fps, to be
investigated on a device).

### Verified with a real iPhone (Windows 11, Apple Devices app, go-ios v1.3.2, 2026-12-01)

- The pinned `go-ios-win.zip` downloads and installs, `ios list` finds the phone over USB, and the userspace
  tunnel agent starts and reports ready.
- A phone whose trust had been reset fails `lockdown get` with
  `failed to start new lockdown session: InvalidHostID`, classified `NOT_PAIRED` as intended.
- `ios pair` does not wait for the Trust tap: the first call fails with
  `Please accept the PairingDialog on the device and run pairing again!` even with the dialog already on
  screen, and the next call after the tap succeeds. `GoIosClient.pair` now retries that case every 2 s for up to
  60 s; the device check takes `--pair`.
- On iOS 26.4.1 (iPhone14,4): lockdown values, battery, Developer Mode, the userspace tunnel, the app list, the
  process list, launching and killing Settings, screenshots (~1 s each, 1125×2436 PNG of ~4.8 MB), crash reports
  and os_trace all work, with the output shapes the code expects.
- **Mounting the developer image fails on Windows and Linux**: go-ios asks `https://gs.apple.com/TSS/controller`
  for the personalisation signature with normal TLS verification, and gs.apple.com's chain ends at Apple Root CA,
  which only macOS trusts (`x509: certificate signed by unknown authority`, reproduced on Linux without a device).
  go-ios's comment that gs.apple.com "serves a valid public certificate" is wrong. DarkRide now adds Apple Root
  CA to go-ios's `SSL_CERT_DIR` on Linux (verified against gs.apple.com: HTTP 200 with it, the same error
  without), and classifies the failure with the Windows fix (a one-time `certutil -user -addstore Root`).
- The tunnel's JSON tags are `userspaceTun` / `userspaceTunPort`; DarkRide read `userspaceTUN`, so a userspace
  tunnel showed as not userspace. Fixed.
- With Apple Root CA trusted on the Windows host, the developer image mounts (~3 s) and 13 of 14 checks pass.
- **`ios screenshot --stream` ignores `--port`** and always serves on 3333: `ios forward` declares
  `[--port=<mapping>]...`, docopt then parses `--port` as a list for every command, and the command's
  `Args.String("--port")` fails silently (`webinspector cdp --port` has the same bug). Opening
  `http://localhost:3333/` on the laptop showed the phone's screen, at a low frame rate. DarkRide now connects
  on 3333 and allows one fast stream at a time until the pinned go-ios honours `--port`.
- Measured: the fast stream runs at **2.0 fps** (~254 KiB JPEG frames) against ~0.9 s per native screenshot
  (4.8 MB PNG), so about twice the polling rate. Not a video feed; USB screen mirroring is the remaining
  no-signing route to one.
- **`ios image list` prints nothing on stdout**: its result is only in log lines (`"none"`, or one
  `"image signature"` per mounted image). DarkRide read stdout, so a mounted image always read as not mounted
  (and the check tried to mount again). It now reads the log lines.

### Still unverified — needs a real device (Appendix A)

- The fast stream's real frame rate, and whether go-ios's stream server comes up on iOS 17.4+ through the tunnel.

- Error strings that come from the device, not go-ios, so they could not be checked against its source: the
  untrusted-developer message (`DEVELOPER_NOT_TRUSTED`), `InvalidHostID` and `UserDeniedPairing` (`NOT_PAIRED`).

`npx tsx scripts/ios-device-check.ts` runs every no-signing step below against an attached iPhone, checks
each output has the keys the code reads, and writes shape-only fixtures (keys and types, no values) to build
tests from, plus the redacted raw output, which stays private.

- Output shapes that could only be read from source: `lockdown get` keys, `batteryValues`
  (`com.apple.mobile.battery`), `image list`, `ps`, `crash ls`, `ostrace` entries, the tunnel JSON field names.
- `ios ui run wda` end to end, including a free-account runner with a custom bundle id, and whether go-ios's
  signer remaps nested bundle ids.
- Whether `ios launch`, `screenshot` and `ostrace` need the tunnel on iOS 17.0–17.3 and below 17.
- The XML → `DOMNode` mapping against real WDA output (the Python bridge's mapping was ported unchanged).
- The `--userspace` tunnel inside Docker.
