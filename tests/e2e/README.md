# End-to-end run

`bun run test:e2e` drives headless Chrome for Testing with the unpacked `extension/`, through the real
skill wrapper (`.agents/skills/browser-control/scripts/browser-control-daemon`) and daemon, against
local fixture pages in `fixtures/`.

It covers shadow DOM, two cross-origin iframes with the same URL (each input typed and read back),
a file input (on the page, and in cross-origin iframes both in the light DOM and in a nested shadow
root), a `target="_blank"` popup, `alert` and `confirm` (accept and dismiss), a hash link, a
simulated Cloudflare/Turnstile challenge (`CHALLENGE:` output), `handoff` (timeout clears the card;
a person can still focus and type into a page input while the card is showing, then a trusted click
on Continue returns `handoff: done`; Continue also works while a modal dialog is open; a password
manager menu stays usable beside and on top of the card), restricted `chrome://` pages (refuses with `EXTENSION_ONLY`
without touching CDP, and closes any newly created tab so the tab count stays unchanged), `close`
(closes an agent-opened tab), `extension disable`/`enable`, and stale extension handshake reporting.

- Finds Chrome for Testing in `~/.cache/puppeteer`, `~/.cache/browser-control/cft`, or
  `~/.cache/ms-playwright`; set `BC_E2E_CHROME=<binary>` to choose one. If none is found it prints
  `SKIP` and exits 0.
- Every launch uses `--use-mock-keychain --password-store=basic` and a throwaway profile. Fixture
  servers use free ports; the daemon, config and profile live in one temp dir that is removed after.
- Loads a second test extension, `fixtures/password-manager/`, whose menu behaves like Bitwarden's
  inline menu: a manual popover with a random tag name and the extension's own iframe in a closed
  shadow root. It runs only on `/login` and fills made-up credentials. It is not Bitwarden, so a
  change to the handoff card still needs a check with the real extension.
- Uses the committed skill runtime. Run `bun run build:skill` first if `src/` changed.
- Not part of `bun test`: `run.ts` is not a `*.test.ts` file.
- Prints `PASS`/`FAIL` per check and a `SUMMARY` line; exits nonzero on any failure.

## Shards

`shards.ts` lists every section in full-run order and splits them into named shards.
`BC_E2E_SHARD=<name> bun run test:e2e` runs the shared setup (browser, relay, extension, connect
checks) and then only that shard's sections. Unset runs every section in order. An unknown name
fails the run. `tests/e2e-shards.test.ts` (in `bun test`) fails if a section is in no shard or in
two, or if the CI matrix and the shard names differ.

Sections that share tab state stay in one shard: all the functional sections and `backends-file`
are in `functional`. Each fill run, the long type, the busy-page rerun and `pacing` open their own
tab. `pacing` stays whole, because its timing checks use a fast-step baseline from its first fill
and `pacing-all-trusted` sums events from every part.

## CI

`.github/workflows/ci.yml` runs one `e2e-shard` job per shard in parallel, with
`BC_E2E_REQUIRED=1` so a missing browser or a skipped check fails. Only `functional` clones full
history, for the stale-extension check. The `e2e` job passes when every shard passed, or when the
`gate` job skipped them all: a change to only `*.md`, `docs/**` or `LICENSE*`, or a push to `main`
whose tree already passed CI on its pull request (`.github/scripts/e2e-gate.ts`). Any doubt runs
the shards.
