// Long-lived Unix-socket server for one capability runtime, so one CDP connection (and one
// Chrome "Allow" prompt) serves many short client calls. `scripts/browser-control-daemon` is
// the curl-based client.
//
//   POST /call/<operation>   JSON object body -> InvokeResult JSON (HTTP 400 when ok:false)
//   POST /eval               JavaScript body  -> the value as text
//   POST /nav                URL body         -> navigate result as text (?until=load&snap=1&new_window=1&keep_open=1)
//   POST /close              empty body       -> close an agent-opened extension tab (?t=<targetId> or ?m=<match>)
//   POST /page/<action>      JSON body        -> page helper result as text
//        actions: snap, text, form, query, read-urls, click, hover, dialog, emulate, type,
//                 select, upload, drag, wait, key, value, ocr, do, shot, verdict, health,
//                 styles, issues, perf, notes, flow, recipe, script, pace
//   GET  /tabs               one page per line, "*" marks the active target
//   GET  /ops                one operation per line with its input names
//   GET  /status             daemon pid, version, build hash + get_browser_status
//   GET  /timing             timing log summary (?last=<n>&site=<host>&json=1); reads no browser
//   GET  /extension/<sub>    status | diagnostics (JSON), browsers (one per line); no secrets
//                            status takes ?wait=<ms> (max 60 s) to wait for a first connection
//   POST /stop               dispose and exit
//
// /eval, /nav and /page/* take ?t=<targetId> or ?m=<text in the tab's url or title>,
// ?q=1 to leave out the "what changed" lines after an action, and ?raw=1 to omit untrusted boundaries.
import { openStandaloneCapability, type InvokeResult } from "@agent-software/core";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  extensionBrowsersReport,
  extensionDiagnosticsReport,
  extensionStatusReport,
  getRegisteredExtensionBackend,
  sessionKeyOf,
} from "./src/backends/extension";
import {
  backendOrder,
  backendOrderSource,
  isDevToolsTargetId,
  runWithFallbackNotice,
  setDaemonBackendsFile,
  withAutoConnect,
  withRequestBackends,
} from "./src/backends/router";
import { disposeOcr } from "./src/ocr";
import { createPageHelperHandler, formatAxTree, matchTab } from "./src/page-runner";
import { pacingFilePath } from "./src/pacing";
import { imageWidth } from "./src/picture";
import { escapeControls, withRemedy, wrapUntrusted } from "./src/safety";
import {
  appendTiming,
  newTimingAcc,
  readTimingRows,
  runTimed,
  selectTimingRows,
  summarizeTiming,
  timingEnabled,
  timingRow,
} from "./src/timing";

export { createPageHelperHandler, formatAxTree, imageWidth, matchTab };

type Json = Record<string, unknown>;

const UNTRUSTED_PAGE_ACTIONS = new Set([
  "snap", "text", "form", "query", "read-urls", "ocr", "value", "verdict", "health",
  "styles", "issues", "perf", "click", "hover", "dialog", "type", "select", "upload", "drag", "wait", "key", "do",
  "notes", "flow", "recipe", "script", "solve_captcha",
]);

const failure = (code: string, message: string): InvokeResult =>
  ({ ok: false, error: { code, message } }) as InvokeResult;

/** Strings print bare; everything else prints as JSON. Control characters are escaped. */
function asText(value: unknown, maxChars: number, untrusted: boolean): string {
  const raw = typeof value === "string" ? value : (JSON.stringify(value) ?? "undefined");
  const clipped = raw.length <= maxChars
    ? raw
    : `${raw.slice(0, maxChars)}\n[truncated ${raw.length - maxChars} of ${raw.length} chars; narrow the expression or raise BROWSER_CONTROL_MAX_OUTPUT]`;
  return untrusted ? wrapUntrusted(clipped) : escapeControls(clipped);
}

/** Short SHA-256 fingerprint of the running script so the client can detect a stale daemon build. */
export function buildHash(scriptPath: string | undefined): string {
  if (!scriptPath) return "unknown";
  try {
    return createHash("sha256").update(readFileSync(scriptPath)).digest("hex").slice(0, 12);
  } catch {
    return "unknown";
  }
}

function readVersion(capabilityDir: string): string {
  try {
    const manifest = JSON.parse(readFileSync(join(capabilityDir, "capability.json"), "utf8")) as { version?: string };
    return typeof manifest.version === "string" ? manifest.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export type NavBrowserScope = {
  browser: string;
  explicitTargetId?: string;
};

/**
 * Apply request-scoped browser selection to a `navigate` call:
 * - Without an explicit targetId, drop any implicit/active targetId filled in by page-runner so
 *   navigation opens in the named browser instead of hijacking another browser's active tab.
 * - With an explicit targetId, preserve both so the backend rejects cross-browser mismatches.
 */
export function applyNavBrowserScope(
  operation: string,
  input: Json,
  scope: NavBrowserScope | undefined,
): Json {
  if (operation !== "navigate" || !scope) return input;
  if (scope.explicitTargetId !== undefined) {
    return {
      ...input,
      targetId: scope.explicitTargetId,
      ...(input["browser"] === undefined ? { browser: scope.browser } : {}),
    };
  }
  const { targetId: _ignored, ...rest } = input;
  return {
    ...rest,
    ...(rest["browser"] === undefined ? { browser: scope.browser } : {}),
  };
}

export const AUTO_CONNECT_COOLDOWN_MS = 60_000;

/**
 * Guard automatic CDP reconnects so one command never pops Chrome's "Allow remote debugging?"
 * prompt twice and a failed or cancelled prompt is not hammered in a retry loop.
 * Explicit `connect_browser` (`start <browser>`) clears the cooldown immediately.
 */
export function createAutoConnectGuard(options: { cooldownMs?: number; now?: () => number } = {}) {
  const cooldownMs = options.cooldownMs ?? AUTO_CONNECT_COOLDOWN_MS;
  const now = options.now ?? (() => Date.now());
  const requestScope = new AsyncLocalStorage<{ failed?: string }>();
  const inFlight = new Map<boolean, Promise<InvokeResult>>();
  let lastFailure: { at: number; message: string } | undefined;

  return {
    runRequest<T>(fn: () => T): T {
      return requestScope.run({}, fn);
    },
    clearFailure(): void {
      lastFailure = undefined;
    },
    async connect(explicitTarget: boolean, attempt: () => Promise<InvokeResult>): Promise<InvokeResult> {
      const reqState = requestScope.getStore();
      if (reqState?.failed !== undefined) {
        return failure("EXECUTION_FAILED", reqState.failed);
      }
      if (lastFailure !== undefined && now() - lastFailure.at < cooldownMs) {
        const agoSec = Math.max(1, Math.round((now() - lastFailure.at) / 1000));
        const msg =
          `NOT_CONNECTED: remote debugging connection failed ${agoSec}s ago; not retrying automatically so Chrome does not keep asking to Allow. ` +
          `Use the extension, or run \`start <browser>\` to retry remote debugging explicitly. (Last error: ${lastFailure.message})`;
        if (reqState) reqState.failed = msg;
        return failure("EXECUTION_FAILED", msg);
      }
      let pending = inFlight.get(explicitTarget);
      if (!pending) {
        pending = attempt().finally(() => {
          if (inFlight.get(explicitTarget) === pending) inFlight.delete(explicitTarget);
        });
        inFlight.set(explicitTarget, pending);
      }
      const res = await pending;
      if (res.ok) {
        lastFailure = undefined;
        return res;
      }
      const msg = res.error.message;
      if (!msg.startsWith("EXTENSION_ONLY:")) {
        lastFailure = { at: now(), message: msg };
      }
      if (reqState) reqState.failed = msg;
      return res;
    },
  };
}

export async function serveDaemon(capabilityDir: string, socketPath: string): Promise<void> {
  // `extension enable|disable` writes this file; it must be set before the runtime starts backends.
  setDaemonBackendsFile(join(dirname(socketPath), "backends"));
  const capability = await openStandaloneCapability(capabilityDir);
  const maxChars = Number(process.env["BROWSER_CONTROL_MAX_OUTPUT"]) || 50_000;
  const boundariesDefault = process.env["BROWSER_CONTROL_CONTENT_BOUNDARIES"] !== "0";
  const build = buildHash(process.argv[1]);
  const version = readVersion(capabilityDir);
  const buildFile = `${socketPath}.build`;
  const logTiming = timingEnabled();

  try {
    writeFileSync(buildFile, `${build}\n`);
  } catch {
    /* non-fatal: /status still exposes build */
  }

  const invokeOnce = async (operation: string, input: Json): Promise<InvokeResult> => {
    try {
      return await capability.runtime.invoke(capability.name, operation, input);
    } catch (error) {
      return failure("EXECUTION_FAILED", (error as Error).message);
    }
  };

  let reconnectInput: Json = { timeoutMs: 60_000 };
  const requestBrowser = new AsyncLocalStorage<NavBrowserScope | undefined>();
  const autoConnect = createAutoConnectGuard();

  /** Invoke; if there is no browser connection (never made, or dropped), connect once and retry. */
  const invoke = async (operation: string, input: Json = {}): Promise<InvokeResult> => {
    if (operation === "disconnect_browser") {
      return failure(
        "EXECUTION_FAILED",
        "DISCONNECT_REFUSED: the daemon keeps browser connections so remote debugging (cdp) does not ask the user to click Allow again. Disconnecting fixes nothing. Only if the user asked: browser-control-daemon stop --force",
      );
    }
    const effectiveInput = applyNavBrowserScope(operation, input, requestBrowser.getStore());
    if (operation === "connect_browser") {
      autoConnect.clearFailure();
      const result = await invokeOnce(operation, effectiveInput);
      if (result.ok) {
        const { port: _port, wsUrl: _wsUrl, ...rest } = effectiveInput;
        const name = ((result.data as Json)["via"] as Json | undefined)?.["name"];
        reconnectInput = typeof name === "string" && !rest["browser"] && !rest["profileDir"] ? { ...rest, browser: name } : rest;
      }
      return result;
    }
    const result = await invokeOnce(operation, effectiveInput);
    if (result.ok || !result.error.message.startsWith("NOT_CONNECTED")) return result;
    const explicitTarget = isDevToolsTargetId(effectiveInput["targetId"]);
    const reconnected = await autoConnect.connect(explicitTarget, () =>
      withAutoConnect(() => invokeOnce("connect_browser", reconnectInput), explicitTarget),
    );
    return reconnected.ok ? invokeOnce(operation, effectiveInput) : reconnected;
  };

  const handlePage = createPageHelperHandler(invoke, undefined, undefined, { pacingFile: pacingFilePath() });

  const json = (result: InvokeResult) => {
    const out = result.ok ? result : failure(result.error.code, escapeControls(withRemedy(result.error.message)));
    return new Response(`${JSON.stringify(out)}\n`, { status: result.ok ? 200 : 400 });
  };

  /** Text reply: `pick(data)` on success, the error JSON on failure. A fallback notice rides after it. */
  const text = (result: InvokeResult, pick: (data: any) => unknown, untrusted = false, notice?: string) => {
    if (!result.ok) return json(result);
    const rendered = asText(pick(result.data), maxChars, untrusted);
    return new Response(`${notice === undefined ? rendered : `${rendered}\n${notice}`}\n`);
  };

  const parseJsonBody = (raw: string): { ok: true; value: Json } | { ok: false; res: Response } => {
    if (raw === "") return { ok: true, value: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return { ok: false, res: json(failure("INPUT_VALIDATION_FAILED", `invalid JSON input: ${(error as Error).message}`)) };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, res: json(failure("INPUT_VALIDATION_FAILED", "input must be a JSON object")) };
    }
    return { ok: true, value: parsed as Json };
  };

  const stop = async () => {
    disposeOcr();
    await capability.runtime.shutdown().catch(() => {});
    rmSync(socketPath, { force: true });
    rmSync(buildFile, { force: true });
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  Bun.serve({
    unix: socketPath,
    idleTimeout: 0,
    async fetch(request: Request) {
      const url = new URL(request.url);
      const [route, operation] = url.pathname.slice(1).split("/");
      const started = performance.now();
      const acc = newTimingAcc();
      const reqBackends = request.headers.get("x-bc-backends")?.trim() || undefined;
      const reply = await withRequestBackends(reqBackends, () =>
        autoConnect.runRequest(() => runTimed(acc, () => respond(request, url, route ?? "", operation ?? ""))),
      );
      const totalMs = performance.now() - started;
      if (route !== "status") {
        console.log(`${new Date().toISOString()} ${Math.round(totalMs)}ms ${reply.status} /${route}${operation ? `/${operation}` : ""}`);
      }
      // Status probes and timing reads are not commands. The write is queued, never awaited.
      if (logTiming && route !== "status" && route !== "timing") {
        try {
          const cmd = route === "page" ? (operation ?? "") : operation ? `${route}:${operation}` : (route ?? "");
          void appendTiming(timingRow(cmd, reply.status < 400, totalMs, acc));
        } catch {
          /* logging never fails a command */
        }
      }
      return reply;
    },
  } as unknown as Parameters<typeof Bun.serve>[0]);

  async function respond(request: Request, url: URL, route: string, operation: string): Promise<Response> {
    if (url.pathname === "/extension" || url.pathname.startsWith("/extension/")) {
      // One read of the order config, so status's order and its source always agree.
      const orderSource = backendOrderSource();
      const extReply = await dispatchExtensionRequest(
        request,
        url,
        getRegisteredExtensionBackend(),
        backendOrder(orderSource),
        undefined,
        orderSource,
      );
      if (extReply) return extReply;
    }

    let targetId = url.searchParams.get("t") || undefined;
    const body = (await request.text()).trim();
    const match = url.searchParams.get("m");
    if (match && !targetId) {
      const tab = await matchTab(invoke, match);
      if (!tab.ok) return json(tab.res);
      targetId = tab.targetId;
    }
    const quiet = url.searchParams.get("q") === "1";
    // The wrapper resolves its caller's natural switch and sends only on/off, so status and dispatch agree.
    const natHeader = request.headers.get("x-bc-natural");
    const callerNatural = natHeader === "on" || natHeader === "off" ? { _natural: natHeader === "on" } : {};
    const sessionKey = sessionKeyOf(request.headers.get("x-bc-session"));
    const wrap = boundariesDefault && url.searchParams.get("raw") !== "1";

    switch (route) {
      case "call": {
        const parsed = parseJsonBody(body);
        if (!parsed.ok) return parsed.res;
        const { value, notice } = await runWithFallbackNotice(() => invoke(operation, parsed.value));
        // JSON output stays parseable: the notice rides as a field, not a stray line.
        if (notice === undefined || !value.ok) return json(value);
        return json({ ...value, data: { ...(value.data as Json), notice } });
      }
      case "eval": {
        const { value, notice } = await runWithFallbackNotice(() =>
          invoke("evaluate", { expression: body, targetId }),
        );
        return text(value, (data) => data.value, wrap, notice);
      }
      case "close": {
        const leaveClose = url.searchParams.get("leave") === "1";
        const { value, notice } = await runWithFallbackNotice(() =>
          invoke("close_target", { ...(targetId ? { targetId } : {}), ...(leaveClose ? { leave: true } : {}) }),
        );
        return text(
          value,
          (data) => (data.closed === false ? `not closed ${data.targetId ?? ""}` : `closed ${data.targetId ?? ""}`).trim(),
          false,
          notice,
        );
      }
      case "nav": {
        const browser = url.searchParams.get("browser")?.trim() || undefined;
        const navScope = browser ? { browser, explicitTargetId: targetId } : undefined;
        return text(
          await requestBrowser.run(navScope, () =>
            handlePage(
              "nav",
              {
                url: body,
                until: url.searchParams.get("until") ?? "",
                snap: url.searchParams.get("snap") === "1",
                ...(url.searchParams.get("leave") === "1" ? { leave: true } : {}),
                newWindow: url.searchParams.get("new_window") === "1",
                keepOpen: url.searchParams.get("keep_open") === "1",
                ...(url.searchParams.get("new_tab") === "1" ? { newTab: true } : {}),
                ...(sessionKey ? { sessionKey } : {}),
                ...(url.searchParams.get("fast") === "1" ? { fast: true } : {}),
                ...callerNatural,
              },
              targetId,
            ),
          ),
          (data) => data.value,
          wrap,
        );
      }
      case "page": {
        const parsed = parseJsonBody(body);
        if (!parsed.ok) return parsed.res;
        const browser =
          url.searchParams.get("browser")?.trim() ||
          (typeof parsed.value["browser"] === "string" ? parsed.value["browser"].trim() : "") ||
          undefined;
        const explicitTargetId =
          targetId ??
          (typeof parsed.value["targetId"] === "string" && parsed.value["targetId"].trim() !== ""
            ? parsed.value["targetId"].trim()
            : undefined);
        if (explicitTargetId?.toLowerCase().startsWith("extension:") && !backendOrder().includes("extension")) {
          return json(
            failure("INPUT_VALIDATION_FAILED", "INPUT_INVALID: the extension backend is disabled; run: extension enable"),
          );
        }
        const navScope = browser ? { browser, explicitTargetId } : undefined;
        const shouldWrap = wrap && UNTRUSTED_PAGE_ACTIONS.has(operation) && !parsed.value["out"];
        // A killed client must end a waiting handoff, not leave it running in the
        // extension. The request signal aborts when the socket client goes away.
        const clientController = new AbortController();
        try {
          request.signal?.addEventListener("abort", () => clientController.abort(), { once: true });
        } catch {
          /* no signal on this transport: handoff expiry in the extension still bounds it */
        }
        return text(
          await requestBrowser.run(navScope, () =>
            handlePage(operation, { ...parsed.value, _natural: undefined, ...callerNatural, ...(quiet ? { quiet: true } : {}) }, explicitTargetId, clientController.signal),
          ),
          (data) => data.value,
          shouldWrap,
        );
      }
      case "tabs": {
        const [targets, status] = await Promise.all([
          invoke("list_targets", { types: ["page"] }),
          invoke("get_browser_status"),
        ]);
        const state = status.ok ? (status.data as Json) : {};
        const backendsState = state["backends"] as Json | undefined;
        const activeBackendName = typeof backendsState?.["active"] === "string" ? (backendsState["active"] as string) : undefined;
        const activeBackendInfo = activeBackendName ? (backendsState?.[activeBackendName] as Json | undefined) : undefined;
        const extInfo = backendsState?.["extension"] as Json | undefined;
        const active =
          activeBackendName && activeBackendName !== "cdp"
            ? activeBackendInfo?.["activeTargetId"]
            : (state["activeTargetId"] ?? activeBackendInfo?.["activeTargetId"]);
        const others = (state["alsoConnected"] as string[] | undefined) ?? [];
        const extBrowsers = Array.isArray(extInfo?.["browsers"])
          ? (extInfo!["browsers"] as Array<{ slug?: string }>)
              .map((b) => b.slug)
              .filter((s): s is string => typeof s === "string" && s !== "")
          : [];
        const extLabel = extBrowsers.length > 0 ? extBrowsers.join(", ") : (extInfo?.["browser"] ?? "extension");
        const browserLabel =
          activeBackendName === "extension"
            ? extLabel
            : (state["browser"] ?? (extInfo ? extLabel : (activeBackendName ?? "browser")));
        const header = `# ${browserLabel}${others.length > 0 ? ` (also connected: ${others.join(", ")}; switch with: start <name>)` : ""}`;
        return text(
          targets,
          (data) =>
            [
              header,
              ...(data.targets as Array<{ targetId: string; url: string; title: string }>).map(
                (t) => `${t.targetId === active ? "*" : " "} ${t.targetId} ${t.url.slice(0, 100)} | ${t.title.slice(0, 60)}`,
              ),
            ].join("\n"),
          wrap,
        );
      }
      case "ops":
        return new Response(
          `${capability.runtime
            .listOperations(capability.name)
            .map((o) => {
              const schema = capability.runtime.getOperationInputSchema(capability.name, o.operation);
              const names = Object.keys((schema?.["properties"] as Json | undefined) ?? {});
              return `${o.operation}(${names.join(", ")}) — ${o.description}`;
            })
            .join("\n")}\n`,
        );
      case "timing": {
        const last = Number(url.searchParams.get("last") ?? "");
        const site = url.searchParams.get("site") ?? undefined;
        const rows = selectTimingRows(await readTimingRows(), { last: Number.isFinite(last) && last > 0 ? last : undefined, site });
        const out = url.searchParams.get("json") === "1" ? rows.map((r) => JSON.stringify(r)).join("\n") : summarizeTiming(rows);
        return new Response(`${escapeControls(out)}\n`);
      }
      case "status": {
        const status = await invoke("get_browser_status");
        return json(
          status.ok ? { ok: true, data: { running: true, pid: process.pid, version, build, ...(status.data as Json) } } : status,
        );
      }
      case "stop":
        setTimeout(stop, 10);
        return json({ ok: true, data: { running: false } });
      default:
        return json(failure("OPERATION_NOT_FOUND", `unknown daemon route: /${route}`));
    }
  }
}

const EXTENSION_ROUTE_RE = /^\/extension\/(status|browsers|diagnostics)$/;

/** `?wait=<ms>` on `/extension/status`: how long the relay waits for a first connection (max 60 s). */
export function extensionWaitMs(url: URL): number | undefined {
  const raw = url.searchParams.get("wait");
  if (raw === null || raw.trim() === "") return undefined;
  const ms = Number(raw);
  if (!Number.isFinite(ms)) return undefined;
  return Math.min(Math.max(0, Math.trunc(ms)), 60_000);
}

/** Match `GET /extension/(status|browsers|diagnostics)` before shared page parsing. */
export async function dispatchExtensionRequest(
  request: Request,
  url: URL,
  backend: Parameters<typeof extensionStatusReport>[0],
  order: string[],
  tokenFile?: string,
  orderSource: ReturnType<typeof backendOrderSource> = backendOrderSource(),
): Promise<Response | undefined> {
  if (url.pathname !== "/extension" && !url.pathname.startsWith("/extension/")) return undefined;
  const matched = EXTENSION_ROUTE_RE.exec(url.pathname);
  if (!matched) {
    return new Response(
      `${JSON.stringify(failure("OPERATION_NOT_FOUND", `unknown daemon route: ${escapeControls(url.pathname)}`))}\n`,
      { status: 404 },
    );
  }
  if (request.method !== "GET") {
    return new Response(
      `${JSON.stringify(failure("INPUT_INVALID", `method ${escapeControls(request.method)} not allowed for ${url.pathname}; use GET`))}\n`,
      { status: 405, headers: { allow: "GET" } },
    );
  }
  return handleExtensionRoute(matched[1]!, backend, order, tokenFile, orderSource, extensionWaitMs(url));
}

/** `GET /extension/<sub>`: the wrapper's `extension status|browsers|diagnostics`. */
export async function handleExtensionRoute(
  sub: string,
  backend: Parameters<typeof extensionStatusReport>[0],
  order: string[],
  tokenFile?: string,
  orderInfo?: Parameters<typeof extensionStatusReport>[4],
  waitMs = 2000,
): Promise<Response> {
  const reply = (result: InvokeResult) =>
    new Response(`${JSON.stringify(result)}\n`, { status: result.ok ? 200 : 400 });
  try {
    switch (sub) {
      case "status":
        return reply({ ok: true, data: await extensionStatusReport(backend, order, tokenFile, waitMs, orderInfo) } as InvokeResult);
      case "diagnostics":
        return reply({ ok: true, data: await extensionDiagnosticsReport(backend, order, { tokenFile }) } as InvokeResult);
      case "browsers": {
        const rows = await extensionBrowsersReport(backend, order);
        const lines = rows.map((b) => {
          const name = b.profileName ? ` ${escapeControls(JSON.stringify(b.profileName))}` : "";
          return `${b.slug} ${b.brand} ${escapeControls(b.browser)} v${escapeControls(b.extensionVersion)}${name}`;
        });
        return new Response(`${lines.length > 0 ? lines.join("\n") : "(no browsers connected)"}\n`);
      }
      default:
        return reply(failure("INPUT_INVALID", `unknown extension subcommand: ${sub}`));
    }
  } catch (error) {
    const message = (error as Error).message;
    const code = /^([A-Z_]+):\s/.exec(message)?.[1] ?? "EXECUTION_FAILED";
    return reply(failure(code, escapeControls(message.replace(/^[A-Z_]+:\s*/, ""))));
  }
}
