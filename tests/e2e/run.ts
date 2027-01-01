// End-to-end run: headless Chrome for Testing + the unpacked extension + the real skill wrapper and daemon,
// against a local fixture page. Not part of `bun test` (no `.test.ts` name); run with `bun run test:e2e`.
import { spawn, type Subprocess } from "bun";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Glob } from "bun";
import { E2E_PORT_END, E2E_PORT_START, patchExtensionPorts, pickRelayPort, RELAY_PORTS_ENV } from "./relay-port";
import { killCall } from "./kill-call";
import { runPacingCheck, type NavEntry } from "./pacing";
import { runStaleExtensionCheck } from "./stale-extension";
import { type Section, SHARD_ENV, selectSections } from "./shards";

const REPO = resolve(import.meta.dir, "../..");
const FIXTURES = join(import.meta.dir, "fixtures");
// A second test extension whose menu behaves like Bitwarden's. Its content script runs only on /login.
const PASSWORD_MANAGER = join(FIXTURES, "password-manager");
// A third test extension that only toggles Browser Control off/on (management API), simulating
// an in-session extension reload for the tab-ownership-reload section.
const EXTENSION_RELOADER = join(FIXTURES, "extension-reloader");
const WRAPPER = join(REPO, ".agents/skills/browser-control/scripts/browser-control-daemon");
const CFT_BINARY = "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";

function findChrome(): string | undefined {
  const fromEnv = process.env["BC_E2E_CHROME"];
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : undefined;
  const roots = [
    join(homedir(), ".cache/puppeteer/chrome"),
    join(homedir(), ".cache/browser-control/cft/chrome"),
    join(homedir(), ".cache/ms-playwright"),
  ];
  const patterns = [
    `*/chrome-mac-arm64/${CFT_BINARY}`,
    `*/chrome-mac-x64/${CFT_BINARY}`,
    `*/chrome-mac/${CFT_BINARY}`,
  ];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const pattern of patterns) {
      for (const hit of new Glob(pattern).scanSync({ cwd: root, onlyFiles: false, followSymlinks: false })) {
        const full = join(root, hit);
        if (existsSync(full)) return full;
      }
    }
  }
  return undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

type Result = { name: string; ok: boolean; detail: string };
const results: Result[] = [];
const REQUIRED = process.env["BC_E2E_REQUIRED"] === "1";
const skips: { name: string; reason: string }[] = [];
function record(name: string, ok: boolean, detail: string) {
  results.push({ name, ok, detail });
  const clean = detail.replace(/\s+/g, " ").trim().slice(0, 240);
  console.log(ok ? `PASS ${name}` : `FAIL ${name} :: ${clean}`);
}
// A skipped check is never a pass: it prints its own line and is counted apart from passed/failed.
function recordSkip(name: string, reason: string) {
  skips.push({ name, reason });
  console.log(`SKIP ${name} :: ${reason}`);
}
function printTotals() {
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const line = `e2e: ${passed} passed, ${failed} failed`;
  console.log(skips.length > 0 ? `${line}, ${skips.length} skipped` : line);
}

// ---- minimal CDP client (only used to press the handoff card's Continue button with a trusted click) ----
class Cdp {
  private id = 0;
  private pending = new Map<number, (msg: any) => void>();
  private constructor(private ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id !== undefined) this.pending.get(msg.id)?.(msg), this.pending.delete(msg.id);
    });
  }
  static open(url: string): Promise<Cdp> {
    return new Promise((res, rej) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => res(new Cdp(ws)));
      ws.addEventListener("error", () => rej(new Error("CDP websocket failed")));
    });
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`CDP timeout: ${method}`)), 10_000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        msg.error ? rej(new Error(`${method}: ${msg.error.message}`)) : res(msg.result);
      });
    });
  }
  close() {
    this.ws.close();
  }
}

type DomNode = {
  nodeId: number;
  nodeName: string;
  nodeValue?: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
};

function findHandoffButton(node: DomNode, insideHost = false, label = "Continue"): number | undefined {
  const isHost = (node.attributes ?? []).includes("data-bc-handoff-host");
  const inHost = insideHost || isHost;
  if (inHost && node.nodeName === "BUTTON") {
    const text = (node.children ?? []).map((c) => c.nodeValue ?? "").join("");
    if (text.trim() === label) return node.nodeId;
  }
  for (const child of [...(node.shadowRoots ?? []), ...(node.children ?? [])]) {
    const hit = findHandoffButton(child, inHost, label);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

async function interactWithHandoff(
  cdp: Cdp,
  urlPrefix: string,
  typeOpts?: { selector: string; text: string },
  label = "Continue",
): Promise<{ clicked: string; typedValue?: string; cardUpDuringType?: boolean }> {
  for (let i = 0; i < 40; i++) {
    const { targetInfos } = await cdp.send("Target.getTargets");
    const pages = (targetInfos as any[]).filter((t) => t.type === "page" && String(t.url).startsWith(urlPrefix));
    for (const page of pages) {
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
      try {
        const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }, sessionId);
        const nodeId = findHandoffButton(root, false, label);
        if (nodeId === undefined) continue;

        let typedValue: string | undefined;
        let cardUpDuringType: boolean | undefined;
        if (typeOpts) {
          const { nodeId: inputNodeId } = await cdp.send(
            "DOM.querySelector",
            { nodeId: root.nodeId, selector: typeOpts.selector },
            sessionId,
          );
          if (inputNodeId) {
            const { model: inputModel } = await cdp.send("DOM.getBoxModel", { nodeId: inputNodeId }, sessionId);
            const iq: number[] = inputModel.content;
            const ix = (iq[0]! + iq[4]!) / 2;
            const iy = (iq[1]! + iq[5]!) / 2;
            for (const type of ["mousePressed", "mouseReleased"]) {
              await cdp.send("Input.dispatchMouseEvent", { type, x: ix, y: iy, button: "left", clickCount: 1 }, sessionId);
            }
            for (const ch of typeOpts.text) {
              await cdp.send(
                "Input.dispatchKeyEvent",
                { type: "keyDown", text: ch, unmodifiedText: ch, key: ch },
                sessionId,
              );
              await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch }, sessionId);
            }
            const evalRes = await cdp.send(
              "Runtime.evaluate",
              {
                expression: `JSON.stringify({ value: document.querySelector(${JSON.stringify(typeOpts.selector)})?.value ?? "", cardUp: !!document.querySelector('[data-bc-handoff-host]') })`,
                returnByValue: true,
              },
              sessionId,
            );
            const parsed = JSON.parse(String(evalRes?.result?.value ?? "{}")) as {
              value?: string;
              cardUp?: boolean;
            };
            typedValue = parsed.value;
            cardUpDuringType = parsed.cardUp;
          }
        }

        const { model } = await cdp.send("DOM.getBoxModel", { nodeId }, sessionId);
        const q: number[] = model.content;
        const x = (q[0]! + q[4]!) / 2;
        const y = (q[1]! + q[5]!) / 2;
        for (const type of ["mousePressed", "mouseReleased"]) {
          await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, sessionId);
        }
        return { clicked: "clicked", typedValue, cardUpDuringType };
      } finally {
        await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    }
    await sleep(250);
  }
  return { clicked: `${label} button never appeared` };
}

/** Run `fn` against the first tab whose URL starts with `urlPrefix`, over the test's own DevTools socket. */
async function onPage<T>(
  cdp: Cdp,
  urlPrefix: string,
  fn: (page: { evaluate: (expr: string) => Promise<any>; click: (x: number, y: number) => Promise<void> }) => Promise<T>,
): Promise<T> {
  const { targetInfos } = await cdp.send("Target.getTargets");
  const target = (targetInfos as any[]).find((t) => t.type !== "iframe" && String(t.url).startsWith(urlPrefix));
  if (!target) throw new Error(`no target at ${urlPrefix}`);
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  try {
    return await fn({
      evaluate: async (expression) => {
        const res = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
        if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 300));
        return res.result.value;
      },
      click: async (x, y) => {
        for (const type of ["mousePressed", "mouseReleased"]) {
          await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, sessionId);
        }
      },
    });
  } finally {
    await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

// ---- main ----
const BC_EXT_ID = "gdoaemlogkgnnojmjcgjfaphohadilcf";

async function main(): Promise<number> {
  const shard = process.env[SHARD_ENV];
  const selected = selectSections(shard);
  if ("error" in selected) {
    record("e2e-shard", false, selected.error);
    return 1;
  }
  const sections = selected;
  if (shard) console.log(`SHARD ${shard}: ${sections.join(" ")}`);
  const lastFill = sections.filter((s) => s.startsWith("natural-fill-")).at(-1);
  const chrome = findChrome();
  if (!chrome) {
    // A required run (CI gate) must never pass on a missing browser.
    if (REQUIRED) {
      record("e2e", false, "BC_E2E_REQUIRED=1 but Chrome for Testing was not found (set BC_E2E_CHROME to its binary)");
      return 1;
    }
    recordSkip("e2e", "Chrome for Testing not found (set BC_E2E_CHROME to its binary)");
    return 0;
  }
  if (!existsSync(WRAPPER)) {
    record("setup", false, `wrapper missing at ${WRAPPER}`);
    return 1;
  }

  // Isolated relay port: the daemon binds it and the copied extension probes only it, so this run
  // can never touch 49222-49229 where the user's live daemon listens.
  const relayPort = await pickRelayPort();
  if (relayPort === undefined) {
    record("e2e-relay-port", false, `no free port in ${E2E_PORT_START}-${E2E_PORT_END} for the isolated test relay`);
    return 1;
  }

  const tmp = mkdtempSync(join(tmpdir(), "bc-e2e-"));
  const profile = join(tmp, "profile");
  const ext = join(tmp, "ext");
  const xdg = join(tmp, "xdg");
  const daemonDir = join(tmp, "daemon");
  for (const d of [profile, xdg, daemonDir]) mkdirSync(d, { recursive: true });
  const uploadFile = join(tmp, "e2e-upload.txt");
  writeFileSync(uploadFile, "upload me\n");

  const servers: ReturnType<typeof Bun.serve>[] = [];
  let browser: Subprocess | undefined;
  let cdp: Cdp | undefined;
  // The caller's agent session must not key these runs; the session cases set their own. The pacing check
  // switches natural browsing through the per-run config file, and the env would override it, so drop that too.
  const inherited: Record<string, string | undefined> = { ...process.env };
  for (const k of [
    "BROWSER_CONTROL_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "T3CODE_THREAD_ID",
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "BROWSER_CONTROL_NATURAL",
  ]) {
    delete inherited[k];
  }
  const env = {
    ...inherited,
    XDG_CONFIG_HOME: xdg,
    // The timing log lands here, never in the user's own cache.
    XDG_CACHE_HOME: join(xdg, "cache"),
    BROWSER_CONTROL_BACKENDS: "extension",
    BROWSER_CONTROL_DAEMON_DIR: daemonDir,
    // The pacing check reads each planned think pause from the `do` output; without this the daemon adds no
    // trace line, so callers see the same output as always.
    BC_E2E_PACING_TRACE: "1",
    [RELAY_PORTS_ENV]: `${relayPort}-${relayPort}`,
  };

  const bc = async (args: string[], timeoutMs = 45_000, extraEnv: Record<string, string> = {}): Promise<string> => {
    const proc = spawn([WRAPPER, ...args], { env: { ...env, ...extraEnv }, stdout: "pipe", stderr: "pipe", cwd: tmp });
    let stopKilling: (() => void) | undefined;
    const timer = setTimeout(() => (stopKilling = killCall(proc.pid)), timeoutMs);
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited;
    clearTimeout(timer);
    stopKilling?.();
    return (out + err).trim();
  };
  const check = async (name: string, args: string[], expect: RegExp, timeoutMs?: number) => {
    const out = await bc(args, timeoutMs);
    record(name, expect.test(out), out);
    return out;
  };
  const evalJs = (expr: string) => bc(["eval", expr]);
  const checkEval = async (name: string, expr: string, expect: RegExp) => {
    const out = await evalJs(expr);
    record(name, expect.test(out), out);
  };
  // A page call refused with DIALOG_OPEN means the extension has seen the dialog, so `dialog` can handle it.
  // A fixed sleep raced that detection on a loaded machine.
  const waitForDialog = async (ms = 10_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
      if (/DIALOG_OPEN/.test(await evalJs("1"))) return;
    }
  };

  let cleaned: Promise<void> | undefined;
  const cleanup = () =>
    (cleaned ??= (async () => {
      cdp?.close();
      browser?.kill();
      const exited = browser ? await Promise.race([browser.exited.then(() => true), sleep(5000).then(() => false)]) : true;
      if (!exited) browser?.kill("SIGKILL");
      // The wrapper starts a daemon on this run's private socket dir; stop only that one.
      const pg = spawn(["pgrep", "-f", daemonDir], { stdout: "pipe" });
      const pids = (await new Response(pg.stdout).text()).split(/\s+/).filter(Boolean);
      for (const pid of pids) {
        try {
          process.kill(Number(pid), "SIGTERM");
        } catch {}
      }
      for (const s of servers) s.stop(true);
      await sleep(300);
      rmSync(tmp, { recursive: true, force: true });
      const pass = results.filter((r) => r.ok).length;
      const fail = results.length - pass;
      console.log(`SUMMARY ${pass} pass, ${fail} fail`);
    })());
  for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    process.on(sig, () => void cleanup().finally(() => {
      printTotals();
      process.exit(code);
    }));
  }

  try {
    // Fixture servers: two origins (different ports and hostnames) so the iframes are cross-origin.
    // Every request is stamped so the pacing check can measure nav dispatch gaps at the server.
    const navLog: NavEntry[] = [];
    const read = (f: string) => readFileSync(join(FIXTURES, f), "utf8");
    const html = { headers: { "content-type": "text/html; charset=utf-8" } };
    const frameServer = Bun.serve({
      port: 0,
      hostname: "localhost",
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        navLog.push({ path, t: Date.now() });
        return path === "/next"
          ? new Response("<!doctype html><title>E2E Next</title><p>next page ready</p>", html)
          : new Response(read("frame.html"), html);
      },
    });
    servers.push(frameServer);
    const frameUrl = `http://localhost:${frameServer.port}/frame`;
    const pageServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname;
        navLog.push({ path, t: Date.now() });
        if (path === "/form") return new Response(read("form.html"), html);
        if (path === "/unsaved") return new Response(read("unsaved.html"), html);
        if (path === "/busy") return new Response("<!doctype html><title>E2E Busy</title><p>busy page</p>", html);
        if (path === "/clean") return new Response("<!doctype html><title>E2E Clean</title><p>clean page</p>", html);
        // Keeps the form page loading for 3 s after DOMContentLoaded, as slow trackers do on real sites.
        if (path === "/slow.png") return sleep(3000).then(() => new Response(PIXEL, { headers: { "content-type": "image/png" } }));
        if (path === "/challenge") return new Response(read("challenge.html"), { ...html, status: 403 });
        if (path === "/challenge-wall") return new Response(read("challenge-wall.html"), html);
        if (path === "/popup") return new Response(read("popup.html"), html);
        if (path === "/login") return new Response(read("login.html"), html);
        if (path === "/payment") return new Response(read("payment.html"), html);
        if (path === "/pacing") return new Response(read("pacing.html"), html);
        if (path === "/pacing-short") return new Response(read("pacing-short.html"), html);
        if (path === "/pacing-long") return new Response(read("pacing-long.html"), html);
        if (path.startsWith("/paging-")) return new Response(read("pacing-short.html"), html);
        if (path === "/pacing-wall") return new Response(read("pacing-wall.html"), html);
        return new Response(read("page.html").replaceAll("__FRAME__", frameUrl), html);
      },
    });
    servers.push(pageServer);
    const base = `http://127.0.0.1:${pageServer.port}`;

    // Unpacked extension copy, paired with this run's private config dir.
    cpSync(join(REPO, "extension"), ext, { recursive: true, filter: (p) => !p.endsWith("pairing.json") });
    const portPatch = patchExtensionPorts(ext, relayPort);
    record("e2e-port-patch", portPatch.ok, portPatch.detail);
    if (!portPatch.ok) return 1;
    const setup = spawn(["bun", "./cli.ts", "extension-setup", ext], { cwd: REPO, env, stdout: "ignore", stderr: "pipe" });
    if ((await setup.exited) !== 0) {
      record("setup", false, `extension-setup failed: ${(await new Response(setup.stderr).text()).slice(0, 200)}`);
      return 1;
    }

    browser = spawn(
      [
        chrome,
        "--headless=new",
        "--use-mock-keychain",
        "--password-store=basic",
        `--user-data-dir=${profile}`,
        `--load-extension=${ext},${PASSWORD_MANAGER},${EXTENSION_RELOADER}`,
        `--disable-extensions-except=${ext},${PASSWORD_MANAGER},${EXTENSION_RELOADER}`,
        "--remote-debugging-port=0",
        "--window-size=1200,900",
        "--no-first-run",
        "--no-default-browser-check",
        "about:blank",
      ],
      { stdout: "ignore", stderr: "ignore" },
    );

    // Wait for the DevTools port file and for the extension to reach the daemon.
    const portFile = join(profile, "DevToolsActivePort");
    for (let i = 0; i < 60 && !existsSync(portFile); i++) await sleep(250);
    if (!existsSync(portFile)) {
      record("launch", false, "Chrome for Testing did not write DevToolsActivePort");
      return 1;
    }
    const [devPort, wsPath] = readFileSync(portFile, "utf8").trim().split("\n");
    const devtools = await Cdp.open(`ws://127.0.0.1:${devPort}${wsPath}`);
    cdp = devtools;

    let tabs = "";
    for (let i = 0; i < 20 && !/extension:/.test(tabs); i++) {
      tabs = await bc(["tabs"], 15_000);
      if (!/extension:/.test(tabs)) await sleep(1000);
    }
    record("connect", /extension:/.test(tabs), tabs);
    if (!/extension:/.test(tabs)) return 1;
    const relayStatus = await bc(["extension", "status"]);
    record(
      "e2e-relay-port",
      new RegExp(`"port":\\s*${relayPort}\\b`).test(relayStatus) && !/"port":\s*4922[2-9]\b/.test(relayStatus),
      relayStatus,
    );

    const pageCount = async () =>
      ((await devtools.send("Target.getTargets")).targetInfos as Array<{ type: string }>).filter((t) => t.type === "page")
        .length;

    // Fresh tab, nav, then an immediate natural 10-field fill, five times; every field must read back exactly.
    const steps = JSON.stringify([
      { type: ["Full name", "Ada Lovelace"] },
      { type: ["Email address", "ada@example.com"] },
      { type: ["Phone number", "5550100"] },
      { type: ["Company", "Analytical Engines"] },
      { type: ["Website", "https://example.com"] },
      { type: ["Start date", "2026-11-27"] },
      { select: ["Country", "Canada"] },
      { type: ["Notes", "First program"] },
      { click: "Accept terms" },
      { click: "Pro plan" },
    ]);
    const want = "Ada Lovelace|ada@example.com|5550100|Analytical Engines|https://example.com|2026-11-27|ca|First program|true|pro";
    const readBack =
      "['name','email','phone','company','site','date','country','notes'].map((k)=>document.getElementById('f-'+k).value)" +
      ".concat(String(document.getElementById('f-terms').checked), document.querySelector('[name=plan]:checked')?.value ?? '').join('|')";
    const fillMs: number[] = [];
    const fillRun = async (run: number) => {
      await bc(["call", "clear_target"]);
      const navOut = await bc(["nav", `${base}/form`]);
      const formTab = /"targetId":"(extension:[^"]+)"/.exec(navOut)?.[1] ?? "";
      const t0 = Date.now();
      const out = await bc(["do", steps], 120_000);
      fillMs.push(Date.now() - t0);
      const got = await evalJs(readBack);
      record(`natural-fill-fresh-${run}`, formTab !== "" && !/FAILED|STOPPED/.test(out) && got.includes(want), `${got} :: ${out}`);
      if (formTab) await bc(["close", "--leave", formTab]); // filled form: cleanup discards it on purpose
      if (`natural-fill-${run}` === lastFill) console.log(`TIMING natural-fill-fresh ms=${fillMs.join(",")}`);
    };

    const runs: Record<Section, () => Promise<unknown>> = {
      nav: async () => {
        await check("nav", ["nav", `${base}/`], /E2E Fixture/);
        await checkEval("nav-title", "document.title", /E2E Fixture/);
      },
      "shadow-dom": async () => {
        await check("shadow-click", ["click", "Shadow button"], /./);
        await checkEval("shadow-click-check", "document.getElementById('sh').shadowRoot.getElementById('sbtn').textContent", /shadow clicked/);
        await check("shadow-type", ["type", "Shadow input", "deep"], /./);
        await checkEval("shadow-type-check", "document.getElementById('sh').shadowRoot.getElementById('sin').value", /deep/);
      },
      iframes: async () => {
        // Two cross-origin iframes with the same URL, each with its own input.
        await check("frame-a-type", ["type", "Frame A input", "alpha"], /delivered|typed/);
        await check("frame-b-type", ["type", "Frame B input", "bravo"], /delivered|typed/);
        await check("frame-a-value", ["value", "Frame A input"], /alpha/);
        await check("frame-b-value", ["value", "Frame B input"], /bravo/);
        const aOut = await bc(["value", "Frame A input"]);
        record("frame-a-not-b", !/bravo/.test(aOut), aOut);
      },
      "file-input": async () => {
        await check("upload", ["upload", "Upload file", uploadFile], /e2e-upload\.txt/);
        await checkEval("upload-check", "document.getElementById('log').textContent", /file e2e-upload\.txt/);
        // Cross-origin iframes: frame A's input is in a nested shadow root, frame B's in the light DOM.
        for (const [id, frame] of [["frame-shadow", "Frame A"], ["frame-light", "Frame B"]] as const) {
          await check(`upload-${id}`, ["upload", `${frame} file`, uploadFile], /e2e-upload\.txt/);
          await check(`upload-${id}-check`, ["value", `${frame} received`], /e2e-upload\.txt [1-9]\d* clean/);
        }
      },
      "hash-link": async () => {
        await check("hash-click", ["click", "Jump to section"], /./);
        await checkEval("hash-check", "location.hash", /#section/);
      },
      "confirm-dialog": async () => {
        // confirm: accept, then dismiss.
        await evalJs("setTimeout(()=>document.getElementById('cf').click(),50);1");
        await waitForDialog();
        await check("confirm-accept", ["dialog", "accept"], /^dialog accept: accepted/m);
        await checkEval("confirm-accept-check", "document.getElementById('log').textContent", /confirm true/);
        await evalJs("setTimeout(()=>document.getElementById('cf').click(),50);1");
        await waitForDialog();
        await check("confirm-dismiss", ["dialog", "dismiss"], /^dialog dismiss: dismissed/m);
        await checkEval("confirm-dismiss-check", "document.getElementById('log').textContent", /confirm false/);
      },
      "alert-dialog": async () => {
        // alert: the click reports the open dialog, then dismiss it.
        await check("alert-detect", ["click", "Alert me"], /dialog|alert|DIALOG/);
        await check("alert-dismiss", ["dialog", "dismiss"], /^dialog dismiss: dismissed/m);
        await checkEval("alert-check", "document.getElementById('log').textContent", /alert closed/);
      },
      popup: async () => {
        // target=_blank popup opens a new tab.
        await check("popup-click", ["click", "Open popup"], /./);
        let tabList = "";
        for (let i = 0; i < 10 && !/\/popup/.test(tabList); i++) {
          tabList = await bc(["tabs"]);
          if (!/\/popup/.test(tabList)) await sleep(500);
        }
        record("popup-tab", /\/popup/.test(tabList), tabList);
        await checkEval("popup-opener-still-routed", "document.title", /E2E Fixture/);
      },
      challenge: async () => {
        // Simulated Cloudflare / Turnstile challenge.
        await check("challenge", ["nav", `${base}/challenge`], /CHALLENGE:/);
      },
      "challenge-wall": async () => {
        // A challenge page stops `do` and `fill` before step 1. The fixture's form is real and counts its own
        // presses and inputs, so zero clicks and zero typed values are measured, not inferred.
        const wallState = "JSON.stringify({v:document.getElementById('wall-field').value,pressed:window.__pressed,typed:window.__typed,submitted:window.__submitted})";
        const untouched = (s: string) => /"v":""/.test(s) && /"pressed":0/.test(s) && /"typed":0/.test(s) && /"submitted":0/.test(s);
        await check("challenge-wall-nav", ["nav", `${base}/challenge-wall`], /CHALLENGE:|WALL:/);
        const wallFill = await check("challenge-wall-fill-stops", ["fill", JSON.stringify({ "Wall field": "nope" })], /STOPPED: .*before step 1/);
        const afterFill = await evalJs(wallState);
        record("challenge-wall-fill-untouched", /1 step\(s\) not run/.test(wallFill) && untouched(afterFill), `${afterFill} ${wallFill}`);
        const wallDo = await check(
          "challenge-wall-do-stops",
          ["do", JSON.stringify([{ click: "Wall button" }, { type: ["Wall field", "nope"] }])],
          /STOPPED: .*before step 1/,
        );
        const afterDo = await evalJs(wallState);
        record("challenge-wall-do-untouched", /2 step\(s\) not run/.test(wallDo) && untouched(afterDo), `${afterDo} ${wallDo}`);
      },
      "handoff-timeout": async () => {
        // Handoff 1: times out, clears itself, tab restored.
        await bc(["nav", `${base}/`]);
        await check("handoff-timeout", ["handoff", "E2E handoff", "--timeout", "2"], /HANDOFF_TIMEOUT/, 60_000);
        await checkEval("handoff-timeout-cleared", "String(!!document.querySelector('[data-bc-handoff-host]'))", /false/);
      },
      "handoff-continue": async () => {
        // Handoff 2: while the card is up, the user can focus and type on the page, then click Continue -> "done".
        const pending = bc(["handoff", "E2E continue", "--timeout", "30"], 60_000);
        await sleep(500);
        const handoffAction = await interactWithHandoff(devtools, base, {
          selector: "#handoff-input",
          text: "human-ok",
        });
        record(
          "handoff-type-while-up",
          handoffAction.cardUpDuringType === true && handoffAction.typedValue === "human-ok",
          JSON.stringify(handoffAction),
        );
        record("handoff-continue-click", handoffAction.clicked === "clicked", handoffAction.clicked);
        const done = await Promise.race([pending, sleep(15_000).then(() => "TIMED OUT waiting for handoff to return")]);
        record("handoff-done", /handoff: done/.test(done), done);
        await checkEval("handoff-done-cleared", "String(!!document.querySelector('[data-bc-handoff-host]'))", /false/);
        await checkEval("handoff-tab-usable", "document.title", /E2E Fixture/);

        // The "Return to previous tab" setting decides which tab is active after Continue.
        const worker = (expr: string) =>
          onPage(devtools, "chrome-extension://gdoaemlogkgnnojmjcgjfaphohadilcf/background.js", (w) => w.evaluate(expr));
        const activeUrl = "chrome.tabs.query({ active: true, lastFocusedWindow: true }).then((tabs) => tabs[0]?.url)";
        await worker(`chrome.tabs.create({ url: "about:blank#user-tab" }).then((t) => { globalThis.__userTab = t.id; })`);
        for (const back of [true, false]) {
          await worker(`chrome.storage.local.set({ returnToTab: ${back} }).then(() => chrome.tabs.update(__userTab, { active: true })).then(() => 1)`);
          const turn = bc(["handoff", `E2E return ${back}`, "--timeout", "15"], 60_000);
          await interactWithHandoff(devtools, base);
          const ended = await turn;
          await sleep(500);
          const url = String(await worker(activeUrl));
          record(
            `handoff-return-${back ? "on" : "off"}`,
            /handoff: done/.test(ended) && (back ? url.endsWith("#user-tab") : url.startsWith(base)),
            `${url} ${ended}`,
          );
        }
        await worker(`chrome.storage.local.remove("returnToTab").then(() => chrome.tabs.remove(__userTab)).then(() => 1)`);
      },
      "handoff-modal": async () => {
        // A modal dialog makes the rest of the page inert. Continue must work when the dialog was open
        // before the card, when it opens after the card, and once it has closed under the card.
        const modal = (detail: string) =>
          evalJs(`dispatchEvent(new CustomEvent("fixture-modal", { detail: "${detail}" })); "${detail}"`);
        for (const [name, steps] of [
          ["open-before", ["open", "card"]],
          ["open-after", ["card", "open"]],
          ["closed-under", ["open", "card", "close"]],
        ] as const) {
          let pending: Promise<string> | undefined;
          for (const step of steps) {
            if (step === "card") {
              pending = bc(["handoff", `E2E modal ${name}`, "--timeout", "12"], 60_000);
              await sleep(1_500);
            } else await modal(step);
          }
          await sleep(1_500);
          await interactWithHandoff(devtools, base);
          const done = await pending!;
          record(`handoff-modal-${name}`, /handoff: done/.test(done), done);
          await modal("close");
        }
      },
      "handoff-password-manager": async () => {
        // The password manager's menu opens while the card is up. It must stay put and take a trusted click
        // that fills the form, away from the card, on top of it, and inside a modal dialog on top of it.
        for (const [name, query] of [
          ["apart", "?at=apart"],
          ["over-card", "?at=over-card"],
          ["modal-over-card", "?at=over-card&modal=1"],
        ] as const) {
          const url = `${base}/login${query}`;
          await bc(["nav", url, "--leave"]); // previous page may hold typed/filled residue by design
          const pending = bc(["handoff", `E2E password manager ${name}`, "--timeout", "30"], 60_000);
          await onPage(devtools, url, async ({ evaluate, click }) => {
            const state = () => evaluate("__menuState()");
            for (let i = 0; i < 40 && !(await state()).card; i++) await sleep(250);
            await sleep(700);
            const at = await evaluate(
              `(() => { const r = document.getElementById("username").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
            );
            await click(at.x, at.y);
            await sleep(700);
            const before = await state();
            record(
              `handoff-pm-${name}-opens`,
              before.card && before.open && before.overCard === (name !== "apart") && before.focus === "username",
              JSON.stringify(before),
            );
            let covered = 0;
            for (const end = Date.now() + 3_000; Date.now() < end; await sleep(50)) if (!(await state()).onTop) covered++;
            const after = await state();
            record(
              `handoff-pm-${name}-stays-put`,
              covered === 0 && !after.gaveUp && after.focus === "username" &&
                JSON.stringify(after.restacks) === JSON.stringify(before.restacks),
              `covered in ${covered} samples; before ${JSON.stringify(before)} after ${JSON.stringify(after)}`,
            );
            if (name === "over-card") {
              // An eviction already on its way when the handoff started must not delete password manager elements.
              await evaluate(`document.body.append(document.createElement("bitwarden-probe"))`);
              const evicted = await onPage(devtools, "chrome-extension://", (worker) =>
                worker.evaluate(
                  `chrome.tabs.query({}).then((all) => chrome.tabs.sendMessage(all.find((t) => t.url === ${JSON.stringify(url)}).id, { type: "bc:evict-foreign-frames" }))`,
                ),
              );
              const kept = await evaluate(`!!document.querySelector("bitwarden-probe")`);
              record("handoff-pm-not-evicted", evicted?.removed === 0 && kept, JSON.stringify({ evicted, kept }));
            }
            await click(after.x, after.y);
            await sleep(500);
            const filled = await evaluate("({ ...__filled, menuOpen: __menuState().open, focus: __menuState().focus })");
            record(
              `handoff-pm-${name}-fills`,
              filled.username === "e2e-user" && filled.password === "e2e-made-up-pass" &&
                filled.usernameChanged && filled.passwordChanged && !filled.menuOpen && filled.focus === "password",
              JSON.stringify(filled),
            );
          });
          await interactWithHandoff(devtools, url);
          const done = await pending;
          record(`handoff-pm-${name}-done`, /handoff: done/.test(done), done);
        }
        await check("handoff-pm-tab-usable", ["nav", `${base}/`, "--leave"], /E2E Fixture/);
      },
      "restricted-page": async () => {
        // Restricted chrome:// page refuses with EXTENSION_ONLY and never connects to CDP.
        await check("restricted-chrome-nav", ["nav", "chrome://version"], /EXTENSION_ONLY/);
        await check("restricted-chrome-eval", ["eval", "document.title"], /EXTENSION_ONLY/);
        const statusAfterRestricted = await bc(["status"]);
        record(
          "restricted-no-cdp",
          /"connected":\s*false/.test(statusAfterRestricted) && !/"alsoConnected"/.test(statusAfterRestricted),
          statusAfterRestricted,
        );
        await check("return-after-restricted", ["nav", `${base}/`], /E2E Fixture/);
      },
      "refused-new-tab": async () => {
        // Refused nav that creates a new tab closes that tab before returning the error.
        await bc(["call", "clear_target"]);
        const tabsBeforeRefusedNew = await pageCount();
        await check("restricted-new-tab-refused", ["nav", "chrome://version"], /EXTENSION_ONLY/);
        await sleep(300);
        const tabsAfterRefusedNew = await pageCount();
        record(
          "restricted-new-tab-closed",
          tabsAfterRefusedNew === tabsBeforeRefusedNew,
          `before=${tabsBeforeRefusedNew} after=${tabsAfterRefusedNew}`,
        );
      },
      "close-tab": async () => {
        // close: open a new agent tab, close it, confirm it is gone.
        const openedOut = await check("close-open-agent-tab", ["nav", `${base}/`], /E2E Fixture/);
        const openedId = /"targetId":"(extension:[^"]+)"/.exec(openedOut)?.[1] ?? "";
        record("close-open-agent-tab-id", openedId !== "", openedOut);
        const tabsBeforeClose = await pageCount();
        await check("close-agent-tab", ["close", openedId], /closed extension:/);
        await sleep(300);
        const tabsAfterClose = await pageCount();
        const tabsAfterCloseList = await bc(["tabs"]);
        record(
          "close-agent-tab-gone",
          tabsAfterClose === tabsBeforeClose - 1 && openedId !== "" && !tabsAfterCloseList.includes(openedId),
          `before=${tabsBeforeClose} after=${tabsAfterClose} id=${openedId}`,
        );
      },
      "unsaved-nav": async () => {
        // A half-filled form stops nav and close with UNSAVED_WORK (no Leave-site box,
        // no navigation); --leave discards on agent-opened tabs only.
        const tabOf = (out: string) => /"targetId":"(extension:[^"]+)"/.exec(out)?.[1] ?? "";
        await bc(["call", "clear_target"]);
        const openOut = await bc(["nav", `${base}/unsaved`, "--new-tab"]);
        const tab = tabOf(openOut);
        record("unsaved-tab-opened", tab !== "", openOut);
        await check("unsaved-type", ["type", "Full name", "Ada"], /delivered|typed/);
        const refused = await bc(["nav", `${base}/`, tab]);
        record("unsaved-nav-refused", /UNSAVED_WORK/.test(refused), refused);
        const stayed = await evalJs("location.pathname + ' ' + document.getElementById('u-name').value");
        record("unsaved-nav-stayed", stayed.includes("/unsaved Ada"), stayed);
        const left = await bc(["nav", `${base}/`, "--leave", tab]);
        record("unsaved-nav-leave", /E2E Fixture/.test(left), left);
        if (tab) await bc(["close", tab]);

        const open2 = await bc(["nav", `${base}/unsaved`, "--new-tab"]);
        const tab2 = tabOf(open2);
        await bc(["type", "Full name", "Ada"]);
        const refusedClose = await bc(["close", tab2]);
        record("unsaved-close-refused", /UNSAVED_WORK/.test(refusedClose), refusedClose);
        const tabsAfterRefused = await bc(["tabs"]);
        record("unsaved-close-stayed", tab2 !== "" && tabsAfterRefused.includes(tab2), tabsAfterRefused);
        const leftClose = await bc(["close", "--leave", tab2]);
        record("unsaved-close-leave", /closed/.test(leftClose), leftClose);

        // An invisible captcha widget fills its own token field; that is not the user's work.
        const tab3 = tabOf(await bc(["nav", `${base}/unsaved`, "--new-tab"]));
        await evalJs(
          "(()=>{const t=document.createElement('textarea');t.name='g-recaptcha-response';t.style.display='none';document.body.append(t);t.value='token';return t.value})()",
        );
        const pastToken = await bc(["nav", `${base}/`, tab3]);
        record("unsaved-captcha-token-nav", /E2E Fixture/.test(pastToken) && !/UNSAVED_WORK/.test(pastToken), pastToken);
        if (tab3) await bc(["close", tab3]);
      },
      "tab-ownership-reload": async () => {
        // Item 138: agent-tab ownership (the --leave/close gate) must survive a daemon restart
        // and an extension reload, and must never extend to a tab the user opened. The reload is
        // simulated in-session by a helper extension disabling then re-enabling Browser Control
        // (chrome.runtime.reload() leaves the MV3 worker dead in Chrome for Testing): tab ids and
        // groups persist, chrome.storage.session is wiped, storage.local is kept.
        const RELOADER_EXT_ID = "ppmbnlpbgdgnhnglbhoomjflelganhpg"; // from the fixture manifest key
        const tabOf = (out: string) => /"targetId":"(extension:[^"]+)"/.exec(out)?.[1] ?? "";
        const numericId = (target: string) => Number(/:(\d+)$/.exec(target)?.[1] ?? -1);
        // One dirty-field cycle on an unsaved page: no-leave must refuse, --leave must succeed
        // exactly when the tab is still recognised as agent-opened. Ends back on /unsaved, clean.
        const leaveCycle = async (label: string, tab: string) => {
          await bc(["type", "Full name", "Ada", tab]);
          const refused = await bc(["nav", `${base}/clean`, tab]);
          const left = await bc(["nav", `${base}/clean`, "--leave", tab]);
          await bc(["nav", `${base}/unsaved`, tab]);
          return { refused, left, ok: /E2E Clean/.test(left) && /UNSAVED_WORK/.test(refused) && !/did not open/.test(refused), detail: `${label} refused=${refused.replace(/\s+/g, " ").slice(0, 160)} left=${left.replace(/\s+/g, " ").slice(0, 160)}` };
        };
        const reloaderEval = async (expr: string): Promise<string> => {
          // The reloader worker idle-terminates (~30 s) and leaves the target list; wake it
          // through its own page (which messages the worker) before searching for it.
          const { targetId: wakeTarget } = await devtools.send("Target.createTarget", { url: `chrome-extension://${RELOADER_EXT_ID}/wake.html`, background: true });
          await sleep(800);
          try {
          const { targetInfos } = await devtools.send("Target.getTargets");
          const candidates = (targetInfos as Array<{ type: string; url: string; targetId: string }>).filter(
            (t) => t.type === "service_worker" && String(t.url).startsWith("chrome-extension://") && !String(t.url).startsWith(`chrome-extension://${BC_EXT_ID}`),
          );
          for (const cand of candidates) {
            const { sessionId } = await devtools.send("Target.attachToTarget", { targetId: cand.targetId, flatten: true });
            try {
              const probeRes = await devtools.send("Runtime.evaluate", { expression: "chrome.runtime.getManifest().name", returnByValue: true, awaitPromise: true }, sessionId);
              if (probeRes?.result?.value === "BC E2E Extension Reloader") {
                const res = await devtools.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
                if (res?.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 300));
                return String(res?.result?.value ?? "");
              }
            } finally {
              await devtools.send("Target.detachFromTarget", { sessionId }).catch(() => {});
            }
          }
          throw new Error("reloader service worker not found");
          } finally {
            await devtools.send("Target.closeTarget", { targetId: wakeTarget }).catch(() => {});
          }
        };
        await bc(["call", "clear_target"]);
        const opened = await bc(["nav", `${base}/unsaved`, "--new-tab"]);
        const agentTab = tabOf(opened);
        record("ownership-agent-tab-opened", agentTab !== "", opened);
        const baseline = await leaveCycle("baseline", agentTab);
        record("ownership-baseline-leave", baseline.ok, baseline.detail);

        // Daemon restart only: kill this run's daemon; the next wrapper call starts a fresh one.
        const pg = spawn(["pgrep", "-f", daemonDir], { stdout: "pipe" });
        const daemonPids = (await new Response(pg.stdout).text()).split(/\s+/).filter(Boolean);
        for (const pid of daemonPids) {
          try {
            process.kill(Number(pid), "SIGTERM");
          } catch {}
        }
        await sleep(800);
        const afterDaemon = await leaveCycle("daemon-restart", agentTab);
        record("ownership-daemon-restart-leave", afterDaemon.ok, afterDaemon.detail);

        // A tab opened outside Browser Control (here via CDP, as the user opening one) is never owned.
        const { targetId: userCdpTarget } = await devtools.send("Target.createTarget", { url: `${base}/unsaved` });
        await sleep(1200);
        const userList = JSON.parse(
          String(
            await onPage(devtools, `chrome-extension://${BC_EXT_ID}/background.js`, (w) =>
              w.evaluate(`chrome.tabs.query({}).then((ts)=>JSON.stringify(ts.filter((t)=>String(t.url||"").startsWith(${JSON.stringify(`${base}/unsaved`)})).map((t)=>({id:t.id,g:t.groupId}))))`),
            ),
          ),
        ) as Array<{ id: number; g: number }>;
        const userTabObj = userList.filter((t) => t.id !== numericId(agentTab)).pop();
        const userTab = userTabObj ? `extension:${userTabObj.id}` : "";
        record("ownership-user-tab-found", userTab !== "", JSON.stringify(userList));
        await bc(["type", "Full name", "Bob", userTab]);
        const userLeave = await bc(["nav", `${base}/clean`, "--leave", userTab]);
        record("ownership-user-tab-leave-refused", /was not opened through Browser Control/.test(userLeave), userLeave);
        const userClose = await bc(["close", userTab]);
        record("ownership-user-tab-close-refused", /wasn't opened by Browser Control/.test(userClose), userClose);

        // Extension reload only (disable + enable in the same browser session).
        await reloaderEval(`chrome.management.setEnabled("${BC_EXT_ID}", false).then(() => "disabled")`);
        await sleep(1500);
        await reloaderEval(`chrome.management.setEnabled("${BC_EXT_ID}", true).then(() => "enabled")`);
        let reconnected = "";
        for (let i = 0; i < 15; i++) {
          reconnected = await bc(["tabs"], 15_000);
          if (/extension:/.test(reconnected)) break;
          await sleep(1000);
        }
        record("ownership-reloaded-reconnects", /extension:/.test(reconnected) && reconnected.includes(agentTab), reconnected);
        const afterReload = await leaveCycle("extension-reload", agentTab);
        record("ownership-extension-reload-leave", afterReload.ok, afterReload.detail);
        const userLeaveAfter = await bc(["nav", `${base}/clean`, "--leave", userTab]);
        record("ownership-user-tab-refused-after-reload", /was not opened through Browser Control/.test(userLeaveAfter), userLeaveAfter);

        const closedOut = await bc(["close", agentTab]);
        await sleep(300);
        const tabsAfterClose = await bc(["tabs"]);
        record("ownership-agent-tab-close-after-reload", /closed/.test(closedOut) && !tabsAfterClose.includes(agentTab), `${closedOut} :: ${tabsAfterClose.replace(/\s+/g, " ").slice(0, 200)}`);
        await devtools.send("Target.closeTarget", { targetId: userCdpTarget }).catch(() => {});
        await bc(["call", "clear_target"]);
      },
      "session-reuse": async () => {
        // Session reuse: one session's tab-less navs share a tab; another session or --new-tab gets its own.
        const tabOf = (out: string) => /"targetId":"(extension:[^"]+)"/.exec(out)?.[1] ?? "";
        const sessA = { BROWSER_CONTROL_SESSION: "e2e-session-a" };
        const navs = [
          await bc(["nav", `${base}/`], 45_000, sessA),
          await bc(["nav", `${base}/form`], 45_000, sessA),
          await bc(["nav", `${base}/`], 45_000, { BROWSER_CONTROL_SESSION: "e2e-session-b" }),
          await bc(["nav", `${base}/`, "--new-tab"], 45_000, sessA),
        ];
        const [idA1, idA2, idB1, idANew] = navs.map(tabOf);
        record("session-tab-reused", idA1 !== "" && idA1 === idA2 && /reused this session's tab/.test(navs[1]!), `${navs[0]}\n${navs[1]}`);
        record("session-tab-separate", idB1 !== "" && idB1 !== idA1, `${idA1} ${idB1}`);
        record("session-new-tab", idANew !== "" && idANew !== idA1 && idANew !== idB1, `${idA1} ${idANew}`);
        for (const id of new Set([idA1, idB1, idANew])) if (id) await bc(["close", id]);
      },
      "natural-fill-1": () => fillRun(1),
      "natural-fill-2": () => fillRun(2),
      "natural-fill-3": () => fillRun(3),
      "natural-fill-4": () => fillRun(4),
      "natural-fill-5": () => fillRun(5),
      "natural-type-600": async () => {
        // A 600-character natural type in one step must not hit a per-call timer, and must read back exactly.
        // "no-paste" keeps it typed key by key; long text pastes by default.
        const longText = Array.from({ length: 600 }, (_, i) => "abcdefghij klmnopqrst uvwxyz.,"[i % 30]).join("");
        await bc(["call", "clear_target"]);
        const longNav = await bc(["nav", `${base}/form`]);
        const longTab = /"targetId":"(extension:[^"]+)"/.exec(longNav)?.[1] ?? "";
        const typeT0 = Date.now();
        const longOut = await bc(["do", JSON.stringify([{ type: ["Notes", longText, "no-paste"] }])], 300_000);
        const typeMs = Date.now() - typeT0;
        const longGot = await evalJs(`String(document.getElementById('f-notes').value === ${JSON.stringify(longText)})`);
        record("natural-type-600", !/FAILED|STOPPED/.test(longOut) && /true/.test(longGot), `${longGot} ${typeMs}ms :: ${longOut}`);
        console.log(`TIMING natural-type-600 ms=${typeMs}`);
        // The default path pastes the same text (insert, then one real final key) and reads it back exactly.
        await evalJs("document.getElementById('f-notes').value = ''; 1");
        const pasteOut = await bc(["do", JSON.stringify([{ type: ["Notes", longText] }])], 60_000);
        const pasteGot = await evalJs(`String(document.getElementById('f-notes').value === ${JSON.stringify(longText)})`);
        record(
          "paste-type-600",
          !/FAILED|STOPPED/.test(pasteOut) && /# pasted 600 chars \(long text\)/.test(pasteOut) && /true/.test(pasteGot),
          `${pasteGot} :: ${pasteOut}`,
        );
        const timingOut = await bc(["timing", "--last", "5"]);
        record("timing-log", /# timing: \d+ commands?/.test(timingOut) && /typing/.test(timingOut), timingOut);
        if (longTab) await bc(["close", "--leave", longTab]); // 600 typed chars: cleanup discards on purpose
      },
      "payment-approval": async () => {
        // Payment fields stay empty until the user answers the card on the page or in the popup; then they fill, unread.
        await bc(["call", "clear_target"]);
        const opened = await check("payment-nav", ["nav", `${base}/payment`], /E2E Payment/);
        const tab = /"targetId":"(extension:[^"]+)"/.exec(opened)?.[1];
        const at = tab ? [tab] : [];
        const host = new URL(base).host;
        const fields = JSON.stringify({ "Card number": "4242424242424242", "Expiration date": "12/30", CVV: "937" });
        const values = "['num','exp','cvv'].map(i=>document.getElementById(i).value).join('|')";
        const cardUp = () =>
          onPage(devtools, `${base}/payment`, async (w) => {
            for (let i = 0; i < 60; i++) {
              if (await w.evaluate("!!document.querySelector('[data-bc-handoff-host]')")) return true;
              await sleep(100);
            }
            return false;
          });
        const firstFill = bc(["fill", fields, ...at]);
        record("payment-card-shows", await cardUp(), "card on the page");
        for (const [name, args] of [
          ["click", ["click", "--xy", "1100,800"]],
          ["key", ["key", "Enter"]],
          ["eval", ["eval", "1"]],
        ] as const) {
          await check(`payment-card-blocks-${name}`, [...args, ...at], /APPROVAL_PENDING/);
        }
        record("payment-card-deny", (await interactWithHandoff(devtools, `${base}/payment`, undefined, "Deny")).clicked === "clicked", "Deny");
        const refused = await firstFill;
        record("payment-denied", /REFUSED: the user denied payment details/.test(refused), refused);
        await checkEval("payment-empty-before", `'['+${values}+']'`, /\[\|\|\]/);
        const secondFill = bc(["fill", fields, ...at]);
        record("payment-card-approve", (await interactWithHandoff(devtools, `${base}/payment`, undefined, "Approve")).clicked === "clicked", "Approve");
        const filled = await secondFill;
        const targets = (await devtools.send("Target.getTargets")).targetInfos as Array<{ type: string; url: string }>;
        const origin = /^chrome-extension:\/\/[a-p]{32}/.exec(targets.find((x) => x.type === "service_worker")?.url ?? "")?.[0];
        const { targetId } = await devtools.send("Target.createTarget", { url: `${origin}/popup.html`, background: true });
        const { sessionId } = await devtools.send("Target.attachToTarget", { targetId, flatten: true });
        await sleep(1000);
        // Waits for a button with this label in `box`, clicks it, and returns the box text from before the click.
        const press = async (box: string, label: string): Promise<string> =>
          String(
            (
              await devtools.send(
                "Runtime.evaluate",
                {
                  expression: `(async()=>{for(let i=0;i<20;i++){const el=document.getElementById(${JSON.stringify(box)});const b=[...el.querySelectorAll('button')].find(x=>x.textContent.trim()===${JSON.stringify(label)});if(b){const t=el.textContent;b.click();await new Promise(r=>setTimeout(r,800));return t;}await new Promise(r=>setTimeout(r,250));}return 'no button';})()`,
                  awaitPromise: true,
                  returnByValue: true,
                },
                sessionId,
              )
            )?.result?.value ?? "",
          );
        record("payment-fill-complete", /3\. /.test(filled) && !/FAILED|STOPPED|NEEDS_APPROVAL|REFUSED/.test(filled), filled);
        await checkEval("payment-values", values, /4242424242424242\|12\/30\|937/);
        const seen = `${filled}\n${await bc(["value", "CVV", ...at])}\n${await bc(["snap", ...at])}`;
        record("payment-never-read-back", !/4242424242424242|937|12\/30/.test(seen), seen);
        await checkEval("payment-not-submitted", "'n='+(window.__submitted||0)", /n=0/);
        const rows = await press("pacingRows", "Stop");
        record("payment-stop-row", rows.includes("Payment details allowed until"), rows);
        // The popup still answers the same request, and the waiting command and its card follow.
        for (const [label, expected] of [["Deny", /REFUSED: the user denied/], ["Allow", /type e\d+|~ e\d+/]] as const) {
          const typing = bc(["type", "CVV", "937", ...at]);
          await cardUp();
          const card = await press("pacingRequests", label);
          record(`payment-popup-${label.toLowerCase()}-card`, card.includes(`fill in payment details on ${host}`), card);
          const typed = await typing;
          record(`payment-popup-${label.toLowerCase()}`, expected.test(typed), typed);
        }
        await checkEval("payment-card-gone", "String(!!document.querySelector('[data-bc-handoff-host]'))", /false/);
        // Auto in Settings: no card, the command goes straight on. Back to Ask ends what Auto opened.
        const setApprovals = async (value: string) => {
          await devtools.send(
            "Runtime.evaluate",
            { expression: `(()=>{const s=document.getElementById('approvals');s.value='${value}';s.dispatchEvent(new Event('change'));})()` },
            sessionId,
          );
          await sleep(1000);
        };
        await press("pacingRows", "Stop");
        await setApprovals("auto");
        await check("payment-auto-types", ["type", "CVV", "411", ...at], /type e\d+|~ e\d+/);
        await checkEval("payment-auto-value", "document.getElementById('cvv').value", /411/);
        await setApprovals("ask");
        const asked = bc(["type", "CVV", "937", ...at]);
        record("payment-ask-again", await cardUp(), "card on the page");
        await interactWithHandoff(devtools, `${base}/payment`, undefined, "Deny");
        const askedOut = await asked;
        record("payment-ask-denied", /REFUSED: the user denied/.test(askedOut), askedOut);
        await devtools.send("Target.closeTarget", { targetId }).catch(() => {});
        if (tab) await bc(["close", tab]);
      },
      "site-pacing": async () => {
        // A captcha wall makes its host careful: `pace status` says so, and a --fast command there is slowed anyway.
        await bc(["call", "clear_target"]);
        const wallNav = await check("site-pacing-wall", ["nav", `${base}/challenge`], /CHALLENGE:/);
        const wallTab = /"targetId":"(extension:[^"]+)"/.exec(wallNav)?.[1] ?? "";
        const host = new URL(base).host.replace(/\./g, "\\.");
        await check("site-pacing-status", ["pace", "status"], new RegExp(`^${host}  careful until \\S+ \\(captcha wall\\)`, "m"));
        await check("site-pacing-refuses-fast", ["pace", "fast", new URL(base).host], /REFUSED: only the user/);
        await check(
          "site-pacing-fast-ignored",
          ["nav", "--fast", `${base}/`, ...(wallTab ? [wallTab] : [])],
          new RegExp(`# careful: captcha wall seen on ${host}; slowed until \\S+ \\(--fast ignored\\)`),
        );
        if (wallTab) await bc(["close", wallTab]);

        // The user's side: a pending fast request shows as a card in the real popup, and Allow applies it.
        await check("site-pacing-request", ["pace", "request-fast", "approve.test"], /must click Allow/);
        const targets = (await devtools.send("Target.getTargets")).targetInfos as Array<{ type: string; url: string }>;
        const extOrigin = /^chrome-extension:\/\/[a-p]{32}/.exec(targets.find((x) => x.type === "service_worker" && x.url.startsWith("chrome-extension://"))?.url ?? "")?.[0];
        let card = "no extension service worker";
        let allowed = "";
        const swTarget = targets.find((x) => x.type === "service_worker" && x.url.startsWith("chrome-extension://")) as { targetId?: string } | undefined;
        const swSession = swTarget?.targetId ? (await devtools.send("Target.attachToTarget", { targetId: swTarget.targetId, flatten: true })).sessionId : "";
        const swEval = async (expression: string): Promise<string> =>
          swSession ? String((await devtools.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, swSession))?.result?.value ?? "") : "no service worker";
        // The daemon pushes the new request, so the toolbar flags it without the popup open.
        const titleWait = (want: boolean) =>
          swEval(
            `(async()=>{for(let i=0;i<20;i++){const t=await chrome.action.getTitle({});if(t.includes("approval needed")===${want})return t;await new Promise(r=>setTimeout(r,150));}return "stuck: "+(await chrome.action.getTitle({}));})()`,
          );
        const dotTitle = await titleWait(true);
        record("site-pacing-toolbar-dot", dotTitle === "Browser Control: approval needed", dotTitle);
        const pixel = await swEval(
          "(async()=>{const b=await createImageBitmap(await (await fetch(chrome.runtime.getURL('icons/icon-16.png'))).blob());const c=new OffscreenCanvas(16,16).getContext('2d');c.drawImage(b,0,0);c.fillStyle='#f97316';c.beginPath();c.arc(12,4,3,0,7);c.fill();return [...c.getImageData(12,4,1,1).data].join(',');})()",
        );
        record("site-pacing-dot-draws", pixel === "249,115,22,255", pixel);
        if (extOrigin) {
          const { targetId } = await devtools.send("Target.createTarget", { url: `${extOrigin}/popup.html` });
          const { sessionId } = await devtools.send("Target.attachToTarget", { targetId, flatten: true });
          // The new tab starts on about:blank, so the first evaluate can land before popup.html commits.
          const popupEval = async (expression: string): Promise<string> => {
            for (let i = 0; ; i++) {
              try {
                return String((await devtools.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId))?.result?.value ?? "");
              } catch (err) {
                if (i >= 5 || !/context was destroyed|Cannot find context/i.test(String(err))) throw err;
                await sleep(500);
              }
            }
          };
          await sleep(500);
          card = await popupEval(
            "(async()=>{for(let i=0;i<16;i++){const el=document.getElementById('pacingRequests');if(el&&!el.hidden&&el.textContent.includes('approve.test'))return el.textContent;await new Promise(r=>setTimeout(r,250));}const el=document.getElementById('pacingRequests');return 'hidden='+el?.hidden+' text='+(el?.textContent??'missing');})()",
          );
          if (!card.includes("approve.test")) {
            card += " :: probe " + (await popupEval("(async()=>JSON.stringify(await chrome.runtime.sendMessage({type:'pacing',action:'summary'})))()"));
            card += " :: url " + (await popupEval("location.href"));
          }
          allowed = await popupEval(
            "(async()=>{const b=[...document.querySelectorAll('#pacingRequests button')].find(x=>x.textContent.trim()==='Allow');if(!b)return 'no Allow button';b.click();await new Promise(r=>setTimeout(r,1500));return 'clicked';})()",
          );
          await devtools.send("Target.closeTarget", { targetId }).catch(() => {});
        }
        const clearTitle = await titleWait(false);
        record("site-pacing-toolbar-dot-clear", !clearTitle.includes("approval needed") && !clearTitle.startsWith("stuck"), clearTitle);
        if (swSession) await devtools.send("Target.detachFromTarget", { sessionId: swSession }).catch(() => {});
        record("site-pacing-popup-card", /Agent asks: fast mode on approve\.test/.test(card), card);
        record("site-pacing-popup-allow", allowed === "clicked", allowed);
        await check("site-pacing-approved", ["pace", "status"], /^approve\.test {2}fast$/m);
      },
      "busy-page-rerun": async () => {
        // A browser-side tabs.update commits a new document while a helper call waits on a busy page.
        // Chrome never answers the old document's executeScript; the call must rerun on the new page.
        await bc(["call", "clear_target"]);
        const busyNav = await bc(["nav", `${base}/busy`]);
        const busyTab = /"targetId":"(extension:[^"]+)"/.exec(busyNav)?.[1] ?? "";
        await evalJs("setTimeout(()=>{const t=performance.now()+6000;while(performance.now()<t);},300);1");
        await sleep(450);
        const replaceT0 = Date.now();
        const pendingRead = bc(["text"], 60_000);
        await sleep(1200);
        const sw = ((await devtools.send("Target.getTargets")).targetInfos as Array<{ type: string; url: string; targetId: string }>).find(
          (x) => x.type === "service_worker" && x.url.startsWith(`chrome-extension://${BC_EXT_ID}`),
        );
        let updated = "no extension service worker";
        if (sw) {
          const { sessionId } = await devtools.send("Target.attachToTarget", { targetId: sw.targetId, flatten: true });
          const res = await devtools.send(
            "Runtime.evaluate",
            {
              expression: `(async()=>{const t=(await chrome.tabs.query({})).find((x)=>(x.url||"").includes("/busy"));if(!t)return "no busy tab";await chrome.tabs.update(t.id,{url:${JSON.stringify(`http://localhost:${frameServer.port}/next`)}});return "updated";})()`,
              awaitPromise: true,
              returnByValue: true,
            },
            sessionId,
          );
          updated = String(res?.result?.value ?? JSON.stringify(res));
          await devtools.send("Target.detachFromTarget", { sessionId }).catch(() => {});
        }
        const replacedOut = await pendingRead;
        const replaceMs = Date.now() - replaceT0;
        record(
          "nav-replace-during-call",
          updated === "updated" && /next page ready/.test(replacedOut) && replaceMs < 15_000,
          `${updated} ${replaceMs}ms :: ${replacedOut}`,
        );
        if (busyTab) await bc(["close", busyTab]);
      },
      recipe: async () => {
        // Save once, reload, snap offers it, run it with a param; a relabelled control then refuses with nothing typed.
        await bc(["call", "clear_target"]);
        const recipeTab = /"targetId":"(extension:[^"]+)"/.exec(await bc(["nav", `${base}/form`]))?.[1] ?? "";
        const recipeSteps = JSON.stringify([{ type: ["Full name", "Ada Lovelace"] }, { select: ["Country", "Canada"] }, { click: "Accept terms" }]);
        await check("recipe-save", ["recipe", "save", "e2e-signup", recipeSteps, "--param", "who=Ada Lovelace"], /saved recipe e2e-signup .*3 step\(s\)/);
        await bc(["nav", `${base}/form`, recipeTab]);
        await check("recipe-offered", ["snap"], /# recipe: e2e-signup \(exact match\) .*--param who=<who>/);
        const ran = await check("recipe-run", ["recipe", "run", "e2e-signup", "--param", "who=Grace Hopper"], /# recipe e2e-signup: exact match/, 120_000);
        const recipeRead = "[document.getElementById('f-name').value, document.getElementById('f-country').value, String(document.getElementById('f-terms').checked)].join('|')";
        const got = await evalJs(recipeRead);
        record("recipe-run-values", got.includes("Grace Hopper|ca|true") && !/FAILED|STOPPED/.test(ran), `${got} :: ${ran}`);
        await bc(["nav", `${base}/form`, "--leave", recipeTab]); // reload discards the run's typed values on purpose
        await evalJs("document.getElementById('f-terms').parentElement.lastChild.textContent = ' Agree'; 1");
        await check("recipe-changed-not-offered", ["snap"], /^(?![\s\S]*# recipe:)/);
        await check("recipe-mismatch", ["recipe", "run", "e2e-signup", "--param", "who=Nobody"], /RECIPE_MISMATCH: .*missing: checkbox \\?"Accept terms/);
        await checkEval("recipe-mismatch-untouched", "document.getElementById('f-name').value === '' ? 'empty' : 'typed'", /empty/);
        if (recipeTab) await bc(["close", recipeTab]);
      },
      "backends-file": async () => {
        // The backends file the wrapper writes steers the shipped daemon and outranks the env var.
        const tid = /extension:[A-Za-z0-9:@-]*[A-Za-z0-9]/.exec(await bc(["tabs"]))?.[0] ?? "";
        record("tab-id", tid !== "", tid);
        const backendsFile = join(daemonDir, "backends");
        await check("disable", ["extension", "disable"], /"backends":"cdp"/);
        record("disable-wrote-cdp", existsSync(backendsFile) && readFileSync(backendsFile, "utf8").trim() === "cdp", backendsFile);
        await check("disabled-refuses", ["eval", "document.title", tid], /extension backend is disabled/);
        await check("enable", ["extension", "enable"], /"orderFile":"removed"/);
        record("enable-deleted-file", !existsSync(backendsFile), backendsFile);
        await check("enabled-works", ["eval", "document.title", tid], /E2E Fixture/);
      },
      pacing: () => runPacingCheck(bc, base, record, { navLog, frameUrl, skip: recordSkip }),
      "stale-extension": async () => {
        // The stale-extension check archives the pre-PR #10 build; a shallow clone cannot, so say so out loud.
        const oldCommit = "b8b976f";
        const hasOldCommit =
          (await spawn(["git", "-C", REPO, "rev-parse", "--verify", `${oldCommit}^{commit}`], {
            stdout: "ignore",
            stderr: "ignore",
          }).exited) === 0;
        if (hasOldCommit) await runStaleExtensionCheck(chrome, record);
        else if (REQUIRED) record("stale-extension", false, `commit ${oldCommit} not present in this clone (fetch full history)`);
        else recordSkip("stale-extension", `commit ${oldCommit} not present in this clone (fetch full history)`);
      },
    };
    for (const name of sections) {
      await runs[name]();
      // Walls one section meets must not slow the next; each section starts with every site natural.
      rmSync(join(xdg, "browser-control", "pacing.json"), { force: true });
    }
    return results.some((r) => !r.ok) ? 1 : 0;
  } catch (error) {
    record("runner", false, String(error instanceof Error ? error.stack : error));
    return 1;
  } finally {
    await cleanup();
  }
}

// One finalizer: totals print for normal completion and for setup/cleanup exceptions alike.
let code = 1;
try {
  code = await main();
} catch (error) {
  record("runner", false, String(error instanceof Error ? error.stack : error));
} finally {
  printTotals();
}
process.exit(code);
