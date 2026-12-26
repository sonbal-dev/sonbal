# Connecting an Android phone

This lets the AI read the screen of your Android phone, open its apps, press and type. The phone runs a free app by
another developer, [Android Remote Control MCP](https://github.com/danielealbano/android-remote-control-mcp) (ARC MCP). It needs Android 13 or later; no root and no USB cable.

## 1. On the phone

1. Open the app's [releases page](https://github.com/danielealbano/android-remote-control-mcp/releases) on the phone and install the file whose name ends in `gms-release.apk`.
2. Follow the app and turn it on under Accessibility in Android's settings. If the switch is greyed out, press it once, open Settings > Apps > Android Remote Control MCP, choose **Allow restricted settings** in the menu at the top right, and turn it on again.
3. In the app, Settings > Tunnel: turn on Remote Access. It makes a free encrypted tunnel, so the phone can be reached from outside.
4. In the Server tab press **Start**. It shows an address (`https://....d.arc-tunnel.io/mcp`) and a bearer token.

Allow SMS, calls, contacts, the camera and the like only as you need them, under Settings > Permissions in the app. The AI does not see what you do not allow.

## 2. In Sonbal

Tell the AI "open the key page for my Android phone" and type the address and the token there, never into the chat.

### Faster: straight over a VPN such as Tailscale

The free tunnel goes through a relay that may be far away. If Sonbal runs on a computer that is always on, putting that computer and the
phone on one Tailscale network is much faster: about 20 ms there and back and about 0.1 s for a command that reads the screen and presses, on a phone on 5G in Korea (one phone, 2026-12-24).

1. Install Tailscale on the computer Sonbal runs on and on the phone, and sign in to the same account. With **Always-on VPN** set for Tailscale in the phone's VPN settings you need not turn it on each time.
2. Stop the app's server, and under Settings > General set the binding address to **Specific IP** with the phone's Tailscale address (it starts with `100.`). Turn Remote Access off if you use only the VPN.
3. Start the server again and enter `http://<the phone's Tailscale address>:8080/mcp` in Sonbal. The address says `http`, but Tailscale encrypts the traffic.

### Both: the tunnel when the VPN is off

On the key page put the VPN's address first and the tunnel's into **Second address**, and leave Remote Access on. Sonbal uses the VPN, changes to
the tunnel within a few seconds when the VPN is off, and goes back about a minute after it returns. The token is the same.

With the binding address set to one IP, the app's server cannot be started while the VPN is off. This way is for a server that is already running.

## 3. Using it

- "What is on my phone's screen?"
- "Open the weather app on my phone and tell me about tomorrow"
- "Is there a parcel among my phone's notifications?"

For a way through several menus the AI sends the names to press all at once, and Sonbal finds them on the screen and presses them in
turn. When a name is not there, or is there more than once, it stops without pressing and shows the AI that screen.

Sending an SMS, placing a call and replying to a notification wait for your approval. Sonbal cannot tell a press on a Send button inside an
app from any other press, though. Turn off what you want to rule out under Settings > MCP Tools in the app: the AI cannot use it then.

### The filter works on the phone too

The rules on the Filter page hold for the phone as well. Text that matches is left out of the screen, notifications, SMS, contacts and the
clipboard, and its place is greyed out in pictures of the screen. Rules about buttons not to press hold for the buttons of the phone's apps.

- With rules set, the phone's text goes to OpenRouter and the model's provider to be judged, banking apps included. To leave an app out, write its package name with a `!` into the rule's site field: `!com.example.app`.
- To turn the filter off for the phone alone, turn off **Use it on the phone too** on the Filter page.
- Letters inside photos, games and maps cannot be judged, and a button without a name cannot be ruled out.
- A screen seen for the first time takes as long as judging it does. What was judged once is not asked again for 30 days.

## Good to know

- Whoever has this address and token can use your phone as you do. Press Stop in the app when you do not need it, or leave Settings > General > Auto-stop after inactivity on.
- A locked phone shows only its lock screen. The AI does not unlock it.
- Banking and other strict apps may refuse to run or hide their screen while an accessibility app is on.
- After it opens an app, presses or types, the AI gets the screen as it is then in the same answer. A press takes about a second longer for it, a whole task less.
- When several AI apps use the phone at once, the presses and typing of the others wait until the first is done; the turn passes on as soon as that conversation's connection ends, or 20 seconds after its last action (claude.ai does not say when a conversation ends). Files, contacts, calendar and SMS can be read at the same time. Conversations of claude.ai cannot be told apart, so give phone work to one of them.
- For more than one phone, give each its own Device Slug in the app and tell the AI "connect another phone".

| What you see | What to do |
|---|---|
| The phone does not answer | Press Start in the app's Server tab and ask again |
| The key was refused (401) | Enter the token of the Server tab again |
| The address has changed | Enter the new address of the Server tab |
| `cloudflared process exited unexpectedly`, with a Cloudflare token as the tunnel | A fault of app version 1.14.0. Use the free E2E tunnel or a VPN, or wait for the next release |
| The connection drops often | Take the app out of battery optimisation, as its Server screen advises |
