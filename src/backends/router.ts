/**
 * Routes each operation to a backend. The order comes from, first match wins:
 * 1. the daemon's own one-line `backends` file in its daemon dir (written by `extension disable`,
 *    removed by `extension enable`),
 * 2. `BROWSER_CONTROL_BACKENDS` (per-request from the wrapper's `x-bc-backends` header, else the
 *    daemon's own environment),
 * 3. the one-line file `~/.config/browser-control/backends` (for example `extension,cdp`).
 * Files are read on every call so the order can change without a restart. When none is set,
 * a paired extension defaults strictly to `extension` (no automatic fallback to remote debugging);
 * unpaired, the default is `cdp` (v1 behavior). Opt into CDP fallback by setting `extension,cdp`
 * in `BROWSER_CONTROL_BACKENDS` or `~/.config/browser-control/backends`.
 *
 * Rules:
 * - A target id with a backend prefix (`extension:12`) always goes to that backend. An unknown
 *   prefix or a non-DevTools unprefixed target id fails fast with `INPUT_INVALID` instead of
 *   triggering CDP.
 * - Explicit CDP requests (`connect_browser` / `start <browser>`, a 32-hex/UUID DevTools targetId,
 *   or `select_target` of a DevTools target) always run on `cdp`, even when the order is
 *   `extension`. After an explicit start or select, untargeted calls stay on CDP and
 *   `list_targets` includes CDP targets until `clear_target` or `nav --browser <slug>`.
 * - Otherwise backends are tried in order. Fallback to `cdp` happens only when the effective order
 *   lists `cdp`. Every such fallback is reported once per command as
 *   `# used remote debugging: <cause> (Chrome may ask you to Allow)`; it is never silent.
 * - An explicit or default `extension`-only order refuses (`RESTRICTED_PAGE`, `BackendUnavailable`,
 *   unhandled ops, and browser-level ops) with `EXTENSION_ONLY` and never touches CDP.
 * - Retired backend names (`browse`) are dropped quietly; an order left empty uses the default.
 * - While a backend tab is selected, tab operations that backend can't run fail with a clear
 *   message instead of silently acting on a different (CDP) tab.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OperationHandler } from "@agent-software/core";
import { isBrowserLevelMethod } from "../session";
import { BackendUnavailable, prefixOf, type Backend, type OpInput } from "./types";

export const CDP = "cdp";
const EXTENSION = "extension";
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const DEVTOOLS_TARGET_ID_RE = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
/** Backends that no longer exist. Old backends files may still name them. */
const RETIRED_BACKENDS = new Set(["browse"]);

/** True when `value` has the shape of a Chromium DevTools targetId (32-hex GUID or UUID). */
export function isDevToolsTargetId(value: unknown): value is string {
  return typeof value === "string" && DEVTOOLS_TARGET_ID_RE.test(value.trim());
}

export const EXTENSION_ONLY_HINT =
  "Extension-only is the default when paired so Chrome does not ask to Allow remote debugging. Opt into remote debugging (cdp) with BROWSER_CONTROL_BACKENDS=extension,cdp, ~/.config/browser-control/backends, `extension disable`, or `start <browser>`.";

/** The one line a command prints when the extension couldn't do the work and cdp did. */
export function fallbackNoticeLine(cause: string): string {
  return `# used remote debugging: ${cause} (Chrome may ask you to Allow)`;
}

/** Operations that act on one tab. */
const TAB_OPS = new Set([
  "close_target",
  "evaluate",
  "navigate",
  "capture_screenshot",
  "capture_pdf",
  "execute_cdp",
  "read_events",
  "wait_for_event",
]);

// The bundled daemon and the capability it loads each hold a copy of this module, so shared
// process-wide handles live on global symbols that both copies read.
const DAEMON_BACKENDS_FILE = Symbol.for("browser-control.daemonBackendsFile");
const REQUEST_BACKENDS = Symbol.for("browser-control.requestBackends");
const AUTO_CONNECT = Symbol.for("browser-control.autoConnect");
const FALLBACK_NOTICE = Symbol.for("browser-control.fallbackNotice");
const shared = globalThis as unknown as Record<symbol, unknown>;

/** The daemon calls this once at startup with `<daemonDir>/backends`. */
export function setDaemonBackendsFile(file: string | undefined): void {
  shared[DAEMON_BACKENDS_FILE] = file;
}

function requestBackendsStorage(): AsyncLocalStorage<string | undefined> {
  return (shared[REQUEST_BACKENDS] ??= new AsyncLocalStorage<string | undefined>()) as AsyncLocalStorage<
    string | undefined
  >;
}

/** Scope one daemon request to the caller's `BROWSER_CONTROL_BACKENDS` value (from `x-bc-backends`). */
export function withRequestBackends<T>(raw: string | undefined, fn: () => T): T {
  const trimmed = raw?.trim();
  return trimmed ? requestBackendsStorage().run(trimmed, fn) : fn();
}

type AutoConnect = { explicitTarget: boolean };
function autoConnectStorage(): AsyncLocalStorage<AutoConnect> {
  return (shared[AUTO_CONNECT] ??= new AsyncLocalStorage<AutoConnect>()) as AsyncLocalStorage<AutoConnect>;
}

/** Run an automatic reconnect so the router does not pin CDP as the explicit active route. */
/** `explicitTarget`: the failed request named a DevTools targetId, so reconnecting is asked for. */
export function withAutoConnect<T>(fn: () => T, explicitTarget = false): T {
  return autoConnectStorage().run({ explicitTarget }, fn);
}

type NoticeState = { cause?: string };

function noticeStorage(): AsyncLocalStorage<NoticeState> {
  return (shared[FALLBACK_NOTICE] ??= new AsyncLocalStorage<NoticeState>()) as AsyncLocalStorage<NoticeState>;
}

/** Record the first reason this command fell back from the extension to cdp. Later ones are folded in. */
function noteFallback(cause: string): void {
  const state = noticeStorage().getStore();
  if (state && state.cause === undefined) state.cause = cause;
}

/**
 * Run one command and return its value plus the single `# used remote debugging:` line it earned.
 * Nested runs share the outermost scope, so one command prints the notice exactly once even when
 * several operations fell back. Without a fallback the notice is undefined.
 */
export async function runWithFallbackNotice<T>(fn: () => T | Promise<T>): Promise<{ value: T; notice?: string }> {
  const storage = noticeStorage();
  if (storage.getStore()) return { value: await fn() };
  const state: NoticeState = {};
  const value = await storage.run(state, fn);
  return state.cause === undefined ? { value } : { value, notice: fallbackNoticeLine(state.cause) };
}

/** A short, plain reason the extension couldn't run `op`, for the fallback notice. */
function fallbackCause(error: Error, op: string): string {
  const raw = error.message
    .replace(/^BACKEND_UNAVAILABLE:\s*extension:\s*/i, "")
    .trim()
    .replace(/\.+$/, "");
  if (/^RESTRICTED_PAGE/i.test(raw)) return "restricted page";
  if (/^extension is not connected/i.test(raw)) return "the extension is not connected";
  if (/isn't shared with Browser Control/i.test(raw)) return "the tab isn't shared with the extension";
  return raw ? `the extension can't do it: ${raw.slice(0, 120)}` : `the extension can't run ${op}`;
}

/** The cause for an operation the extension has no handler for. */
function unhandledCause(op: string, input: OpInput): string {
  const method = input["method"];
  if (op === "execute_cdp" && typeof method === "string" && isBrowserLevelMethod(method)) {
    return `the extension can't run browser-level CDP (${method})`;
  }
  return `the extension can't run ${op}`;
}

function readOneLine(file: string): string {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

export type RelayTokenRead = { token: string } | { state: "missing" | "bad" };

export function configFilePath(name: string): string {
  const config = process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config");
  return join(config, "browser-control", name);
}

export function defaultTokenFilePath(): string {
  return configFilePath("extension-relay.json");
}

/** Read and validate a private (0600, owned by us) relay token file holding a 64-hex token. */
export function readPrivateTokenSync(tokenFile: string = defaultTokenFilePath()): RelayTokenRead {
  let info;
  try {
    info = statSync(tokenFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    return { state: "bad" };
  }
  if ((info.mode & 0o077) !== 0 || (typeof process.getuid === "function" && info.uid !== process.getuid())) {
    return { state: "bad" };
  }
  try {
    const parsed = JSON.parse(readFileSync(tokenFile, "utf8")) as { token?: unknown };
    if (typeof parsed.token === "string" && HEX_64_RE.test(parsed.token)) {
      return { token: parsed.token.toLowerCase() };
    }
  } catch {
    /* unreadable or not JSON */
  }
  return { state: "bad" };
}

/** Which of the precedence rules supplied the backend order, and its raw value ("" for the default). */
export type BackendOrderSource = "daemon file" | "env" | "global file" | "default";

export function backendOrderSource(): { source: BackendOrderSource; value: string } {
  const daemonBackendsFile = shared[DAEMON_BACKENDS_FILE] as string | undefined;
  const daemonRaw = daemonBackendsFile ? readOneLine(daemonBackendsFile) : "";
  if (daemonRaw) return { source: "daemon file", value: daemonRaw };
  const reqEnvRaw = requestBackendsStorage().getStore()?.trim() ?? "";
  if (reqEnvRaw) return { source: "env", value: reqEnvRaw };
  const envRaw = process.env["BROWSER_CONTROL_BACKENDS"]?.trim() ?? "";
  if (envRaw) return { source: "env", value: envRaw };
  const globalRaw = readOneLine(configFilePath("backends"));
  if (globalRaw) return { source: "global file", value: globalRaw };
  return { source: "default", value: "" };
}

function parseOrder(raw: string): string[] {
  const names = raw
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && !RETIRED_BACKENDS.has(s));
  return [...new Set(names)];
}

export function backendOrder(source: { value: string } = backendOrderSource()): string[] {
  const names = parseOrder(source.value);
  if (names.length > 0) return names;
  // When paired, default strictly to the extension so Chrome never prompts for remote debugging.
  return parseOrder("token" in readPrivateTokenSync() ? EXTENSION : CDP);
}

/** True when `error` is a `BackendUnavailable` (even across bundled module instances). */
export function isBackendUnavailable(error: unknown): error is Error {
  return error instanceof BackendUnavailable || (error instanceof Error && error.name === "BackendUnavailable");
}

/** True when `extension` is enabled without `cdp` in the effective backend order. */
export function isExtensionOnlyOrder(order: string[] = backendOrder()): boolean {
  return order.includes(EXTENSION) && !order.includes(CDP);
}

/** Format a stable `EXTENSION_ONLY:` refusal keeping the backend's reason plus the CDP opt-in. */
export function extensionOnlyMessage(reason: string | Error): string {
  const raw = (reason instanceof Error ? reason.message : reason)
    .replace(/^BACKEND_UNAVAILABLE:\s*extension:\s*/i, "")
    .trim()
    .replace(/\.+$/, "");
  return `EXTENSION_ONLY: ${raw || "the extension can't handle this request"}. ${EXTENSION_ONLY_HINT}`;
}

function unhandledExtensionReason(op: string, input: OpInput, tabSelected: boolean): string {
  if (op === "execute_cdp" && typeof input["method"] === "string" && isBrowserLevelMethod(input["method"])) {
    return `browser-level CDP method "${input["method"]}" can't run on the extension`;
  }
  if (TAB_OPS.has(op) && input["targetId"] === undefined && !tabSelected) {
    return "no extension tab is selected; run nav <url> or pass an extension: targetId from tabs";
  }
  return `${op} isn't handled by the extension`;
}

export function route(
  cdpOps: Record<string, OperationHandler>,
  backends: Backend[],
  order: () => string[] = backendOrder,
): Record<string, OperationHandler> {
  let active: string | undefined;
  let cdpUsed = false;
  const byName = new Map(backends.map((b) => [b.name, b]));
  const enabled = () => order().filter((n) => n === CDP || byName.has(n));

  async function invokeNamed(backend: Backend, op: string, input: OpInput, wrapExtensionOnly: boolean): Promise<unknown> {
    try {
      const result = await backend.invoke(op, input);
      active = backend.name;
      return result;
    } catch (error) {
      if (wrapExtensionOnly && isBackendUnavailable(error)) throw new Error(extensionOnlyMessage(error));
      throw error;
    }
  }

  const extensionTabSelected = () => active === EXTENSION && (byName.get(EXTENSION)?.hasActive?.() ?? true);

  async function runOp(op: string, input: OpInput): Promise<unknown> {
    const orderNow = enabled();
    const extensionOnly = isExtensionOnlyOrder(orderNow);
    // A backend removed from the order (`extension disable`) no longer owns untargeted calls.
    // An explicit CDP route (`start <browser>` / `select_target`) persists until cleared or switched.
    if (active !== undefined && active !== CDP && !orderNow.includes(active)) active = undefined;

    // `nav --browser <slug>` names an extension browser, whatever the backend order or target.
    if (op === "navigate" && typeof input["browser"] === "string") {
      const ext = orderNow.includes(EXTENSION) ? byName.get(EXTENSION) : undefined;
      if (!ext) throw new Error("INPUT_INVALID: --browser needs the extension backend enabled");
      return invokeNamed(ext, op, input, extensionOnly);
    }

    const prefix = prefixOf(input["targetId"]);
    if (prefix !== undefined && byName.has(prefix) && !orderNow.includes(prefix)) {
      throw new Error(
        prefix === EXTENSION
          ? "INPUT_INVALID: the extension backend is disabled; run: extension enable"
          : `INPUT_INVALID: the ${prefix} backend is disabled`,
      );
    }
    const named = prefix !== undefined ? byName.get(prefix) : undefined;
    if (named) {
      if (!named.handles(op, input, active === named.name)) {
        if (named.name === EXTENSION && extensionOnly) {
          throw new Error(extensionOnlyMessage(unhandledExtensionReason(op, input, extensionTabSelected())));
        }
        throw new Error(`INPUT_INVALID: ${op} isn't available on ${named.name} tabs; use a DevTools tab for it`);
      }
      return invokeNamed(named, op, input, named.name === EXTENSION && extensionOnly);
    }

    // Explicit CDP by name works even when the effective order is `extension` alone:
    // - `connect_browser` (`start [browser|port]`),
    // - a 32-hex/UUID DevTools targetId (`select_target` or any targeted op),
    // - untargeted calls while an explicit CDP route is active (`active === CDP`).
    // Any non-DevTools string in `targetId` (e.g. a swapped ref `e14`, bare tab number, browser
    // slug, or unknown prefix like `f2:e5`) fails fast with INPUT_INVALID instead of waking CDP.
    const rawTargetId =
      typeof input["targetId"] === "string" && input["targetId"].trim() !== "" ? input["targetId"].trim() : undefined;
    const extensionEnabled = orderNow.includes(EXTENSION);
    if (rawTargetId !== undefined && prefix !== undefined) {
      throw new Error(
        `INPUT_INVALID: "${rawTargetId}" is not a valid targetId (unknown prefix "${prefix}:"; expected extension:<tabId> or a 32-hex DevTools targetId)`,
      );
    }
    if (rawTargetId !== undefined && prefix === undefined && extensionEnabled && !isDevToolsTargetId(rawTargetId)) {
      throw new Error(
        `INPUT_INVALID: "${rawTargetId}" is not a valid targetId (expected extension:<tabId> or a 32-hex DevTools targetId; pass [targetId] last or use --match <text> / --browser <slug>)`,
      );
    }
    const explicitCdpTarget =
      rawTargetId !== undefined && prefix === undefined && (!extensionEnabled || isDevToolsTargetId(rawTargetId));
    const explicitCdp =
      op === "connect_browser" ||
      explicitCdpTarget ||
      (active === CDP && input["targetId"] === undefined && input["browser"] === undefined);

    if (explicitCdp) {
      const auto = autoConnectStorage().getStore();
      // An automatic reconnect is CDP only by request: an active CDP route or a named DevTools tab.
      if (op === "connect_browser" && auto && extensionOnly && active !== CDP && !auto.explicitTarget) {
        throw new Error(extensionOnlyMessage("the daemon would reconnect over CDP, but the order is extension only"));
      }
      const handler = cdpOps[op];
      if (!handler) throw new Error(`OPERATION_NOT_FOUND: ${op}`);
      const result = await handler(input);
      cdpUsed = true;
      if ((op === "connect_browser" && !autoConnectStorage().getStore()) || op === "select_target") active = CDP;
      if (op === "disconnect_browser") active = undefined;
      return result;
    }

    if (extensionOnly) {
      if (op === "select_target" && !rawTargetId) throw new Error("INPUT_INVALID: targetId is required");
      if (op === "navigate" && (typeof input["url"] !== "string" || input["url"] === "")) {
        throw new Error("INPUT_INVALID: url is required");
      }
      if (op === "execute_cdp" && (typeof input["method"] !== "string" || input["method"] === "")) {
        throw new Error("INPUT_INVALID: method is required");
      }
    }

    const skipped: Error[] = [];
    let extensionCause: string | undefined;
    for (let i = 0; i < orderNow.length; i++) {
      const name = orderNow[i]!;
      if (name === CDP) {
        const activeBackend = active && active !== CDP ? active : undefined;
        const method = input["method"];
        const browserLevel = op === "execute_cdp" && typeof method === "string" && isBrowserLevelMethod(method);
        if (activeBackend && TAB_OPS.has(op) && input["targetId"] === undefined && !browserLevel) {
          throw new Error(
            `INPUT_INVALID: ${op} isn't available on ${activeBackend} tabs; pass a DevTools targetId or select one first`,
          );
        }
        const handler = cdpOps[op];
        if (!handler) break;
        // The extension was tried first and couldn't do it: say so on this command's output.
        if (extensionCause !== undefined) noteFallback(extensionCause);
        const result = await handler(input);
        cdpUsed = true;
        if (op === "select_target") active = CDP;
        return result;
      }
      const backend = byName.get(name)!;
      if (!backend.handles(op, input, active === name)) {
        if (name === EXTENSION) extensionCause ??= unhandledCause(op, input);
        continue;
      }
      try {
        const result = await backend.invoke(op, input);
        if (op === "select_target" || op === "navigate") active = name;
        return result;
      } catch (error) {
        // A named browser that is offline is an error, never a reason to use another tab.
        if (!isBackendUnavailable(error) || input["browser"] !== undefined) throw error;
        if (name === EXTENSION) extensionCause ??= fallbackCause(error, op);
        skipped.push(error);
        if (active === name && i < orderNow.length - 1) active = undefined;
      }
    }
    if (extensionOnly) {
      throw new Error(extensionOnlyMessage(skipped[0] ?? unhandledExtensionReason(op, input, extensionTabSelected())));
    }
    const detail = skipped.length > 0 ? ` (${skipped.map((e) => e.message).join("; ")})` : "";
    throw new Error(`BACKEND_UNAVAILABLE: no enabled backend can run ${op}${detail}`);
  }

  const ops: Record<string, OperationHandler> = {};
  for (const op of Object.keys(cdpOps)) ops[op] = (input) => runOp(op, input);

  ops["clear_target"] = async (input) => {
    for (const b of backends) b.clearActive();
    active = undefined;
    if (enabled().includes(CDP) || cdpUsed) {
      return cdpOps["clear_target"]!(input);
    }
    return { activeTargetId: null, activeSessionId: null };
  };

  ops["list_targets"] = async (input) => {
    const orderNow = enabled();
    const extensionOnly = isExtensionOnlyOrder(orderNow);
    const includeCdp = orderNow.includes(CDP) || active === CDP;
    const names = includeCdp && !orderNow.includes(CDP) ? [...orderNow, CDP] : orderNow;
    const targets: unknown[] = [];
    const errors: string[] = [];
    let extensionError: Error | undefined;
    for (const name of names) {
      try {
        if (name === CDP) {
          const r = (await cdpOps["list_targets"]!(input)) as { targets: unknown[] };
          cdpUsed = true;
          targets.push(...r.targets);
        } else {
          targets.push(...(await byName.get(name)!.listTargets()));
        }
      } catch (error) {
        // Rethrow when CDP is alone or is the active route (so daemon auto-reconnect still fires).
        if (name === CDP && (names.length === 1 || active === CDP)) throw error;
        if (name === EXTENSION) extensionError = error as Error;
        errors.push(`${name}: ${(error as Error).message}`);
      }
    }
    if (extensionOnly && !includeCdp && targets.length === 0 && extensionError) {
      if (isBackendUnavailable(extensionError)) throw new Error(extensionOnlyMessage(extensionError));
      throw extensionError;
    }
    return errors.length > 0 ? { targets, errors } : { targets };
  };

  ops["get_browser_status"] = async (input) => {
    const orderNow = enabled();
    if (orderNow.length === 1 && orderNow[0] === CDP) {
      return cdpOps["get_browser_status"]!(input);
    }
    const base =
      orderNow.includes(CDP) || cdpUsed || active === CDP
        ? ((await cdpOps["get_browser_status"]!(input)) as Record<string, unknown>)
        : { connected: false, activeTargetId: null };
    const extra: Record<string, unknown> = {};
    for (const name of orderNow) {
      if (name !== CDP) extra[name] = await byName.get(name)!.status();
    }
    const source = backendOrderSource();
    const orderLabel = `${orderNow.join(",")} (${source.source})`;
    return { ...base, backends: { order: orderNow, orderSource: source.source, orderLabel, active: active ?? null, ...extra } };
  };

  return ops;
}
