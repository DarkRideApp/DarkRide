# iOS devices

DarkRide drives iPhones and iPads through [go-ios](https://github.com/danielpaulus/go-ios) (MIT), a
cross-platform command-line tool that DarkRide downloads and checksum-verifies on first use. It needs no
Mac, no Xcode and no Apple Developer account for everything in the **Works without signing** column below.

## What works

| Capability | No Apple account | With WebDriverAgent installed |
|---|---|---|
| Discovery, pairing, device details, battery | yes | yes |
| Screenshots | yes (developer image mounted) | yes, faster |
| Live view | read-only; with touch on iOS 27+ ([touch over HID](#touch-without-webdriveragent-ios-27)) | yes, with touch input |
| Launch / stop apps, app list, app info | yes (developer image mounted) | yes |
| Process list, crash reports | yes | yes |
| Device log (syslog panel) | yes | yes |
| Reboot / shut down | yes | yes |
| HTTPS capture (WireGuard + mitmproxy) | yes: one-time setup from the browser, then hands-off ([always-on capture](#always-on-capture)) | yes |
| Tap, swipe, long-press, hardware buttons | iOS 27+ only, with [touch over HID](#touch-without-webdriveragent-ios-27) | yes |
| Typing, UI tree, selectors, `device.click(...)` | no | yes |
| Frida, shell, root | no | no |

`device.startApp`, `stopApp`, `getAppInfo`, `screenshot` and `deviceInfo` work in automations without
WebDriverAgent. Anything that reads the screen's UI tree or types (`click`, `setText`, `getDOM`, `exists`, …)
needs it. On iOS 27 and later, coordinate touches (`tapAt`, `swipe`, `scroll`, `pressKey`) can go over HID
instead.

## Compared with Android

"No Apple account" is everything above that needs no signing. "With WebDriverAgent" assumes it is installed
and running on the device (see [WebDriverAgent](#webdriveragent-ui-automation)).

| Area | Feature | Android | iOS, no Apple account | iOS, with WebDriverAgent |
|---|---|---|---|---|
| **Setup** | Host needs | adb | usbmuxd (Linux), Apple Devices app or iTunes (Windows), nothing (macOS) | same |
| | Device prep | USB debugging | Trust, Developer Mode, developer image (mounted automatically) | plus WebDriverAgent and "Enable UI Automation" |
| | Discovery, pairing, model, OS version, battery | ✅ | ✅ | ✅ |
| | Emulators | ✅ | ❌ | ❌ |
| | Root | ✅ on rooted devices | ❌ | ❌ |
| **Live view** | Screen | ✅ H.264 video (scrcpy), up to 30 fps | ⚠️ ~1 fps from screenshots; ~2 fps with the [opt-in stream](#faster-live-view-opt-in) | ⚠️ screenshot polling, up to ~5 fps, or the opt-in stream |
| | Touch, swipe, long-press | ✅ multi-touch | ⚠️ iOS 27+: single touch over HID, opt-in; older: view only | ✅ single touch |
| | Keyboard and text | ✅ | ❌ | ✅ typing |
| | Hardware buttons | ✅ back, home, recents, power, volume | ⚠️ iOS 27+ over HID: home, volume, lock (sleep/wake) | ⚠️ home and volume |
| | Clipboard sync, scroll wheel | ✅ | ❌ | ❌ |
| **Device** | Reboot, shut down | ✅ | ✅ | ✅ |
| | Sleep / lock | ✅ | ⚠️ iOS 27+ over HID: turns the display off | ✅ locks the screen |
| | Wake and unlock | ✅ | ⚠️ iOS 27+ over HID: wakes; unlocks only a phone with no passcode | ❌ (the passcode cannot be entered) |
| | Shell | ✅ | ❌ | ❌ |
| | ADB proxy | ✅ | ❌ | ❌ |
| **Apps** | List, app info, launch, stop | ✅ | ✅ | ✅ |
| | Install | ✅ any APK | ❌ only apps signed for the device | ❌ |
| | Pull an app off the device | ✅ | ❌ App Store apps are encrypted | ❌ |
| | Process list, crash reports | ✅ | ✅ | ✅ |
| | Device log | ✅ logcat | ✅ os_trace | ✅ |
| **Automation** | `startApp`, `stopApp`, `getAppInfo`, `deviceInfo`, `screenshot` | ✅ | ✅ | ✅ |
| | `tapAt`, `swipe`, `scroll` | ✅ | ⚠️ iOS 27+ over HID | ✅ |
| | `click`, `longClick`, `setText` (by selector) | ✅ | ❌ | ✅ |
| | `getDOM`, `exists`, `waitFor`, `getText`, selectors | ✅ uiautomator2, fast | ❌ | ⚠️ accessibility tree; a read takes 1–10 s, longer right after an app changes |
| | `pressKey` | ✅ any key | ⚠️ iOS 27+ over HID: home, volumeup, volumedown, lock | ⚠️ home, volumeup, volumedown |
| | `setText` | ✅ replaces the text | ❌ | ⚠️ appends to the field |
| | `getWebViewInfo` | ✅ | ❌ | ❌ |
| | Popup rules | ✅ | ❌ | ✅ |
| | Scheduled and HTTP triggers | ✅ | ✅ for scripts that only launch apps and take screenshots | ✅ |
| | Wake, unlock and screen-off around scheduled runs | ✅ | ⚠️ iOS 27+ over HID, no passcode | ❌ |
| | `device.httpGet` / `httpPost`, proxy pool, `ctx.tools` | ✅ | ✅ (server-side) | ✅ |
| **HTTPS capture** | WireGuard + mitmproxy | ✅ | ✅ | ✅ |
| | Tunnel and CA setup | ✅ automatic on rooted devices | ⚠️ once per phone: profile sent over USB, two taps (Install, trust) in the live view; nothing per capture | same |
| | `setProxy` in scripts | ✅ proxy and device tunnel | ⚠️ proxy; the always-on tunnel carries it | same |
| | Filters, WebSocket decoders, TLS fingerprint spoofing | ✅ | ✅ (server-side) | ✅ |
| | Apps that pin certificates | ✅ bypass with Frida | ❌ | ❌ |
| **Frida** | Attach, spawn, scripts, Gadget injection | ✅ | ❌ | ❌ |
| **App analysis** | Decompile, resources, React Native/Hermes, protobuf, version diffs | ✅ APKs | ❌ no IPA analysis | ❌ |
| **AI tools and MCP** | Screenshot | ✅ | ✅ | ✅ |
| | Shell, Frida and APK tools | ✅ | ❌ | ❌ |
| **Sessions** | History, logs, screenshots, captured traffic | ✅ | ✅ | ✅ |

Frida, shell, root, pulling apps and decrypting certificate-pinned traffic are not available on a stock iPhone
whatever the tooling; they stay Android-only. The no-account rates were measured on an iPhone 13 mini (iOS 26.4.1) from Windows: a native
screenshot takes about 0.9 s (a 4.8 MB PNG), and the opt-in stream delivers about 2 frames a second (~250 KiB
JPEGs). The WebDriverAgent rate is not measured yet.

## Prerequisites

**On the machine running DarkRide**

| OS | Needs |
|---|---|
| Windows | The **Apple Devices** app (Microsoft Store) or iTunes. It provides the usbmuxd service on `127.0.0.1:27015`. For iOS 17 and later, also trust **Apple Root CA** once (below). |
| Linux | `sudo apt install usbmuxd` (or your distro's equivalent) |
| macOS | nothing |
| Docker | mount the host's usbmuxd socket (`-v /var/run/usbmuxd:/var/run/usbmuxd`), or set `USBMUXD_SOCKET_ADDRESS=host:port` |

Nothing needs administrator rights: the tunnel agent DarkRide starts runs in go-ios's userspace mode.

**On the device**

1. Connect it by USB, unlock it and tap **Trust This Computer** (then **Pair** on the device page if asked).
2. **Developer Mode**: Settings → Privacy & Security → Developer Mode → On. The device restarts.
   (iOS 16 and later. The switch only appears after a developer-signed app has been installed, or after
   `ios devmode reveal`.)
3. Keep the device unlocked while DarkRide mounts the **developer disk image**. The first mount downloads
   it, so the server needs internet once.

**Apple Root CA on Windows.** On iOS 17 and later, mounting the developer image asks Apple's signing server
(`gs.apple.com`) to personalise it. That server's certificate chains to Apple Root CA, which macOS trusts and
Linux and Windows do not. DarkRide adds it for go-ios on Linux. On Windows, import it once into your user's
trusted roots (no administrator rights; Windows asks you to confirm):

```
curl -o AppleIncRootCertificate.cer https://www.apple.com/appleca/AppleIncRootCertificate.cer
certutil -user -addstore Root AppleIncRootCertificate.cer
```

Its SHA-256 fingerprint is `B0:B1:73:0E:CB:C7:FF:45:05:14:2C:49:F1:29:5E:6E:DA:6B:CA:ED:7E:2C:68:C5:BE:91:B5:A1:10:01:F0:24`.
You only need it when the image is not mounted yet; once it is, it stays mounted until the device restarts.

For iOS 17.4 and later DarkRide also runs go-ios's tunnel agent (it starts it for you). The userspace tunnel
does not support iOS 17.0–17.3 or devices attached over Wi-Fi, so on those, screenshots, app launch and the
process list are unavailable.

## Checking and fixing the setup

`GET /v1/device/ios-readiness/:udid` reports what is and is not in place:

```json
{
  "paired": true, "iosVersion": "17.5.1",
  "developerMode": true, "developerImage": false,
  "tunnel": { "required": true, "supported": true, "up": true, "agent": "running" },
  "wda": { "running": false, "bundleId": "com.yourname.WebDriverAgentRunner.xctrunner" }
}
```

`POST /v1/device/ios-prepare/:udid` brings up the tunnel and mounts the developer image, returning the same
report. Commands that need the developer image also do this on demand the first time they fail for lack of it.

### Checking a device end to end

`npx tsx scripts/ios-device-check.ts` runs everything in the **No Apple account** column against the first
attached device (or `--udid <udid>`): pairing, details, battery, Developer Mode, the tunnel, the developer image
(`--mount` mounts it if missing), apps, processes, launching and killing Settings, a screenshot, crash reports and
the device log. On iOS 27 and later, `--mount` mounts the pinned Xcode 27 image, and `--remount` replaces an
image that is already mounted with it. `--hid` checks touch over HID, after `npm run ios:hid:build`. It opens
Settings, swipes up from the bottom edge, and passes if the screen changed. It also taps the status bar and
presses the home button. It prints a pass/fail table and writes, to `<data root>/ios-device-check-<timestamp>`:
`report.md`; `fixtures/`, the shape of each output (keys and types, every value replaced) for building tests;
and `raw/`, the output itself with serial numbers, phone numbers, MAC addresses and the UDID redacted. `raw/`
still holds your app list, process list, log lines and a screenshot: keep it private. Stop DarkRide first, or
the script shares its tunnel agent.

## WebDriverAgent (UI automation)

Tap, swipe, typing and the accessibility tree are only available to code running inside a signed XCUITest
runner on the device. [WebDriverAgent](https://github.com/appium/WebDriverAgent) (BSD) is that runner. Apple
requires it to be signed with a development identity before the device will run it.

DarkRide cannot install WebDriverAgent for you yet (it needs your signing identity). Once it is on the
device, DarkRide starts and stops it, forwards its port and drives it.

### Getting it onto the device

A **free Apple ID is enough**; a paid Developer Program membership is not required. The constraints Apple
puts on free accounts ("Personal Team"):

- the signature lasts **7 days**, then WebDriverAgent has to be re-signed and reinstalled;
- at most 3 apps per device and 10 App IDs;
- the bundle id `com.facebook.WebDriverAgentRunner` is already registered to someone else, so choose **your
  own unique bundle id** (for example `com.yourname.WebDriverAgentRunner`);
- you must trust the developer on the device: Settings → General → VPN & Device Management.

Getting a free-account identity today means using Xcode on a Mac once (sign in under Settings → Accounts,
build the `WebDriverAgentRunner` scheme to your device with a unique bundle id). A paid account can create the
signing assets from any OS with `ios sign provision appstoreconnect` (an App Store Connect **team** API key is
required). Either way you end up with WebDriverAgent installed on the device under some bundle id.

DarkRide finds the runner on the device by its bundle id (any installed app whose id contains
`WebDriverAgentRunner`, preferring the `.xctrunner` one), so a custom prefix such as
`com.yourname.WebDriverAgentRunner.xctrunner` needs no configuration. If yours is named differently, set the
`ios_wda_bundle_id` setting (or the `IOS_WDA_BUNDLE_ID` environment variable) to it, **including the
`.xctrunner` suffix** if there is one. With nothing found, DarkRide uses go-ios's default,
`com.deviceboxhq.goios.WebDriverAgentRunner.xctrunner`.

Also enable **Settings → Developer → Enable UI Automation** on the device. iOS asks for the passcode
about once a day for this.

### Starting it

DarkRide starts WebDriverAgent when you open the live view and at the start of an automation run. It waits up to
10 seconds (live view) or 30 seconds (automation) and then carries on without it while the start finishes in the
background: the live view is read-only until then, and UI calls in a script fail with "not running". You can also
use `POST /v1/device/wda/launch/:udid`, `…/wda/stop/:udid` and `GET …/wda/status/:udid`. WebDriverAgent listens
on a local port in `9400–9499`.

## Touch without WebDriverAgent (iOS 27+)

From iOS 27, the developer services include CoreDevice's HID services, which Xcode's device remote control
uses. DarkRide can send taps, swipes, long presses and hardware buttons through them, with **no
WebDriverAgent and no Apple account**. It needs:

- **iOS 27 or later.** Older versions do not offer the service.
- **Xcode 27's developer disk image.** go-ios mounts an older image that lacks the HID services. On iOS 27
  and later DarkRide mounts Xcode 27's image instead (build 27B52). It downloads the image from a public
  mirror, pinned by commit, and checks each file's sha256. If a device already has the old image mounted,
  DarkRide unmounts it and mounts the new one the first time touch is needed. That stops a running
  WebDriverAgent's session.
- **The helper, `darkride-ios-hid`.** This is a small Go program in `tools/ios-hid` that holds the touch
  session open. A session takes about 0.1 to 0.7 s to open, and each touch after that is sent at once.
  DarkRide downloads it the first time it is needed from the `ios-hid-v<version>` GitHub release, and checks
  it against the sha256 pinned in `backend/services/ios/hid-helper-binary.ts`, as it does for go-ios. No Go
  is needed. The build is reproducible, so `npm run ios:hid:build` (needs Go) gives the same file as the
  release. A local build, or `IOS_HID_HELPER_PATH`, takes precedence over the download.
- **Touch input in Settings → iOS** (the `ios_touch_backend` setting, or `IOS_TOUCH_BACKEND`):
  - **Touch over HID** (`hid`) uses HID only, and reports why when it cannot.
  - **Automatic** (`auto`) uses HID when it works for the device and WebDriverAgent otherwise.
  - **WebDriverAgent only** (`wda`), the default, never uses HID.

  The page shows the mode in force, including one set by `IOS_TOUCH_BACKEND`; a value saved there takes
  precedence over the variable. A change applies from the next touch. Reopen a live view that is already
  open, so it measures the screen the new way.

Typing and the UI tree still need WebDriverAgent. Without WebDriverAgent, the live view and scripts work in
the screenshot's pixel size instead of points.

In the live view, click to tap, hold still for half a second to long-press, and drag to swipe. The phone gets
the whole gesture when you let go of the mouse, as a straight line from where you pressed to where you let go,
taking as long as the mouse was moving (0.1 to 1 s). It does not follow the mouse while the button is down.
When touch is off, a note under the live view says why (for example "WebDriverAgent is not running", with a
link to Settings → iOS on iOS 27 and later), and a tap or swipe that fails says what went wrong. Two limits:

- **Portrait only.** The digitizer takes the screen's native portrait axes.
- **The display must be awake.** While it is asleep, touches are accepted and dropped. Press `lock` (it
  toggles sleep and wake), then swipe up from the bottom edge. A phone with no passcode unlocks that way.

Before an automation runs, DarkRide wakes the phone and unlocks it. After a scheduled run, it turns the display
off again, as on Android. `POST /v1/device/command/:udid` with `wake` or `sleep` does the same by hand. DarkRide
reads whether the display is on from a screenshot, which is all black while it is asleep. It only swipes past
the lock screen right after waking the phone, because on a display that was already on the same swipe would
send an open app home. A phone with a passcode is woken but stays on the lock screen. For unattended runs,
leave the passcode off, or set Auto-Lock to Never on a phone that stays plugged in.

A swipe that starts at a screen edge counts as coming in over it. A swipe up from the bottom row goes home,
and one down from the top opens Notification Center.

Tested on an iPhone 13 mini on iOS 27.2.1 with Xcode 27's image mounted, using the go-ios library this helper
is built on: tap, edge swipe, long press, the home and lock buttons, and touch on the lock screen. DarkRide's
own path also passed on that phone from Windows: go-ios 1.3.2 swapped in the image, then the helper drove the
phone through go-ios's userspace tunnel. The session was ready in 0.3 s, a swipe home took 315 ms, a tap 41 ms
and the home button 326 ms. `scripts/ios-device-check.ts --remount --hid` repeats that check.

## Faster live view (opt-in)

By default the live view takes one screenshot at a time. Setting `ios_fast_stream` to `true` (or
`IOS_FAST_STREAM=1`) makes it use go-ios's screen stream instead: one long-running `ios screenshot --stream`
per device that pushes JPEG frames continuously, with no signing identity needed. If the stream fails to
start, stops delivering frames for 10 seconds, or exits, the view says so and goes back to screenshots.

> **Warning.** go-ios serves this stream on **every network interface** (`0.0.0.0`), with no password, on a
> port **3333** (go-ios 1.3.2 ignores the port it is asked for, so this is fixed, and only one device at a time
> can use the fast stream; others stay on screenshots). While a live view is open, anyone who can reach the DarkRide host on that port can watch
> the device's screen. Only turn it on when the host is on a network you trust, or firewall that port range.
> In Docker the stream stays inside the container unless you publish those ports.

## Capturing HTTPS traffic

### Always-on capture

> **Not yet run on a phone.** The parts that need one still have to be checked: whether the profile is held
> on iOS 27, whether Connect On Demand brings the tunnel up, and how long the phone takes to reconnect after a
> capture starts. The pass-through and the switch to recording have run against real mitmdump: a real
> HTTPS request went through the pass-through undecrypted, and each switch took under a second.

The iPhone page's **HTTPS capture setup** card sets a phone up once, from the browser. After that, every
capture (from the page, an automation, or `device.setProxy`) starts with nothing to do on the phone.

1. **Install the WireGuard app.** The card opens the App Store on the phone. Install WireGuard from the live
   view. An Apple ID must be signed in on the phone.
2. **Send the profile.** DarkRide sends a configuration profile over USB (`ios profile add`). It holds the
   phone's WireGuard tunnel to DarkRide, set to Connect On Demand so it is always up, and DarkRide's mitmproxy
   certificate.
3. **Install it.** In Settings, tap **Profile Downloaded**, then **Install**, and enter the passcode if asked.
   iOS drops a downloaded profile after a few minutes, so send it again if it has gone.
4. **Trust the certificate.** Settings → General → About → Certificate Trust Settings → turn on the
   certificate. It is listed under its own name, mitmproxy's: **mitmproxy**. The card shows the name.
5. **Open WireGuard once.** It takes over the tunnel from the profile the first time it opens.

Apple requires the taps in steps 3 and 4 on a phone that is not supervised. With touch over HID they are
made in the live view, so the phone can stay plugged into a remote machine. Without WebDriverAgent there is
no typing from the keyboard: enter a passcode or a search by tapping the phone's on-screen keyboard.

How it works:
- Each phone gets its own UDP port (51821–51899), so it never collides with Android captures on 51820 or with
  another phone.
- Between captures, a pass-through mitmdump serves that port. It forwards everything and decrypts and
  records nothing, so the phone stays online.
- Starting a capture swaps in the recording mitmdump on the same port and keys. The phone reconnects by
  itself: the capture's **connectivity** check turns green when it does. Automations, `device.setProxy` and
  `device.setTlsProfile` wait for it, up to 30 s. The server log records how long each reconnect took.
- Every way out of recording brings pass-through back: stop, a crash, or a capture that failed to start.
  After a server restart, every phone that was set up gets its pass-through again.

Requirements and limits:
- The phone connects to this machine over the network, not over USB. It must be on a network that reaches
  this machine's UDP port, normally the same Wi-Fi or LAN. Open that port in the firewall.
- The address is this machine's LAN address. Set `ios_capture_host` to use another. If it changes, the card
  says so: send the profile again.
- While set up, the phone's internet goes through DarkRide all the time. If DarkRide is down, the phone is
  offline until it is back. **Turn off** on the card removes the profile, then stops the tunnel. A
  profile that was sent but never installed has nothing to remove. If iOS refuses the removal, the tunnel
  stays up: remove the profile by hand under Settings → General → VPN & Device Management, or use
  **Turn off anyway**, which leaves the phone with no internet until the profile is gone.
- DarkRide cannot read whether the certificate is trusted. If a capture shows HTTPS requests failing their
  TLS handshake, it is still off.
- The tunnel carries IPv4 only (`AllowedIPs = 0.0.0.0/0`, as with the QR code). On a network with IPv6, an app
  that connects over IPv6 bypasses the capture.
- The card shows what the phone reported up to a minute ago, and asks it again after each button.
- Apps that pin their certificates still cannot be decrypted (no Frida on iOS).
- The profile contains the tunnel's private key, as does the QR code. Sending or downloading the profile
  and showing the QR code all need the `core.traffic:manage` permission. The key is kept in
  `data/wireguard/<device>.json`, readable by DarkRide's user only on Linux and macOS. The file written
  for the push is deleted straight after, and any left by a crash are deleted when the server starts.
- Two phones can be set up at once; each push waits for the one before it.

### By QR code

The card's **Set up with a QR code instead** keeps the old route: scan the WireGuard QR code in the
WireGuard app, then install and trust the mitmproxy certificate from mitm.it. That tunnel is not on
demand: switch it on for each capture. It points at the shared port, so it works only while always-on
capture is off for the phone; the card hides it once the profile has been sent.

## Configuration

Settings marked "setting" are edited in **Settings → iOS**, which shows the value in force and where it
comes from. A saved setting takes precedence over its environment variable.

| Setting | Purpose |
|---|---|
| `GO_IOS_PATH` | Use this `ios` binary instead of downloading the pinned release. |
| `GO_IOS_AGENT_HOST`, `GO_IOS_AGENT_PORT` | Where the tunnel agent listens (default `127.0.0.1:60105`). If an agent is already answering there, DarkRide uses it instead of starting its own. |
| `USBMUXD_SOCKET_ADDRESS` | Reach a usbmuxd on another host. |
| `ios_fast_stream` setting / `IOS_FAST_STREAM` | `true` for the faster live view. Off by default: see the warning under [Faster live view](#faster-live-view-opt-in). |
| `ios_wda_bundle_id` setting / `IOS_WDA_BUNDLE_ID` | Bundle id of the installed WebDriverAgent runner, when DarkRide cannot find it by name. |
| `ios_capture_host` setting | The host an always-on capture profile points the phone at (default: this machine's LAN address). |
| `ios_touch_backend` setting / `IOS_TOUCH_BACKEND` | `wda` (default), `auto` or `hid`: see [Touch without WebDriverAgent](#touch-without-webdriveragent-ios-27). |
| `IOS_HID_HELPER_PATH` | Use this `darkride-ios-hid` build instead of the local build or download. |

The go-ios release is pinned in `backend/services/ios/go-ios-binary.ts`, with its sha256. The Xcode 27
developer image is pinned in `backend/services/ios/developer-image.ts`, and the HID helper's version in
`backend/services/ios/hid-helper-binary.ts`.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| iOS provider "unavailable", or no iPhone listed | The Apple USB service is not running. Install the Apple Devices app / iTunes (Windows) or `usbmuxd` (Linux), reconnect the device. |
| Listed, but no name or model | Not paired. Unlock it and tap Trust, then Pair. |
| "Developer Mode is off" | Turn it on (see above). |
| "developer disk image is not mounted" | Use `ios-prepare`, with the device unlocked and the server online. |
| Mounting fails with "certificate signed by unknown authority" for `gs.apple.com` | The host does not trust Apple Root CA. On Windows, import it (see Prerequisites). |
| "Please accept the PairingDialog on the device" | Tap Trust on the device. DarkRide's pairing waits up to 60 s for it. |
| Screenshots, launch or process list fail on iOS 17.x | The userspace tunnel needs iOS 17.4 or later. |
| "Could not start WebDriverAgent" | It is not installed, its signature expired (free accounts: 7 days), the developer is not trusted, or the bundle id setting is wrong. |
| "Trust the app's developer on the device" | WebDriverAgent was signed with an account the phone does not trust yet: Settings → General → VPN & Device Management. |
| "service 'com.apple.coredevice.hid.indigo' is not available in RSD" | The mounted developer image is too old for touch over HID. DarkRide replaces it once on its own. If go-ios keeps the old one, restart the phone so nothing is mounted, then try again. |
| "No darkride-ios-hid release for …" | The host's platform has no release build, or the download failed. Run `npm run ios:hid:build`, or set `IOS_HID_HELPER_PATH`. |
| Taps over HID do nothing, with no error | The display is asleep. Press `lock` to wake it. |
| Device has a passcode and UI automation stops after a day | Apple re-prompts for the passcode to keep "Enable UI Automation" on; there is no supported way to automate it. |

## Limits

There is no shell and no root on iOS. App Store apps cannot be pulled off the device (they are encrypted) or
installed unless they were signed for the device. The first screen read after backgrounding an app can take
tens of seconds while XCTest waits for it to go quiescent. Frida for iOS is not implemented.
