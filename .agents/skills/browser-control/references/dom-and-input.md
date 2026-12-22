# DOM, Input, Frames, Dialogs, and Scrolling

Interact with controls, forms, iframes, shadow DOM, native dialogs, and scroll containers.

Contents: 1. Ref and label input · 2. Fill and submit a form · 3. Advanced input (drag, date pickers) · 4. Iframes and shadow DOM · 5. Native JavaScript dialogs · 6. Scrolling and viewport emulation · 7. Recipes

## 1. Ref and label input (preferred)

```bash
$BCD snap                                   # auto-scopes to an open modal (--within body to widen)
$BCD fill '{"Email":"ada@example.com","Name":"Ada"}'
$BCD select "Country" "United States"       # native <select> or custom ARIA combobox
$BCD upload "Resume" /abs/path/resume.pdf   # never opens OS picker
$BCD key Tab                                # blur last field so validation runs
$BCD click e9                               # only after approval if e9 commits anything (safety.md)
$BCD wait --text "Saved" --timeout 10000
$BCD verdict                                # confirmed / rejected / unverified
```

- **Locators:** `e9` (page ref), `f2:e5` (ref `e5` inside iframe 2, including cross-origin iframes), `a41` (`snap --ax`, reaches closed shadow roots), or exact visible label in quotes. Multiple label matches return `AMBIGUOUS` with candidate refs.
- **Actionability:** `click` and `type` verify visible, enabled, still, and not covered before dispatching. Nothing fires when a check fails.
- **Receipts:** Every action prints DOM diffs (`+`, `-`, `~`, `# url:`) plus any passive 4xx/5xx HTTP responses or uncaught JS errors captured since the action started. Refs on `+` lines work immediately. `# no visible change yet` means nothing moved in the settle window — run `snap` or `wait` before assuming failure.
- **Natural browsing:** Pointer movement, clicks, hover, drag, key hold, pre-click wheel scroll, and typing use natural human timing by default. Pass `--fast` on any input command (`click`, `hover`, `type`, `fill`, `do`, `drag`, `key`, `nav`, `text`, `script`), set `BROWSER_CONTROL_NATURAL=off`, or run `$BCD natural off` for instant dispatch.
- **Typing:** `type` defaults to natural human typing (per-character `keyDown`/`keyUp` with realistic hold times, variable cadence, and occasional QWERTY-neighbor typos corrected with `Backspace`). Pass `--fast` for instant `Input.insertText` (+ real last key), or `--keys` for zero-delay raw key events. `fill --fast` and `do` step `{"type":[ref, text, "fast"]}` opt into fast mode in batches.
- **Long text pastes:** in natural mode, text of 200+ characters is pasted (insert all but the last character, then one real final key) and the output says `# pasted <n> chars (long text)`. Password and secure fields, fields whose type can't be read, and `--keys` never paste. `type --no-paste`, `fill --no-paste`, `do --no-paste`, or the step form `{"type":[ref, text, "no-paste"]}` type every key.
- **Batching:** `do '[…]'` runs steps in order (`click`, `type`, `select`, `upload`, `wait`, `key`) and stops on the first failure, read-back mismatch, host change, or `# WALL:`. Keep committing clicks in their own approved call.
- **Hover:** `hover <ref|label>` or `hover --xy <x,y>` moves the pointer without pressing. It reports what is under the pointer and any new tooltip text. Use it for menus that open on hover.

## 2. Fill and submit a form

1. `snap`. Leave `trap` fields empty; stop at sensitive fields, and at `payment` fields until the user approves them (`safety.md`).
2. `type` / `fill` / `select` / `upload`. On `delivered_unverified` (read-back differs), inspect before retyping.
3. `key Tab` after the last field so on-blur validation enables the submit button.
4. Get explicit approval before committing (`safety.md`, the save test).
5. Click submit. Passive receipts automatically surface same-origin 4xx/5xx HTTP errors and JS exceptions. If you also need full response bodies or cross-origin XHR status, arm `Network.enable` + `wait_for_event` before clicking (`network-and-apis.md`).
6. Judge by four signals, strongest first: HTTP status (4xx/5xx is `rejected`), URL change, `verdict` (`confirmed`/`rejected`), else `unverified`. Never re-submit to check.

## 3. Advanced input (drag and custom date pickers)

- **Pointer drag (canvas, sliders, maps):** `Input.dispatchMouseEvent` with `mousePressed`, a sequence of `mouseMoved` steps (velocity matters), then `mouseReleased`.
- **HTML5 drag-and-drop:** `Input.setInterceptDrags { "enabled": true }`, `mousePressed` on source, `wait_for_event` for `Input.dragIntercepted`, dispatch `Input.dispatchDragEvent` (`dragEnter`/`dragOver`/`drop` with intercepted data), `mouseReleased` at target, then `setInterceptDrags { "enabled": false }`.
- **Read-only / JS date picker that ignores typing:** set via the native prototype setter (plain `el.value =` is ignored by React) and dispatch events:
  ```js
  const el = document.querySelector('#start');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '2026-03-01');
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  ```
  Verify with `value`. If unchanged, click the calendar day or ask the user.
- **Traps:** Never click a native `<select>` or `<input type="file">` (both open OS surfaces CDP cannot close — use `select` and `upload`). Coordinates go stale after scrolling, resizing, or opening menus.

## 4. Iframes and shadow DOM

- `snap` traverses open shadow roots, same-origin iframes, and reachable cross-origin iframes (`[f1:e5]`). `click`, `type`, `select`, `upload`, and `value` accept `f<n>:e<m>` directly and translate coordinates.
- **Extension tabs:** the extension reaches cross-origin iframes too, so `f<n>:e<m>` refs work for label lookup, `type`, and `upload` there. Frames are numbered by URL and page order, so two iframes with the same URL get different numbers.
- **Closed shadow roots:** `snap --ax` lists controls as `[a41]` (auto-used when DOM shows no controls). Manual CDP fallback: `DOM.getDocument { "depth": -1, "pierce": true }`.
- **Unreachable OOPIF (Stripe, Salesforce):** find the `iframe` target via `call list_targets`, run `call select_target '{"targetId":"<id>"}'`, operate inside it, then **re-select the parent tab** so later navigations don't target the frame. Note: OOPIFs often lazy-mount after outer focus and their targetIds expire on navigation.
- **Coordinate fallback:** compositor-level `click --xy` pierces iframes and shadow roots transparently. Frame-local `getBoundingClientRect()` needs the iframe's own rect added.

## 5. Native JavaScript dialogs

Native `alert`, `confirm`, `prompt`, and `beforeunload` freeze JS and block input until handled (input calls return `delivered_unverified` after 10 s instead of waiting 120 s).

Use the `dialog` command first:

- `$BCD dialog accept` clicks OK. `$BCD dialog accept 'text'` also fills a `prompt`.
- `$BCD dialog dismiss` clicks Cancel.
- Both take a targetId last (`dialog accept 'text' extension:42`, `dialog dismiss extension:42`). A trailing token that looks like a targetId (`extension:<n>`, 32-hex) is the target, never prompt text; to send text that looks like one, pass it before an explicit targetId.
- On extension tabs, a stuck helper call reports the open dialog with `remedy: run dialog accept|dismiss`.

The manual CDP steps still work:

1. Enable `Page` first: `call execute_cdp '{"method":"Page.enable"}'`.
2. Detect: `call wait_for_event '{"method":"Page.javascriptDialogOpening","timeoutMs":10000}'` (or drain with `read_events`).
3. Handle: `call execute_cdp '{"method":"Page.handleJavaScriptDialog","params":{"accept":true}}'` (add `"promptText":"..."` for prompts).
4. `beforeunload`: never clear it (`window.onbeforeunload = null`) and never accept it by hand to discard work. `nav`, `close`, and reload stop with `UNSAVED_WORK` before leaving when the probe finds unsaved work; `--leave` on an agent-opened tab accepts the dialog through the debugger (armed before the action), so Chrome shows no box for detected work. A guard the probe cannot see (dirty state kept only in page JavaScript) can still prompt in headed Chrome when `--leave` is not armed. Accept a beforeunload dialog by hand only when the user told you to leave that page.
5. Never try to click a native dialog (it is browser chrome, not DOM). Avoid stubbing `window.alert`/`confirm` on anti-bot sites; stubs also reset on navigation and skip `beforeunload`.

## 6. Scrolling and viewport emulation

- **Wheel scroll (real user; required for virtualized lists like `react-window`/TanStack Virtual):**
  `call execute_cdp '{"method":"Input.dispatchMouseEvent","params":{"type":"mouseWheel","x":600,"y":400,"deltaX":0,"deltaY":300}}'`
  Aim over the actual scroller (sticky headers/sidebars swallow wheel events).
- **DOM scroll:** `eval "document.querySelector('[data-row-id=\"42\"]')?.scrollIntoView({block:'center',behavior:'instant'})"` (avoid `smooth` scrolling, which shifts coordinates mid-click).
- **`emulate` command (preferred):** `$BCD emulate --viewport 390x844@3 --mobile`, `--color-scheme dark`, `--reduced-motion`, `--offline`, or `--ua '<string>'`. `$BCD emulate --reset` clears all of it (it sends the clear twice, because Chrome sometimes drops one). Apply it **before** navigation so load-time breakpoints match.
- **Pin viewport / mobile emulation by hand:** apply **before** navigation so load-time breakpoints match:
  - Desktop: `Emulation.setDeviceMetricsOverride { "width": 1280, "height": 800, "deviceScaleFactor": 1, "mobile": false }`
  - Mobile: `{ "width": 390, "height": 844, "deviceScaleFactor": 3, "mobile": true }` plus `Emulation.setTouchEmulationEnabled { "enabled": true }`.
  - Restore with `Emulation.clearDeviceMetricsOverride` when done. Re-measure coordinates after any scroll or resize.

## 7. Recipes (saved routines, exact match only)

A recipe is a list of `do` steps saved for one page, so the next visit needs no guessing.

1. On the page, `recipe save <name> '<steps>' [--param k=v ...]`. Steps use the `do` format. Every target must name one control on the page now; a ref like `e12` is saved as its label, and iframe or `a41` refs are refused. `--param who=Ada` stores `Ada` as `{{who}}`. Names are `[a-z0-9-]{1,40}`.
2. Later, `snap` and `form` print `# recipe: <name> (exact match) — run: recipe run <name> --param who=<who>` when the page matches.
3. `recipe run <name> --param who=Grace` runs the steps through `do`. Every param is required. On a failed step or a `# WALL:` it stops at that step and reports it; it never retries.

**Exact-match rule.** A recipe runs only when the site, the normalised path (`/orders/123` → `/orders/:n`, long ids → `:id`), and the full set of page controls (label, role, type) are the same as when it was saved. Otherwise it refuses with `RECIPE_MISMATCH`, lists what differs, and runs nothing. When only other controls changed and every touched control is still there once, `--allow-changed` runs it; never use it without the user's OK.

**No-secrets rule.** A step that types or selects into a password or secure field, or whose label or value looks secret (token, password, pin, card, auth, key, ...), is refused unless the value is a `{{param}}`. Secret params keep no example. Labels like "Shipping" can trip the pattern; pass them as a param.

Manage with `recipe list [--site <s>]`, `recipe show <name>`, `recipe rm <name>` (site defaults to the current tab).
