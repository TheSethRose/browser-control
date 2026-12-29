# Sessions, Tabs, Backends, and Raw Operations

Set up and pick a backend, manage browsers and tabs, call raw CDP operations, and set up MCP.

## 1. Backends

A backend is the path a command takes to the browser. There are two:

- `extension` is the sole default backend once paired (when `~/.config/browser-control/extension-relay.json` exists and is valid). The Browser Control extension in the user's own Chrome talks to the daemon over a local relay (a WebSocket on `127.0.0.1`, ports `49222`-`49229`). It needs no remote-debugging setting and no "Allow" click. When the extension can't do the work, the command refuses with `EXTENSION_ONLY` instead of triggering Chrome's remote-debugging prompt. Opt into CDP fallback (`extension,cdp`) when you want it; every fallback prints one `# used remote debugging: <cause> (Chrome may ask you to Allow)` line and is never silent.
- `cdp` is direct DevTools, the v1 way. It is the default when the extension is not paired, and it always runs when asked for by name (`start <browser>`, a 32-hex DevTools targetId). It reaches pages the extension can't run on, such as `chrome://` tabs, the Chrome Web Store, other extensions' pages, and the built-in PDF viewer.

The daemon reads the backend order from `<daemon dir>/backends` first (default `$TMPDIR/browser-control-daemon/backends`), then `BROWSER_CONTROL_BACKENDS` (forwarded per request from the caller's shell via `x-bc-backends`, else the daemon's own environment), then `~/.config/browser-control/backends`. When none is set, a paired extension defaults strictly to `extension`; without pairing, the default is `cdp`. `extension disable` writes `cdp` to `<daemon dir>/backends`; `extension enable` clears that file, and `extension setup` clears it too and backs up then rewrites a `~/.config/browser-control/backends` that leaves the extension out to `extension` — so the default, `BROWSER_CONTROL_BACKENDS`, or the global file applies again. `status` and `extension status` report the effective order, its source, and a label such as `extension (default)` (`orderLabel`). The daemon reads the order on every call, so a change needs no restart.

Routing rules:

- A target id with a backend prefix always goes to that backend: `extension:<tabId>` (or `extension:<slug>:<tabId>` when more than one browser is connected). An unknown prefix or a non-DevTools unprefixed string in `targetId` (such as a swapped ref `e14`, a bare tab number, or a browser slug) fails fast with `INPUT_INVALID` and never triggers `cdp`.
- Explicit CDP requests (`start <browser>`, a 32-hex/UUID DevTools targetId, or `select_target` of a DevTools target) always run on `cdp`, even when the order is `extension`. After an explicit `start` or `select_target`, untargeted calls stay on that CDP tab and `tabs` includes CDP targets; `clear_target` or `nav --browser <slug>` returns to the extension.
- Otherwise backends are tried in order. Under the paired `extension` default (or any order without `cdp`), nothing reaches `cdp` implicitly: a disconnected extension, a restricted page (`chrome://`, Chrome Web Store, PDF viewer), an unhandled op, or a browser-level CDP method refuses with `EXTENSION_ONLY` naming the cause and how to opt into `cdp`.
- Fallback to `cdp` happens only when the effective order explicitly lists `cdp` (for example `BROWSER_CONTROL_BACKENDS=extension,cdp` or `~/.config/browser-control/backends`). Each command that fell back prints one `# used remote debugging: <cause> (Chrome may ask you to Allow)` line, even if several of its operations fell back. An old order that still names `browse` drops that entry quietly.
- While a backend's tab is selected, a tab operation that backend lacks fails with a clear message. It never runs on a different tab instead.

## 2. One-time extension setup

The user does this once per browser profile. It takes three clicks and no typing.

1. Run `$BCD extension setup` (optionally `$BCD extension setup <extensionDir>`). It creates the shared secret in `~/.config/browser-control/extension-relay.json` (mode `0600`, which makes the default backend order `extension`), writes `extension/pairing.json` beside the extension, and prints the exact path of the `extension/` folder. If `~/.config/browser-control/backends` exists and leaves the extension out, it is saved as `backends.bak-<date>` and rewritten to `extension`; if `BROWSER_CONTROL_BACKENDS` overrides it, the JSON reports `overriddenBy` and nothing is changed for the env.
2. Tell the user the three clicks: open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the printed folder.
3. `extension setup` returns right away. After the user loads the extension, run `$BCD extension browsers` (or `tabs`) to confirm it connected.

Pairing is automatic. The extension reads `pairing.json` and proves it holds the same secret. The secret never crosses the wire in plain text. Never print, copy, or commit `pairing.json` or `extension-relay.json`.

Other `extension` subcommands:

| Command | What it does |
| --- | --- |
| `extension status` | Relay port, connected browsers, protocol and helper versions, pairing state, and any pending/rejected handshakes with a fix line. |
| `extension browsers` | Connected browsers: slug (for `--browser`), brand, version, and the profile name in quotes if one is set. |
| `extension diagnostics` | The extension's recent log plus the daemon's relay state (including pending/rejected handshakes and fix line). Use it for bug reports. |
| `extension enable` | Clear `<daemon dir>/backends` (including any older `extension,cdp` or `cdp` override) so the default (`extension` when paired), `BROWSER_CONTROL_BACKENDS`, or `~/.config/browser-control/backends` applies. |
| `extension disable` | Write `cdp` to `<daemon dir>/backends` (DevTools only). |
| `extension pair`, `extension revoke` | Not built yet. They wait for a later Web Store build and return an error saying so. |

If the extension doesn't connect:

- The first call after a fresh daemon start can wait up to 35 s while Chrome wakes the extension. The daemon prints why it is waiting. Later calls are instant.
- Run `extension status`. If no browser is connected, check its `fix` line (for example a helper version mismatch from your paired extension, or a rejected handshake from another client); otherwise ask the user to check that the extension is loaded and turned on in `chrome://extensions`.
- In Claude Code's sandbox, the relay needs `allowLocalBinding: true`. The daemon socket folder needs `allowUnixSockets`. Without them the relay can't open its port.

## 3. Browsers and profiles

- Each connected browser profile has a stable slug, such as `chrome-3a00d5` or `brave-91c2e4`. `extension browsers` lists them.
- To tell two profiles of one browser apart, the user types a **Profile name** in the extension's Settings. `extension browsers` then ends that line with it, such as `"Work"`. `--browser` still takes the slug, not the name.
- `nav <url> --browser <slug>` opens the new tab in that browser. Tab ids are bound to the browser that issued them. If that browser disconnects, its ids fail with `NO_ACTIVE_TARGET` instead of reaching another browser.
- On `cdp`, `$BCD start beta`, `$BCD start chrome`, or `$BCD start brave` switches browsers and opens one if it is closed. The old connection stays parked, so switching back needs no new Allow click. Set a lasting default with `$BCD default <name>`.

## 4. Extension tabs

- **Background tabs.** Agent tabs open in the background, in the user's last focused window that is not minimized. They don't steal focus. Popups from `target="_blank"` or `window.open` are adopted the same way, and adoption never switches the user back to a tab they have since left. When the probe finds unsaved work in a tab, `nav`, `close`, and reload refuse with `UNSAVED_WORK` before anything unloads, so detected work never reaches Chrome's "Leave site?" prompt. `--leave` discards it on agent-opened tabs only, accepting any beforeunload dialog through the debugger instead of showing it. Residual: dirty state kept only in page JavaScript (no dirty fields or editor content for the probe to see) under an `addEventListener` beforeunload handler can still prompt in headed Chrome when `--leave` is not armed.
- **Tab group.** Agent tabs can sit in one collapsed tab group named `<name> · N` after the pinned tabs. The name defaults to `Agents` and the colour to blue; the user sets both in the extension popup's Settings or by editing the group in Chrome, and the extension keeps that choice. It collapses when the user switches away and expands during a `handoff`. Dragging a tab out of the group, or pinning it, gives it back to the user.
- **`nav --new-window`** opens the tab in a new window. **`nav --keep-open`** keeps the tab past idle cleanup. Both work on extension tabs only.
- **Session tab reuse.** A `nav` with no targetId reuses this agent session's last agent tab while it is still open, unclaimed, unpinned, not in a handoff and not busy; otherwise it opens a new tab. The session comes from `BROWSER_CONTROL_SESSION`, else `CLAUDE_CODE_SESSION_ID`, `T3CODE_THREAD_ID`, `CODEX_THREAD_ID` or `CODEX_SESSION_ID`, sent only as a short hash. Sessions never share a tab. `nav --new-tab` forces a new tab; an explicit targetId always wins and becomes the session's tab. With no session id, every tab-less nav behaves as before.
- **Tab sharing.** The extension popup's "Agent access" has `All tabs` and `Shared tabs only` modes. In `Shared tabs only`, the extension refuses any tab you haven't shared (`REFUSED: tab <id> isn't shared with Browser Control. Click the Browser Control icon on that tab and choose "Share this tab".`). Ask the user to open that tab, click the Browser Control toolbar icon, and choose **Share this tab**; a shared tab shows an `ON` badge. Don't switch to `cdp` to get around it.
- **Extension UI.** Clicking the toolbar icon opens a popup with three views. Main: status, a "Your turn" card during a handoff, agent access, the agent tab group (**View tabs**, **Close agent tabs**). Settings (gear): tab group and idle/mute options. Connection: manual pairing, **Reconnect**, **Detach debugger**. Faults show on the status card: `Not paired` (run `$BCD extension setup`), `Pairing rejected` (run setup again), or `Reload needed` (the extension is older or newer than the daemon; the user clicks **Reload extension**). With no daemon running the status is a grey `Ready`, which is not an error.
- **Two tiers.** Reads (`tabs`, `nav`, `snap`, `text`, `form`, `query`, `read-urls`, `value`, `verdict`, `health`, `wait`, native `select`, typed inputs, a plain `shot` of the active tab) run without the debugger, so Chrome shows no yellow banner. Commands that need trusted input or DevTools (`click`, `hover`, `type`, `key`, `drag`, `upload`, `dialog`, `emulate`, `styles`, `issues`, `perf`, `capture_pdf`, `snap --ax`, `eval`, `call`, `flow record`, `ocr`, `shot --full|--ref|--marks`) attach the debugger. Chrome then shows a yellow "started debugging" banner.
- **Auto-detach.** The debugger detaches after 30 s idle and the banner goes away. Long work such as `perf`, `flow record`, or a long `wait_for_event` holds it up to 10 minutes.
- **Raw `call`.** On extension tabs, `execute_cdp` covers the CDP domains Chrome allows extensions. `Browser.*` is not one of them. Under the paired `extension` default, browser-level calls refuse with `EXTENSION_ONLY`; opt into CDP fallback explicitly with `BROWSER_CONTROL_BACKENDS=extension,cdp` (prints `# used remote debugging:`) or `start <browser>`.

## 5. Sessions on `cdp`

- The user turns on remote debugging once: open `chrome://inspect/#remote-debugging` and check **Allow remote debugging for this browser instance**. It lasts across restarts. Only the port changes.
- `$BCD tabs` starts the daemon if needed and connects to the default browser. The first line names the browser. It waits up to 60 s for the user's **Allow** click.
- **Never** pass a port, stop, disconnect, or restart the daemon to fix an error. If the browser restarts, the daemon reconnects on the next call, but the old selected tab is gone. Run `tabs` again.
- Check with `$BCD status` (`connected: true`, the expected `browser`, `version`, `build`, `activeTargetId`).

## 6. Tabs

- **List:** `$BCD tabs` (or `call list_targets '{"types":["page"]}'` for full detail). CDP target order is **not** the order of the tab strip. Always match by URL or title.
- **Route calls:** pass `targetId` or `--match <text>` on each command. Use `call select_target '{"targetId":"<id>"}'` only when routing must persist. `select_target` changes shared state, so run dependent steps one after another.
- **Create:** on the extension, `nav <url>` with no tab opens a background tab. On `cdp`, run `call execute_cdp '{"method":"Target.createTarget","params":{"url":"about:blank","background":true}}'`, then `nav <url> <targetId>` (a real URL in `createTarget` can return before navigation starts). A tab created that way counts as Browser Control's own for the unsaved-work guard, so `--leave` works on it.
- **Foreground:** `select_target` does not switch the visible tab. On `cdp`, call `execute_cdp { "method": "Target.activateTarget", "params": { "targetId": "<id>" } }` only when the user asked to be taken to that tab in that moment. On the extension, `handoff` brings the tab forward. During background or scheduled work, foreground neither way: stop and tell the user in chat which tab needs them.
- **Close:** on the extension, run `$BCD close [targetId] [--leave]` (closes only tabs Browser Control opened, refuses tabs with unsaved work unless `--leave`, and never closes the last tab of the last window — it opens a blank tab first). On `cdp`, the ordinary path is the guarded one too: `call close_target '{"targetId":"<id>"}'` (add `"leave":true` only to discard unsaved work on a tab created through `Target.createTarget` above; it refuses otherwise), then `call clear_target` if it was selected. Raw `execute_cdp` `Target.closeTarget` and `Page.navigate` are escape hatches only, never the ordinary way to leave a page: they bypass the unsaved-work stop entirely (no probe, no ownership check), so use them only on pages you have just probed clean yourself.

## 7. Raw CDP operations and MCP / CLI delivery

All 15 capability operations. Call them with `$BCD call <op> '<json>'`. Check exact schemas with `$BCD ops` or `runtime/capability.json`.

- **Connection and routing:** `list_browsers`, `connect_browser`, `get_browser_status`, `list_targets`, `select_target`, `clear_target`, `close_target`, `disconnect_browser` (the daemon refuses it).
- **Page and events:** `evaluate`, `navigate`, `capture_screenshot`, `capture_pdf` (both take an optional `path`), `execute_cdp` (any `Domain.command`), `read_events`, `wait_for_event`.
- **MCP server** (the 15 raw operations only, not the `/page/*` helpers):
  `claude mcp add browser-control -- <skill-dir>/scripts/browser-control-mcp`
- **Plain CLI wrapper:** `<skill-dir>/scripts/browser-control <op> '<json>'` sends operation calls through the same daemon.

## 8. Where the time went (`timing`)

The daemon logs one JSON line per command to `~/.cache/browser-control/timing.jsonl` (honours `XDG_CACHE_HOME`, mode 0600): `{t, cmd, site, ok, totalMs, pauseMs, typeMs, waitMs, natural}`. `site` is the tab's host only. Typed text, URLs with paths, selectors, labels and argument values are never logged. Past 2 MB the file rolls to `timing.1.jsonl`, so both stay near 4 MB. A logging failure never fails or slows a command. `BROWSER_CONTROL_TIMING=off` turns it off.

- `$BCD timing` summarizes the last 200 commands: count, total, and the split between pause (think pauses, nav dwell, pagination gap, pointer dwell/hold), typing, page wait (waits, settles, navigation load), and other, plus the 5 slowest commands.
- `--last <n>` changes the window, `--site <host>` keeps one host, and `--json` prints the raw rows.
- Status probes and `timing` itself are not logged.
