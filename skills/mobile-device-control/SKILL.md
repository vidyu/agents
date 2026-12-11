---
name: mobile-device-control
description: Drives iOS simulators, Android emulators and physical devices from the CLI — deeplinks, taps, native gestures, app-state resets and WebView DOM introspection — to verify behaviour a desktop browser cannot reproduce. Use when a change must be checked on a device or simulator: hardware back button, swipe-back gestures, deeplink intents, permissions, or native plugins.
---

# Mobile Device Control

Three capability tiers, in descending order of evidential strength. Pick the
highest tier the target supports — screenshots alone invite misdiagnosis.

| Target | Interaction | State readout |
|---|---|---|
| Android emulator / device | `adb shell input` (native) | **CDP** via `adb forward` — full JS eval |
| Physical iOS device | manual (no CLI input) | **CDP** via `ios_webkit_debug_proxy` (usbmuxd) |
| iOS simulator | **`axe`** (accessibility selectors, real HID) | `axe describe-ui` + **CDP** via `ios_webkit_debug_proxy` |

The decisive difference is state readout: with CDP you evaluate arbitrary
in-page expressions and get **numbers**. Without it you get pictures and have to
guess. Reach for CDP whenever the target allows it.

## Prerequisites

```bash
command -v axe cliclick ios_webkit_debug_proxy adb xcrun
```

`axe` drives the iOS simulator through Apple's HID and accessibility APIs — taps
by label, text input, swipes, hardware buttons, screenshots. `cliclick` remains
only as the synthetic-mouse fallback for things outside the simulator's
accessibility tree. `ios_webkit_debug_proxy` provides CDP for physical iOS
devices; `adb` ships with the Android SDK platform-tools. If one is genuinely
missing, ask before installing — `brew install cameroncooke/axe/axe cliclick
ios-webkit-debug-proxy`.

**Supervised background processes may not inherit the interactive `PATH`.** A
process launcher can fail with `exec: <tool>: not found` for a binary the shell
resolves fine. Launch such helpers with an absolute path, or through the
project's environment loader (e.g. `direnv exec . <cmd>`), rather than assuming
the tool is absent.

## Android

Native input exists here, so `cliclick` is never needed.

| Goal | Command |
|---|---|
| List targets | `adb devices -l` |
| Find package | `adb shell pm list packages \| grep <fragment>` |
| Open deeplink | `adb shell am start -a android.intent.action.VIEW -d "<url>" <package>` |
| Reset all app data | `adb shell pm clear <package>` |
| Tap / swipe | `adb shell input tap <x> <y>` · `adb shell input swipe <x1> <y1> <x2> <y2> <ms>` |
| Hardware back | `adb shell input keyevent KEYCODE_BACK` |
| Foreground app | `adb shell dumpsys activity activities \| grep topResumedActivity` |
| Screenshot | `adb exec-out screencap -p > shot.png` |

Coordinates are device pixels — read them off a screenshot directly, no mapping.

### WebView introspection (hybrid apps)

```bash
adb shell cat /proc/net/unix | grep -o "webview_devtools_remote.*" | sort -u
adb forward tcp:9333 localabstract:webview_devtools_remote_<pid>
curl -s http://localhost:9333/json/list | jq -r '.[] | "\(.title) | \(.url)"'
```

The socket name embeds the app PID, so it **changes on every app restart** —
re-read it and re-forward. Clean up with `adb forward --remove tcp:9333`.

Attach a CDP client to `http://localhost:9333` and evaluate in-page expressions
to read real application state instead of inferring it from pixels.

To tap a DOM element natively, read its centre with `getBoundingClientRect()` and
multiply by `devicePixelRatio` — `adb shell input tap` takes device pixels.

**Mock API responses** without touching the app: `Fetch.enable` with a
`urlPattern`, then answer each `Fetch.requestPaused` with `Fetch.fulfillRequest`
(base64 `body`). Cross-origin calls also send an `OPTIONS` preflight — fulfil it
too (204) and add `access-control-allow-origin: <app origin>`,
`-credentials: true`, `-headers: *`, `-methods` to both responses, or the WebView
drops the mocked reply as a CORS failure. Lets e2e fixtures drive the device.

## iOS simulator

**Reuse existing simulators.** Pick from `xcrun simctl list devices available`.
Default iPhone: the **Pro Max** model (currently `iPhone 17 Pro Max`) — it is
also the screenshot device, so using it avoids booting a second simulator. Use a
different device only when the project documents one. Before booting, check
`xcrun simctl list devices booted` and reuse what is running. Never run
`xcrun simctl create` (or `delete`/`erase`) without asking: if a required device
type (e.g. an iPad) is missing, say so and ask before creating one.

| Goal | Command |
|---|---|
| List booted | `xcrun simctl list devices booted` |
| Bundle ids | `xcrun simctl listapps booted \| grep CFBundleIdentifier` |
| Open deeplink | `xcrun simctl openurl booted "<url>"` |
| Screenshot | `xcrun simctl io booted screenshot <path>` |
| Restart app | `xcrun simctl terminate booted <id>` then `xcrun simctl launch booted <id>` |
| Set GPS | `xcrun simctl location booted set <lat>,<lon>` |
| Grant permission | `xcrun simctl privacy booted grant <service> <id>` |
| App data dir | `xcrun simctl get_app_container booted <id> data` |

`simctl` has **no input subcommand**. Taps, typing and gestures go through `axe`
— see below. Reach for `cliclick` only when `axe` cannot address the target.

### Input and inspection with `axe`

Read `skill://axe` for the full command surface. The essentials:

| Goal | Command |
|---|---|
| Target UDID | `axe list-simulators` |
| Inspect screen | `axe describe-ui --udid <UDID>` |
| Tap by label / id | `axe tap --label 'Continue' --udid <UDID>` · `axe tap --id <identifier> --udid <UDID>` |
| Type text | `axe type 'Hello' --udid <UDID>` |
| Swipe | `axe swipe --udid <UDID>` (see `axe swipe --help`) |
| Hardware button | `axe button <name> --udid <UDID>` |
| Screenshot | `axe screenshot --output shot.png --udid <UDID>` |

`describe-ui` is the state readout that makes the simulator a top-tier target:
labels, identifiers and frames as structured data instead of pixels. Prefer
selectors over coordinates — they survive layout changes and device sizes.

Poor accessibility metadata degrades `axe` exactly where it degrades VoiceOver.
If a control has no label, fix the label rather than falling back to coordinates.

**Xcode 27: export `AXE_HID_STABILIZATION_MS=1000` before any `axe` input.**
AXe 1.8.0 on Xcode 27.0 (`27A266a`, Device Hub) reports `✓ … completed
successfully` for taps and buttons that never reach the guest: `dtuhidd`
activates its touch services only once a peer is connected and drops events sent
before that ([AXe#71](https://github.com/cameroncooke/AXe/issues/71), fix pending
in [AXe#73](https://github.com/cameroncooke/AXe/issues/73)). Keeping the HID
connection alive past the activation gap makes input land:

```bash
export AXE_HID_STABILIZATION_MS=1000         # applies to every axe call
```

200 ms, `--tap-style physical` and `--post-delay 0.5` were not enough on Xcode
27.0 (`27B52`): taps still reported success and never arrived.

A success message is therefore no proof: verify every input with `describe-ui`
or a screenshot. Missing `Simulator.app` is normal on Xcode 27 and not the cause.

**Xcode 27: the simulator window lives in Device Hub, not `Simulator.app`.** The
app is `Xcode.app/Contents/Applications/DeviceHub.app` (bundle id
`com.apple.dt.Devices`, process name `DeviceHub`). `open -a Simulator` fails with
"Unable to find application"; open the window with `open -a DeviceHub` (or
`open -b com.apple.dt.Devices`). Booted simulators run headless otherwise —
`simctl`/`axe` work, but the user sees nothing.

**WebView content is not in the accessibility tree.** In hybrid (Capacitor)
apps `describe-ui` shows only the native shell, so label taps work for native
UI (system dialogs, home screen) but not inside the app. Tap by coordinates —
`describe-ui` points, i.e. screenshot pixels divided by the device scale — or
drive the page via CDP (below).

`getBoundingClientRect()` of a DOM element (via CDP) is already in iOS points,
so its centre goes to `axe tap -x -y` unscaled.

### Capacitor console output

Capacitor prints the WebView's `console.*` (debug builds) to the app's **stdout**
as `⚡️  [log] - …` — not to the unified log, so `log stream`/`log show` finds
nothing. Launch the app attached to its stdout to read it without CDP:

```bash
xcrun simctl launch --console-pty --terminate-running-process <UDID> <bundle-id>
```

Run it as a supervised background process and grep its output. Temporary
`console.log` markers plus this stream are a workable state readout when CDP is
unavailable; remove the markers afterwards.

**Reading native plugin calls (payloads) on iOS.** Native SDKs often log only
an event name (e.g. Tealium on iOS), so the payload a JS call sends is invisible.
Wrap the Capacitor bridge in the **installed** bundle — not the repo — and read
the console stream above:

```bash
APP=$(xcrun simctl get_app_container <UDID> <bundle-id> app)
cp "$APP/public/index.html" /tmp/index.backup.html
# insert right after <head>: wraps Capacitor.nativePromise / toNative and logs one plugin
# <script>(function(){var t=setInterval(function(){var C=window.Capacitor;if(!C||C.__probe)return;C.__probe=1;
#  ['nativePromise','toNative'].forEach(function(k){var o=C[k];if(typeof o!=='function')return;
#  C[k]=function(p,m,a){if(p==='<PluginName>')console.log('PROBE '+k+' '+JSON.stringify(a));return o.apply(this,arguments)}});
#  clearInterval(t)},1)})()</script>
xcrun simctl launch --console-pty --terminate-running-process <UDID> <bundle-id>   # then grep 'PROBE'
cp /tmp/index.backup.html "$APP/public/index.html"                                # restore afterwards
```

Only covers launches you start yourself: a cold start triggered by
`simctl openurl` is not attached to your stdout. Test link handling by sending
the app to the background (`axe button home`) and then opening the link. On
Android no probe is needed — `adb logcat` shows `Capacitor: … pluginId: <Plugin>,
methodName: …, methodData: {…}` for debug builds.

### Resetting hybrid app state

There is no per-key `pm clear` equivalent. Capacitor stores Preferences in
`UserDefaults`, i.e. the container's `Library/Preferences/<bundle-id>.plist`.
Terminate the app first, or it overwrites your edit on exit. Back up, then:

```bash
/usr/libexec/PlistBuddy -c 'Delete :CapacitorStorage.<key>' "$PLIST"
```

Use `PlistBuddy`, not `plutil`: `plutil` treats the `.` inside
`CapacitorStorage.<key>` as a key-path separator and reports "No value to
remove". `PlistBuddy` separates with `:` and handles the dot fine.

### Text input

`axe type 'text' --udid <UDID>` delivers real keystrokes and is reliable; tap the
field first (`axe tap --label …`) so it has focus.

`cliclick` keystrokes do **not** reach the simulator's app reliably — that was
the old constraint and it still holds for `cliclick`. Never build a typing flow
on `cliclick`.

### Coordinate mapping (cliclick fallback only)

Needed only when `axe` cannot address the element. Screenshots are device pixels;
`cliclick` needs global screen points.

```bash
osascript -e 'tell application "System Events" to tell process "DeviceHub" \
  to get {position, size} of window 1'      # e.g. 221, 51, 434, 931
```

Derive the insets once: window size minus the device's logical size splits into
a symmetric horizontal inset and a title-bar inset on top. With a `434x931`
window around a `420x912` logical screen that is 7 left/right and 19 top:

```
screen_x = window_x + inset_x + screenshot_px_x / scale
screen_y = window_y + inset_y + screenshot_px_y / scale
```

`scale` is the device's pixel ratio (3 for `@3x`, 2 for `@2x`); confirm it as
`screenshot_width / logical_width`.

**Always calibrate before anything consequential.** Click one large, unmistakable
element, take a screenshot, confirm the hit. A few pixels off silently produces
no-ops that look like application bugs.

## Native gestures on the simulator

Use `axe swipe` / `axe gesture` / `axe drag` first — they inject real HID events,
need no window focus and no coordinate mapping.

The `cliclick` recipe below is the fallback for gestures `axe` cannot express.
Focus the window first — `cliclick` clicks whatever sits at those **global**
screen coordinates:

```bash
osascript -e 'tell application "DeviceHub" to activate'
```

Edge swipe (left-to-right), fine steps, released well inside the window:

```bash
cliclick dd:233,520 w:25 dm:243,520 w:25 dm:258,520 w:25 dm:278,520 w:25 \
         dm:303,520 w:25 dm:333,520 w:25 dm:368,520 w:25 dm:408,520 w:25 \
         dm:450,520 w:25 dm:490,520 w:25 du:528,520
```

Hard-won rules:

- **One attempt per state.** A failed gesture can wedge the recognizer; the next
  attempt then hangs mid-transition and looks exactly like an application bug.
  Restart the app between attempts.
- **Never drag to the window edge.** Release around 70 % of the width. At the
  edge the mouse-up is not delivered and the transition freezes half-way.
- **Fine steps, ~25 ms apart.** Coarse jumps with long waits are not recognised
  as a continuous drag at all.
- **A frozen half-transition is almost always a synthetic-input artifact.**
  Compare timestamps across two screenshots to tell "mid-animation" from "stuck".

## Universal links and App links

Open https links as the OS would: `xcrun simctl openurl <UDID> "<https-url>"`,
`adb shell am start -W -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d "<https-url>"`.
A browser opening instead of the app is usually the **local build**, not the app:

| Platform | Why a local build fails | Fix |
|---|---|---|
| iOS simulator | Built without signing (`CODE_SIGNING_ALLOWED=NO` or no identity), so the associated domains are not applied | Rebuild with ad-hoc signing: `xcodebuild … CODE_SIGN_IDENTITY=-`; check with `codesign -d --entitlements - <app>` |
| Android emulator | Debug signature ≠ SHA-256 fingerprint in `assetlinks.json` → `pm get-app-links <pkg>` shows `1024` (failure) | `adb shell pm set-app-links --package <pkg> 2 all` (approve); reset with `… 0 all` |

- Control case: open a link the app is known to handle (e.g. its Adjust/branded
  domain). If that also lands in the browser, the harness is at fault.
- Real domain verification (Apple CDN, Google Digital Asset Links) is **not**
  covered by these workarounds — it needs a properly signed build.
- `curl` against production hosts behind a CDN/WAF (Akamai) may return 403 for
  non-browser clients; that says nothing about whether the files are live.

## Confirm with a control case

Before reporting device behaviour as an application defect, reproduce the same
interaction on a path already known to work. If the control also fails, the
harness is at fault, not the code. State explicitly which parts were observed
and which were inferred.

A screenshot is a single instant and output may lag behind it: an input reported
as "not landed" can turn out to have landed once later log lines arrive. Judge
sequences by timestamped events or logs, not by one screenshot.

## Physical devices

**Android** — identical to the emulator over USB.

**iOS** — no CLI path for opening a URL. `devicectl` offers only `copy`, `info`,
`notification`, `orientation`, `process`, `reboot`, `sysdiagnose`, `install` and
`uninstall`; `simctl openurl` is simulator-only. The link must be tapped:

- **Notes** — type the URL, then a space or return to linkify it, then tap. Most reliable.
- **Safari** address bar — paste and go; iOS offers to open the app.
- **Universal Clipboard** — `pbcopy` on the Mac, paste on the phone.
- **QR code** — the Camera app opens it directly.

Resetting state means **deleting and reinstalling** the app; there is no data
clear, and the simulator plist trick does not apply.

For DOM/state access, `ios_webkit_debug_proxy` works over usbmuxd — the standard
route, and the only way to get numbers instead of screenshots off real hardware.

### CDP against an iOS simulator

Verified on iOS 26.5 / Xcode 26. This upgrades the simulator from the bottom
tier to the top one, so prefer it over screenshot-only verification.

**1. Start the daemon.** `webinspectord_sim` launches on demand only once Safari
attaches: *Safari → Develop → Simulator → \<the app's WebView\>*. With
Accessibility permission for the terminal this is scriptable through
`System Events`. Menu titles follow the system language (`Develop` /
`Entwickler`) and the device entry contains a newline, so list them first:

```bash
osascript -e 'tell application "System Events" to tell process "Safari" to get name of every menu item of menu 1 of menu bar item "Develop" of menu bar 1'
osascript -e 'tell application "System Events" to tell process "Safari" to get name of every menu item of menu 1 of menu item "<device entry>" of menu 1 of menu bar item "Develop" of menu bar 1'
osascript -e 'tell application "System Events" to tell process "Safari"
  set frontmost to true
  click menu item "<page>" of menu 1 of menu item "<device entry>" of menu 1 of menu bar item "Develop" of menu bar 1
end tell'
```

Without that permission, ask the user to click it. Confirm with
`pgrep -fl webinspectord`.

**2. Close the Web Inspector window** (Safari itself stays open) — by hand or
`osascript -e 'tell application "System Events" to tell process "Safari" to click button 1 of window 1'`
once `get name of every window` shows the inspector as window 1.
WebKit allows a single inspector frontend per target. While Safari holds it the
WebSocket still opens and then goes **completely silent** — no error, no close.
That silence is the signature of a taken target, not of a broken proxy.

**3. Find the socket.** It sits under `/private/var/tmp/com.apple.launchd.*/`,
not in `$DARWIN_USER_TEMP_DIR` and not in `/private/tmp`. Do not guess it:

```bash
lsof -U 2>/dev/null | grep webinspectord_sim | awk '{print $NF}' | sort -u
```

**4. Start the proxy** with `-s`. Without that flag it looks for physical devices
over usbmuxd, so an empty list proves nothing about simulator support:

```bash
ios_webkit_debug_proxy -s unix:<socket> -c null:9221,:9222-9230
curl -s http://localhost:9221/json    # expect: SIMULATOR | localhost:9222
curl -s http://localhost:9222/json    # the app's WebView + its page id
```

**5. Wrap commands in the Target domain.** Sending `Runtime.evaluate` at the top
level returns `'Runtime' domain was not found`. Connect to
`ws://localhost:9222/devtools/page/<id>`, wait for the `Target.targetCreated`
event whose `targetInfo.type` is `page`, then tunnel every command through
`Target.sendMessageToTarget` with that `targetId`. Replies arrive wrapped in
`Target.dispatchMessageFromTarget`; parse `params.message` for the inner result.

A raw WebSocket is enough and is what was verified here. The transport is
WebKit's protocol, only partially translated, so a full CDP client may need
more of the surface than the proxy exposes.

The page id changes when the app restarts — re-read `/json` after every relaunch.

**A target can stay silent even after the inspector window is closed.** Two
causes seen: the page Safari attached to keeps refusing other frontends, and an
earlier WebSocket of your own (e.g. leaked by a failed connect) still holds it.
Always close the socket in the error path. To recover, restart the proxy and
relaunch the app (`simctl terminate` + `launch`) — the fresh page id answers
immediately, Safari's inspector does not need to be reattached.

## Safety

- `cliclick` moves the user's real pointer and clicks global coordinates. Announce
  it, focus the target window, and calibrate — a stray click lands in whatever
  application happens to be there.
- `adb shell pm clear` and plist edits destroy application state. Copy the plist
  first and get explicit permission.
- Long-running helpers (the proxy) belong in a supervised background process, not
  a foreground call that blocks.

## When NOT to use

Pure web or routing logic: run the app's dev server in a desktop browser instead.
It gives full DOM access, no coordinate mapping and no gesture synthesis. Reach
for a device only for what a browser genuinely cannot do — hardware back button,
native swipe gestures, real deeplink intents, OS permission dialogs, native
plugins and platform-specific rendering.
