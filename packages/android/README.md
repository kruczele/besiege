# Besiege for Android

Every session in the fleet, the ones waiting for you first, and one terminal at
a time with a prompt box and the keys a phone keyboard lacks. "New" starts a
session on any machine; it gets a tab of its own in its campaign. Long-press a
session to terminate it; its record stays on the computer. Works while
Tailscale is connected on the phone. It talks straight to the control plane's
TCP listener, so nothing else has to be running.

## Pair a phone

1. The control plane needs `BESIEGE_TCP_HOST` (its Tailscale IP) and
   `BESIEGE_TCP_PORT` set, as for any [fleet](../daemon/README.md#setup).
2. In Besiege on a computer: Fleet, then "Pair a phone".
3. In the app: "Scan the code".

A code works once and for five minutes. The phone gets a token of its own,
stored encrypted with a key held in the phone's keystore; the fleet's shared
token never reaches it. "Revoke" in the Fleet tab disconnects the phone at once.

Someone holding an unlocked, paired phone can type into your terminals, and so
run anything on those machines. Revoking stops the phone, not whatever was
already started from it.

## Build and install

Needs JDK 21 and the Android SDK (`ANDROID_HOME`), with platform 37.2.

```bash
pnpm install                      # xterm.js and the font are bundled from node_modules
pnpm --filter android apk         # app/build/outputs/apk/release/app-release.apk
pnpm --filter android test:android
```

Copy the APK to the phone (`tailscale file cp <apk> <phone>:` does it over the
tailnet) and open it. It is signed with the debug key of the machine that built
it, and Android refuses an update signed with a different one: build updates on
the same machine, or uninstall first.

## How it's put together

- `DaemonClient.kt`: HTTP and WebSocket calls. A paired phone can only call the
  routes listed in `packages/daemon/src/devices.ts`; add new ones there.
- `TerminalStream.kt`: one session's connection, reconnecting until it ends.
- `TerminalWebView.kt` and `assets/terminal`: xterm.js, for drawing only. It has
  no network access and never sees the token.
- `Pairing.kt`: the traffic is plain HTTP inside WireGuard, so only tailnet
  addresses are accepted.
