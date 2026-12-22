// Browser Control Companion — MV3 background service worker.
// Two-tier local-only relay (127.0.0.1, ports 49222-49229):
//   1. Silent tier (no yellow banner): chrome.tabs + chrome.scripting (ISOLATED world) for __bc reads.
//   2. Full CDP tier (on-demand): chrome.debugger per tab, auto-detached after 30s idle.

import { createDebuggerHub, tabNotSharedMessage } from "./lib/debugger-hub.js";
import { createFrameDecoder, encodeMessage, TRANSPORT_MAX_PAYLOAD_BYTES, utf8ByteLength } from "./lib/frames.js";
import {
  PROTOCOL_VERSION,
  detectBrowserBrand,
  extProofMessage,
  getOrCreateProfileId,
  hmacHex,
  isValidNonceHex,
  randomNonceHex,
  relayProofMessage,
  verifyHmacHex,
} from "./lib/pairing.js";
import { dottedIcon } from "./lib/icon-dot.js";
import { autoApprovals, blockedByApprovalCard, createPacingClient, isApprovalCardSender, isPopupSender } from "./lib/pacing.js";
import { createSessionTabs, validSessionKey } from "./lib/session-tabs.js";
import { DEFAULT_SETTINGS, SETTINGS_KEYS, normalizeSettings } from "./lib/settings.js";
import { closeFault, firstAgentTab, statusNotice } from "./lib/status-notice.js";
import { createTabBusy } from "./lib/tab-busy.js";
import { createTabCleanup } from "./lib/tab-cleanup.js";
import { armLeaveDialogs, assertMayLeaveUnsaved, probeUnsaved } from "./lib/unsaved-guard.js";
import { createWindowGroups, normalizeNavigateUrl } from "./lib/window-groups.js";

const DEFAULT_PORT = 49222;
const PORT_RANGE_START = 49222;
const PORT_RANGE_END = 49229;
const VERSION_PROBE_TIMEOUT_MS = 800;
const DEBUGGER_IDLE_MS = 30_000;
const KEEPALIVE_MS = 20_000;
const PAGE_HELPERS_FILE = "page-helpers.js";
const PAGE_HELPERS_VERSION = 16;
const OVERLAY_FILE = "content-overlay.js";
const HANDOFF_NOTIF_PREFIX = "bc-handoff-";
const HANDOFFS_STORAGE_KEY = "bcHandoffs";
const HANDOFF_ICON_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg==";

const BACKOFF_MIN_MS = 1_000;
const BACKOFF_IDLE_CAP_MS = 15_000;
const WAITING = "Waiting for relay";

let config = { port: DEFAULT_PORT, token: "", mode: "all" }; // mode: "all" | "lent"
let settings = { ...DEFAULT_SETTINGS };
let lastError = "";
let fault = ""; // "" | "auth" | "version", see lib/status-notice.js
let configLoaded = false;
const lentTabs = new Set();
const agentTabs = new Set();
const handoffTabs = new Map(); // tabId -> { handoffId, message, origin, notifId }
const preArmedLeave = new Map(); // tabId -> unsubscribe, armed by the daemon before its pacing stamp
const tabBusy = createTabBusy();
const connections = new Map(); // port -> { port, ws, state, extNonce, instanceId, keepaliveTimer, touchedTabs }

let scanTimer = null;
let scanning = false;
let backoffMs = BACKOFF_MIN_MS;
let cachedProfileId = null;
let idleSweepTimer = null;

function connectedPorts() {
  const ports = [];
  for (const [port, entry] of connections) {
    if (entry.state === "ready" && entry.ws && entry.ws.readyState === WebSocket.OPEN) {
      ports.push(port);
    }
  }
  return ports.sort((a, b) => a - b);
}

function isAnyConnected() {
  return connectedPorts().length > 0;
}

function nextBackoff() {
  const ms = backoffMs;
  backoffMs = Math.min(Math.round(backoffMs * 2), BACKOFF_IDLE_CAP_MS);
  return ms;
}

function candidatePorts() {
  const ports = [];
  for (let p = PORT_RANGE_START; p <= PORT_RANGE_END; p++) ports.push(p);
  if (
    Number.isInteger(config.port) &&
    config.port > 0 &&
    config.port <= 65535 &&
    !ports.includes(config.port)
  ) {
    ports.unshift(config.port);
  }
  return ports;
}

// A missing relay is normal. Chrome lists every refused WebSocket on chrome://extensions,
// so probe /version with a caught fetch first and open a WebSocket only when app === "browser-control".
async function probeVersion(port) {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/version`, {
      cache: "no-store",
      signal: AbortSignal.timeout(VERSION_PROBE_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (data && data.app === "browser-control") return data;
    return null;
  } catch {
    return null;
  }
}

function isBlockedCdp(method) {
  return method === "Browser.close" || /^[A-Za-z0-9_]+\.crash/i.test(String(method || ""));
}

function scheduleIdleSweepTimer() {
  if (idleSweepTimer) {
    clearInterval(idleSweepTimer);
    idleSweepTimer = null;
  }
  // Normal multi-minute intervals are handled by the 30 s chrome.alarms wakeup; sub-minute
  // timeouts (used by automated tests) also get an in-worker interval so sweeps fire promptly.
  if (settings.idleCleanupMinutes > 0 && settings.idleCleanupMinutes < 1) {
    const intervalMs = Math.max(250, Math.round((settings.idleCleanupMinutes * 60_000) / 2));
    idleSweepTimer = setInterval(() => {
      tabCleanup.runIdleSweep().catch(() => {});
    }, intervalMs);
  }
}

async function loadConfig() {
  const stored = await chrome.storage.local.get(["port", "token", "mode", ...SETTINGS_KEYS]);
  let fileCfg = null;
  try {
    const resp = await fetch(chrome.runtime.getURL("pairing.json"));
    if (resp.ok) fileCfg = await resp.json();
  } catch {
    /* Store build or setup not yet run */
  }
  // pairing.json wins: `extension setup` rewrites it, so a rotated token must beat a stale stored one.
  config = {
    port: Number(fileCfg?.port || stored.port || DEFAULT_PORT),
    token: String(fileCfg?.token || stored.token || "").trim(),
    mode: stored.mode === "lent" ? "lent" : "all",
  };
  settings = normalizeSettings(stored);
  configLoaded = true;
  scheduleIdleSweepTimer();
  return config;
}

// CDP sessionId for a cross-origin (OOPIF) child frame, or undefined for the main frame and
// same-process frames, which share the tab's own debugger session.
async function frameSessionFor(tabId, frameId) {
  await restoreReady;
  return debuggerHub.sessionForFrame(
    tabId,
    frameId,
    (id, fid) => chrome.webNavigation.getFrame({ tabId: id, frameId: fid }),
    (ids, fid) => probeFrameSession(tabId, fid, ids),
  );
}

// Same-URL sibling OOPIFs: stamp the extension frame's document, then ask each child session which one has it.
async function probeFrameSession(tabId, frameId, sessionIds) {
  assertTabAllowed(tabId);
  const tok = `bc-frame-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const stamp = (value) =>
    chrome.scripting.executeScript({
      target: scriptTarget(tabId, frameId),
      world: "ISOLATED",
      func: (v) => {
        const root = document.documentElement;
        if (!root) return;
        if (v) root.setAttribute("data-bc-frame", v);
        else root.removeAttribute("data-bc-frame");
      },
      args: [value],
    });
  await stamp(tok);
  try {
    for (const sessionId of sessionIds) {
      const res = await debuggerHub
        .sendCommand(
          tabId,
          "Runtime.evaluate",
          { expression: 'document.documentElement?.getAttribute("data-bc-frame")', returnByValue: true },
          { sessionId },
        )
        .catch(() => null);
      if (res?.result?.value === tok) return sessionId;
    }
    return undefined;
  } finally {
    await stamp("").catch(() => {});
  }
}

function scriptTarget(tabId, frameId) {
  return typeof frameId === "number" ? { tabId, frameIds: [frameId] } : { tabId };
}

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`EXECUTION_FAILED: ${what} got no answer in ${ms} ms (a JavaScript dialog may be blocking the page)`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function scriptingError(err, tabId) {
  const text = String(err?.message || err);
  if (text.startsWith("DIALOG_OPEN:")) {
    return err instanceof Error ? err : new Error(text);
  }
  if (/cannot access|cannot be scripted|extensions gallery|chrome:\/\/|error page/i.test(text)) {
    return new Error(`RESTRICTED_PAGE: the extension cannot run on tab ${tabId} (${text}); use a DevTools (cdp) tab for it`);
  }
  return err instanceof Error ? err : new Error(text);
}

function tabAllowed(tabId) {
  if (config.mode === "all") return true;
  return lentTabs.has(tabId) || agentTabs.has(tabId);
}

function broadcastEventToTouched(tabId, payload) {
  for (const conn of connections.values()) {
    if (conn.state === "ready" && conn.touchedTabs.has(tabId)) {
      sendJsonTo(conn, payload);
    }
  }
}

const ACTION_ICONS = {
  off: { 16: "icons/state-off-16.png", 32: "icons/state-off-32.png" },
  on: { 16: "icons/icon-16.png", 32: "icons/icon-32.png" },
  attached: { 16: "icons/state-attached-16.png", 32: "icons/state-attached-32.png" },
  handoff: { 16: "icons/state-handoff-16.png", 32: "icons/state-handoff-32.png" },
};
let actionState = "";
let approvalsPending = 0;
const dottedIcons = new Map(); // state -> Promise<{size: ImageData}>

function approvalDot() {
  return approvalsPending > 0 && isAnyConnected();
}

function currentActionState() {
  if (handoffTabs.size > 0) return "handoff";
  if (debuggerHub.size() > 0) return "attached";
  return isAnyConnected() ? "on" : "off";
}

function currentNotice() {
  if (!configLoaded) return { kind: "none" };
  return statusNotice({ connected: isAnyConnected(), hasToken: Boolean(config.token), fault });
}

function actionTitle(state, notice) {
  if (state === "handoff") return "Browser Control: your turn";
  if (notice.kind === "fault") return `Browser Control: ${notice.text}`;
  if (approvalDot()) return "Browser Control: approval needed";
  if (state === "attached") {
    const attached = debuggerHub.size();
    return `Browser Control: debugger on ${attached} tab${attached === 1 ? "" : "s"}`;
  }
  return state === "on" ? "Browser Control (connected)" : "Browser Control";
}

function updateBadge() {
  const state = currentActionState();
  const notice = currentNotice();
  try {
    chrome.action.setTitle?.({ title: actionTitle(state, notice) })?.catch?.(() => {});
  } catch {
    /* ignore */
  }
  const dot = approvalDot();
  const key = dot ? `${state}:dot` : state;
  if (key === actionState) return;
  actionState = key;
  const reset = () => {
    if (actionState === key) actionState = "";
  };
  try {
    if (!dot) {
      chrome.action.setIcon?.({ path: ACTION_ICONS[state] })?.catch?.(reset);
      return;
    }
    if (!dottedIcons.has(state)) dottedIcons.set(state, dottedIcon(ACTION_ICONS[state]));
    dottedIcons
      .get(state)
      .then((imageData) => (actionState === key ? chrome.action.setIcon({ imageData }) : undefined))
      .catch(() => {
        dottedIcons.delete(state);
        reset();
      });
  } catch {
    reset();
  }
}

async function ensureOverlayInjected(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    files: [OVERLAY_FILE],
  });
}

async function evictForeignFramesOnTab(tabId) {
  if (handoffTabs.has(tabId)) return { ok: true, removed: 0 };
  try {
    await ensureOverlayInjected(tabId);
    // A handoff may have started during the injection.
    if (handoffTabs.has(tabId)) return { ok: true, removed: 0 };
    const res = await chrome.tabs.sendMessage(tabId, { type: "bc:evict-foreign-frames" });
    return res || { ok: true, removed: 0 };
  } catch {
    return { ok: false, removed: 0 };
  }
}

const debuggerHub = createDebuggerHub({
  chrome,
  idleMs: DEBUGGER_IDLE_MS,
  enablePageOnAttach: true,
  isTabAllowed: tabAllowed,
  isTabInHandoff: (tabId) => handoffTabs.has(tabId),
  evictForeignFrames: evictForeignFramesOnTab,
  onEvent: (payload) => {
    broadcastEventToTouched(payload.tabId, payload);
  },
  onBadgeChange: updateBadge,
});

const restoreReady = debuggerHub.restoreAttachedTabs().catch(() => ({ restored: [], skipped: [] }));

const windowGroups = createWindowGroups({
  chrome,
  getSettings: () => settings,
  isAgentTab: (tabId) => agentTabs.has(tabId),
  isTabInHandoff: (tabId) => handoffTabs.has(tabId),
  stateReady: () => tabSetsReady,
  onUserClaimTab: async (tabId) => {
    sessionTabs.forget(tabId).catch(() => {});
    if (agentTabs.delete(tabId)) {
      await saveTabSets().catch(() => {});
    }
    await tabCleanup.release(tabId);
  },
  onAdoptPopup: async ({ openerTabId, tabId }) => {
    agentTabs.add(tabId);
    tabCleanup.touchTab(tabId);
    // No durable fingerprint sync here: adoption grants session ownership above, and the
    // durable record follows through the tabs.onUpdated sync once adoption/grouping updates
    // land, mirroring the session grant instead of conferring it from the callback itself.
    await saveTabSets().catch(() => {});
    await tabCleanup.protect(tabId);
    for (const conn of connections.values()) {
      if (conn.touchedTabs.has(openerTabId)) {
        conn.touchedTabs.add(tabId);
      }
    }
  },
  onUserEditGroup: async (patch) => {
    settings = normalizeSettings({ ...settings, ...patch });
    await chrome.storage.local.set({ groupName: settings.groupName, groupColor: settings.groupColor });
  },
  onPopupAdoptedEvent: ({ openerTabId, tabId, url }) => {
    broadcastEventToTouched(openerTabId, {
      type: "event",
      tabId,
      method: "bc.popupAdopted",
      params: { openerTabId, tabId, url },
    });
  },
});

const tabCleanup = createTabCleanup({
  chrome,
  agentTabs,
  lentTabs,
  getSettings: () => settings,
  isTabInHandoff: (tabId) => handoffTabs.has(tabId),
  isTabBusy: (tabId) => tabBusy.isBusy(tabId),
  beforeUngroup: (tabId) => windowGroups.beginInternalGroupOp(tabId),
  afterUngroup: (tabId) => windowGroups.endInternalGroupOp(tabId),
  onCloseTab: (tabId, opts) => closeTabInternal(tabId, opts),
  onPurgeTab: (tabId, { wasAgent, wasLent }) => {
    if (wasAgent || wasLent) saveTabSets().catch(() => {});
    const prevHandoff = handoffTabs.get(tabId);
    clearHandoffExpiry(prevHandoff);
    handoffTabs.delete(tabId);
    persistHandoffs().catch(() => {});
    if (prevHandoff?.notifId) {
      chrome.notifications?.clear?.(prevHandoff.notifId)?.catch?.(() => {});
    }
    debuggerHub.forgetTab(tabId);
    windowGroups.handleTabRemoved(tabId);
    sessionTabs.forget(tabId).catch(() => {});
    for (const conn of connections.values()) {
      conn.touchedTabs.delete(tabId);
    }
    updateBadge();
  },
});

const sessionTabs = createSessionTabs({
  chrome,
  isAgentTab: (tabId) => agentTabs.has(tabId),
  isTabInHandoff: (tabId) => handoffTabs.has(tabId),
  isTabBusy: (tabId) => tabBusy.isBusy(tabId),
});

// Tab ids are reused after a browser restart, so lent tab sets and idle metadata live in session storage. Agent
// tabs additionally carry a durable fingerprint record in local storage (tab-cleanup.js): ownership survives an
// extension reload, but a restored record is trusted only when the live tab still matches it exactly.
const tabSetsReady = tabCleanup.stateReady;

function saveTabSets() {
  return tabCleanup.persistState();
}

windowGroups.seedActiveTabs().catch(() => {});
restoreHandoffs().catch(() => {});

async function closeTabInternal(tabId, { onlyIf, leave = false } = {}) {
  if (onlyIf && !onlyIf()) return { closed: false };
  // Probe before any detach: detaching first would leave a headed "Leave site?" box
  // as the only thing deciding a background tab's fate.
  try {
    await assertMayLeaveUnsaved(chrome, {
      tabId,
      leave,
      action: "close",
      isAgentTab: (id) => agentTabs.has(id),
      hub: debuggerHub,
    });
  } catch (err) {
    if (err?.code === "UNSAVED_WORK" || err?.code === "REFUSED") return { closed: false, unsaved: true, error: err.message };
    throw err;
  }
  if (onlyIf && !onlyIf()) return { closed: false };
  let releaseLeave = null;
  if (leave) {
    try {
      releaseLeave = await armLeaveDialogs(debuggerHub, tabId);
    } catch (err) {
      return { closed: false, unsaved: true, error: err.message };
    }
    // Ownership can change between the probe and the close (the user claims the
    // tab): re-check at action time so a leave never discards on a fresh claim.
    if (!agentTabs.has(tabId)) {
      releaseLeave();
      await debuggerHub.detachTab(tabId).catch(() => {});
      return {
        closed: false,
        unsaved: true,
        error: `REFUSED: tab ${tabId} is no longer owned by Browser Control; refusing to close it with its unsaved work discarded.`,
      };
    }
  } else await debuggerHub.detachTab(tabId);
  try {
    // Handoff state is cleared by purge (onPurgeTab) only after a real close, so a handoff
    // that starts while the detach is pending still vetoes an idle close.
    const res = await tabCleanup.closeSafely(tabId, { onlyIf });
    if (res.closed || !onlyIf) tabCleanup.purge(tabId);
    return res;
  } finally {
    releaseLeave?.();
    if (leave) await debuggerHub.detachTab(tabId).catch(() => {});
  }
}

async function trackNewAgentTab(tabId, { keepOpen = false } = {}) {
  agentTabs.add(tabId);
  tabCleanup.touchTab(tabId);
  if (keepOpen) tabCleanup.markKeepOpen(tabId, true);
  await saveTabSets();
  await tabCleanup.protect(tabId);
  await windowGroups.addTabToAgentGroup(tabId);
  // Record the fingerprint after grouping, so it matches the tab as the user last saw it.
  await tabCleanup.syncAgentTabFingerprint(tabId).catch(() => {});
}

function originOfUrl(rawUrl) {
  try {
    return new URL(String(rawUrl || "")).origin;
  } catch {
    return String(rawUrl || "");
  }
}

function hostOfUrl(rawUrl) {
  try {
    return new URL(String(rawUrl || "")).host;
  } catch {
    return "";
  }
}

async function sendHandoffOverlay(tabId, { message, origin, handoffId, approvalHost }) {
  try {
    await ensureOverlayInjected(tabId);
    await chrome.tabs.sendMessage(tabId, {
      type: "bc:handoff-start",
      handoffId,
      message,
      origin,
      approval: approvalHost !== undefined,
    });
  } catch (err) {
    throw scriptingError(err, tabId);
  }
}

function handoffAlarmName(tabId, handoffId) {
  return `bc-handoff-expiry:${tabId}:${handoffId}`;
}

function clearHandoffExpiry(entry) {
  if (!entry) return;
  if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
  entry.expiryTimer = null;
  if (entry.alarmName) {
    try {
      const cleared = chrome.alarms?.clear?.(entry.alarmName);
      if (cleared && typeof cleared.catch === "function") cleared.catch(() => {});
    } catch {
      /* ignore */
    }
    entry.alarmName = null;
  }
}

/**
 * Bound a handoff even when the agent that asked for it is gone: a timer for the
 * common case, plus a chrome alarm so the expiry still fires if this service worker
 * was asleep when the timer would have run. Expiry goes through expireHandoff:
 * a timeout is not a completion, so it clears the entry without restoring any
 * tab, and a late Continue click afterwards finds nothing and does nothing.
 */
function scheduleHandoffExpiry(tabId, entry, timeoutMs) {
  const ms = Number(timeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) return;
  entry.deadline = Date.now() + ms;
  entry.alarmName = handoffAlarmName(tabId, entry.handoffId);
  try {
    chrome.alarms?.create?.(entry.alarmName, { delayInMinutes: ms / 60_000 });
  } catch {
    /* the timer below still bounds the handoff while the worker is awake */
  }
  entry.expiryTimer = setTimeout(() => {
    expireHandoff(tabId, entry.handoffId);
  }, ms);
}

/**
 * Handoff entries persist in session storage so a service-worker restart does not
 * lose them (the in-memory map alone did). Session storage survives worker restarts
 * within the browser session; deadlines still bound entries across browser restarts
 * because an elapsed deadline drops the entry on restore.
 */
async function persistHandoffs() {
  try {
    const out = {};
    for (const [tabId, entry] of handoffTabs) {
      out[String(tabId)] = {
        handoffId: entry.handoffId,
        message: entry.message,
        origin: entry.origin,
        notifId: entry.notifId,
        approvalHost: entry.approvalHost ?? null,
        previousTabId: entry.previousTabId ?? null,
        previousWindowId: entry.previousWindowId ?? null,
        deadline: typeof entry.deadline === "number" ? entry.deadline : null,
      };
    }
    await chrome.storage.session.set({ [HANDOFFS_STORAGE_KEY]: out });
  } catch {
    /* persistence is best-effort; the in-memory entry still bounds this worker run */
  }
}

/**
 * End a handoff because its deadline passed, without restoring any tab and without
 * broadcasting completion: nobody is waiting on it any more, and a late Continue
 * must not move the user. Returns true when the entry was current.
 */
function expireHandoff(tabId, expectedHandoffId) {
  const current = handoffTabs.get(tabId);
  if (!current || current.handoffId !== expectedHandoffId) return false;
  clearHandoffExpiry(current);
  handoffTabs.delete(tabId);
  persistHandoffs().catch(() => {});
  if (chrome.notifications?.clear && current.notifId) {
    try {
      const cleared = chrome.notifications.clear(current.notifId);
      if (cleared && typeof cleared.catch === "function") cleared.catch(() => {});
    } catch {
      /* ignore */
    }
  }
  chrome.tabs.sendMessage(tabId, { type: "bc:handoff-clear", handoffId: current.handoffId }).catch(() => {});
  updateBadge();
  return true;
}

/** Restore persisted handoffs after a worker restart; expired ones are dismissed, not revived. */
export async function restoreHandoffs() {
  let saved;
  try {
    saved = (await chrome.storage.session.get([HANDOFFS_STORAGE_KEY]))?.[HANDOFFS_STORAGE_KEY];
  } catch {
    return;
  }
  if (!saved || typeof saved !== "object") return;
  for (const [tabIdStr, raw] of Object.entries(saved)) {
    const tabId = Number(tabIdStr);
    if (!Number.isInteger(tabId) || handoffTabs.has(tabId)) continue;
    if (!raw || typeof raw.handoffId !== "string") continue;
    const deadline = typeof raw.deadline === "number" ? raw.deadline : undefined;
    if (deadline !== undefined && Date.now() > deadline) {
      chrome.tabs.sendMessage(tabId, { type: "bc:handoff-clear", handoffId: raw.handoffId }).catch(() => {});
      continue;
    }
    const entry = {
      handoffId: raw.handoffId,
      message: String(raw.message || "Complete this step in the browser, then click Continue."),
      origin: String(raw.origin || ""),
      notifId: raw.notifId,
      approvalHost: raw.approvalHost ?? undefined,
      previousTabId: raw.previousTabId ?? undefined,
      previousWindowId: raw.previousWindowId ?? undefined,
      deadline,
      expiryTimer: null,
      alarmName: null,
    };
    handoffTabs.set(tabId, entry);
    if (deadline !== undefined) scheduleHandoffExpiry(tabId, entry, deadline - Date.now());
  }
  await persistHandoffs();
  updateBadge();
}

/** With `approvalHost` the card has Approve and Deny for payment fields on that site instead of Continue. */
export async function handoffStart(tabId, rawMessage, rawHandoffId, approvalHost, handoffOpts = {}) {
  assertTabAllowed(tabId);
  if (handoffTabs.has(tabId)) {
    throw new Error(`HANDOFF_IN_PROGRESS: tab ${tabId} already has an active handoff`);
  }
  const message = String(rawMessage || "Complete this step in the browser, then click Continue.");
  const handoffId =
    typeof rawHandoffId === "string" && rawHandoffId.trim() !== ""
      ? rawHandoffId.trim()
      : crypto.randomUUID();
  const notifId = `${HANDOFF_NOTIF_PREFIX}${tabId}:${handoffId}`;
  const entry = {
    handoffId,
    message,
    origin: "",
    notifId,
    approvalHost,
    previousTabId: undefined,
    previousWindowId: undefined,
  };

  handoffTabs.set(tabId, entry);
  let expanded = false;
  try {
    const tab = await chrome.tabs.get(tabId);
    entry.origin = originOfUrl(tab?.url || "");
    if (approvalHost !== undefined && hostOfUrl(tab?.url) !== approvalHost) {
      throw new Error(`INPUT_INVALID: tab ${tabId} is not on ${approvalHost}`);
    }
    tabCleanup.touchTab(tabId);
    const previous = await windowGroups.captureActiveTabForRestore(tabId).catch(() => null);
    if (previous) {
      entry.previousTabId = previous.tabId;
      entry.previousWindowId = previous.windowId;
    }
    await windowGroups.expandGroupForTab(tabId);
    expanded = true;
    await sendHandoffOverlay(tabId, entry);
    scheduleHandoffExpiry(tabId, entry, handoffOpts?.timeoutMs);
    await persistHandoffs();
  } catch (err) {
    clearHandoffExpiry(entry);
    if (handoffTabs.get(tabId) === entry) {
      handoffTabs.delete(tabId);
    }
    if (expanded && entry.previousTabId !== undefined) {
      await windowGroups
        .restoreAfterHandoff(tabId, { tabId: entry.previousTabId, windowId: entry.previousWindowId })
        .catch(() => {});
    }
    updateBadge();
    throw err;
  }
  updateBadge();

  if (chrome.notifications?.create) {
    try {
      await chrome.notifications.create(notifId, {
        type: "basic",
        iconUrl: HANDOFF_ICON_DATA_URL,
        title: approvalHost === undefined ? "Browser Control — Your turn" : "Browser Control — Approval needed",
        message: entry.origin ? `${entry.origin}\n${message}` : message,
        ...(approvalHost === undefined ? { buttons: [{ title: "Continue" }] } : {}),
        requireInteraction: true,
      });
    } catch {
      /* notifications may be unavailable or denied in headless/test Chrome */
    }
  }

  return { ok: true, tabId, handoffId };
}

export async function handoffClear(tabId, expectedHandoffId) {
  const current = handoffTabs.get(tabId);
  if (!current) return { ok: true, tabId, cleared: false };
  if (typeof expectedHandoffId !== "string" || expectedHandoffId === "" || current.handoffId !== expectedHandoffId) {
    return { ok: true, tabId, cleared: false };
  }
  clearHandoffExpiry(current);
  handoffTabs.delete(tabId);
  await persistHandoffs();
  if (chrome.notifications?.clear && current.notifId) {
    try {
      await chrome.notifications.clear(current.notifId);
    } catch {
      /* ignore */
    }
  }
  await chrome.tabs.sendMessage(tabId, { type: "bc:handoff-clear", handoffId: current.handoffId }).catch(() => {});
  updateBadge();
  const previous =
    settings.returnToTab && current.previousTabId !== undefined
      ? { tabId: current.previousTabId, windowId: current.previousWindowId }
      : null;
  await windowGroups.restoreAfterHandoff(tabId, previous).catch(() => {});
  return { ok: true, tabId, handoffId: current.handoffId, cleared: true };
}

/** Show the Approve/Deny card. It goes away on its own if the daemon that asked is gone. */
async function approvalStart(tabId, params) {
  const host = String(params.host || "");
  if (host === "") throw new Error("INPUT_INVALID: host is required");
  if (settings.approvals === "auto") {
    assertTabAllowed(tabId);
    await pacingClient.request("approvePayment", host);
    return { ok: true, tabId, auto: true };
  }
  const ms = Math.min(Math.max(Number(params.timeoutMs) || 90_000, 1_000), 600_000);
  const started = await handoffStart(tabId, `Let the agent fill in payment details on ${host} for 10 minutes?`, params.handoffId, host, {
    timeoutMs: ms + 5_000,
  });
  return started;
}

/** A click on the Approve/Deny card. The decision takes the same paired route to the daemon as the popup's. */
async function decideApproval(msg, sender) {
  const tabId = sender?.tab?.id;
  const entry = handoffTabs.get(tabId);
  if (entry?.approvalHost === undefined || entry.handoffId !== msg.handoffId) return { ok: false, gone: true };
  if (!isApprovalCardSender(sender, entry.approvalHost)) return { ok: false, gone: true };
  const summary = await pacingClient.request(msg.approve === true ? "approvePayment" : "denyPayment", entry.approvalHost);
  if (!summary) return { ok: false };
  await handoffClear(tabId, entry.handoffId);
  return { ok: true };
}

export async function completeHandoff(tabId, expectedHandoffId) {
  const current = handoffTabs.get(tabId);
  // An approval card ends only with Approve or Deny.
  if (!current || current.approvalHost !== undefined) return { ok: true, completed: false };
  if (typeof expectedHandoffId !== "string" || expectedHandoffId === "" || current.handoffId !== expectedHandoffId) {
    return { ok: true, completed: false };
  }
  // Past the deadline the handoff is already over, even if the entry is still
  // present (worker was asleep): dismiss it without completing or moving anyone.
  if (typeof current.deadline === "number" && Date.now() > current.deadline) {
    expireHandoff(tabId, expectedHandoffId);
    return { ok: true, completed: false, expired: true };
  }
  const { handoffId } = current;
  await handoffClear(tabId, handoffId);
  broadcastEventToTouched(tabId, {
    type: "event",
    tabId,
    method: "bc.handoffDone",
    params: { tabId, handoffId },
  });
  return { ok: true, completed: true, handoffId };
}

export async function closeTab(tabId, leave = false) {
  await tabSetsReady;
  if (!Number.isInteger(tabId)) {
    throw new Error("INPUT_INVALID: tabId is required");
  }
  if (!agentTabs.has(tabId)) {
    throw new Error(`REFUSED: tab ${tabId} wasn't opened by Browser Control. Browser Control only closes tabs it opened.`);
  }
  const res = await closeTabInternal(tabId, { onlyIf: () => agentTabs.has(tabId), leave });
  if (res?.unsaved) throw new Error(res.error);
  if (res?.closed === false && !agentTabs.has(tabId)) {
    throw new Error(`REFUSED: tab ${tabId} wasn't opened by Browser Control. Browser Control only closes tabs it opened.`);
  }
  return { ok: true, closed: res?.closed !== false };
}

export async function reloadTab(tabId, leave = false, bypassCache = false) {
  assertTabAllowed(tabId);
  await assertMayLeaveUnsaved(chrome, {
    tabId,
    leave,
    action: "reload",
    isAgentTab: (id) => agentTabs.has(id),
    hub: debuggerHub,
  });
  if (!leave) {
    await chrome.tabs.reload(tabId, { bypassCache });
    return { ok: true };
  }
  const releaseLeave = await armLeaveDialogs(debuggerHub, tabId);
  if (!agentTabs.has(tabId)) {
    releaseLeave();
    await debuggerHub.detachTab(tabId).catch(() => {});
    throw new Error(`REFUSED: tab ${tabId} is no longer owned by Browser Control; refusing to reload it with its unsaved work discarded.`);
  }
  try {
    await chrome.tabs.reload(tabId, { bypassCache });
    // Give the unload dialog a moment to reach the armed debugger handler.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  } finally {
    releaseLeave();
    await debuggerHub.detachTab(tabId).catch(() => {});
  }
  return { ok: true };
}

export { agentTabs, handoffTabs };

const BC_DIALOG_PROBE_DELAY_MS = 1_500;
const BC_LIVENESS_PROBE_TIMEOUT_MS = 400;
const BC_MAX_NAVIGATION_RETRIES = 2;
// Calls with no page side effect, safe to rerun on the document that replaced their target.
// Anything else (scrolling, focus, input, marks, input probes, fetches) is never replayed.
const BC_REPLAY_SAFE = new Set([
  "snapshot", "wall", "surface", "canvasHash", "pageScrollPoint", "hitCheck", "guard", "guardFocused", "verifyRef",
  "healRef", "cellInfo", "cellEditor", "cellRead", "listPosition", "locateOption", "locateFile", "locate", "el",
  "checkWait", "value", "verdict", "health", "frames", "frameOffset", "baseline", "settle", "diff", "hit", "viewport",
  "markBoxes", "form", "query", "text",
]);
const BC_DOC_REF = /^@?(f\d+:)?e\d+$/;
const RESOLVE_MARKER_TTL_MS = 10_000;

function bcStepReplaySafe(st) {
  if (st?.kind !== "bc") return true;
  if (st.method === "point") return st.args?.[1]?.noScroll === true;
  return BC_REPLAY_SAFE.has(st.method);
}

// Element refs (e12, f1:e3) name nodes of one document; a call carrying one never reruns on another.
// The walk is bounded; args too large to scan count as carrying a ref.
function bcStepHasRef(st) {
  if (st?.kind !== "bc" || !Array.isArray(st.args)) return false;
  const stack = [...st.args];
  const seen = new Set();
  for (let budget = 10_000; stack.length; budget--) {
    if (budget <= 0) return true;
    const v = stack.pop();
    if (typeof v === "string") {
      if (BC_DOC_REF.test(v)) return true;
    } else if (v && typeof v === "object" && !seen.has(v)) {
      seen.add(v);
      for (const x of Object.values(v)) stack.push(x);
    }
  }
  return false;
}

function assertTabAllowed(tabId) {
  if (!tabAllowed(tabId)) {
    throw new Error(tabNotSharedMessage(tabId));
  }
}

// Probe whether an unresponsive tab is blocked by an open JavaScript dialog.
// When `allowUnconfirmed` is false (early probe during bc_call), only a confirmed dialog event
// triggers DIALOG_OPEN so slow legitimate scripts continue within their normal timeout budget.
async function probeOpenDialog(tabId, { allowUnconfirmed = false, waitMs = 1_000 } = {}) {
  const known = debuggerHub.getOpenDialog(tabId);
  if (known) {
    return new Error(debuggerHub.formatDialogError(tabId, known));
  }
  if (!tabAllowed(tabId)) return null;
  try {
    await restoreReady;
    if (!tabAllowed(tabId)) return null;
    await debuggerHub.ensureAttached(tabId, { skipFocusEmulation: true });
    // Trigger Page.enable without awaiting forever; if Chrome announces an open dialog, catch it.
    let unsubscribe;
    const dialogSeen = new Promise((resolve) => {
      unsubscribe = debuggerHub.subscribeDialogOpening(tabId, (info) => resolve(info));
    });
    chrome.debugger.sendCommand({ tabId }, "Page.enable", {}).catch(() => {});
    let probeResponded = false;
    const evalProbe = chrome.debugger
      .sendCommand({ tabId }, "Runtime.evaluate", { expression: "1", returnByValue: true })
      .then(() => {
        probeResponded = true;
        return null;
      })
      .catch(() => null);
    let timer;
    const wait = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), waitMs);
    });
    const dialog = await Promise.race([dialogSeen, evalProbe, wait]);
    clearTimeout(timer);
    unsubscribe?.();
    const afterKnown = dialog || debuggerHub.getOpenDialog(tabId);
    if (afterKnown) {
      return new Error(debuggerHub.formatDialogError(tabId, afterKnown));
    }
    if (allowUnconfirmed && !probeResponded) {
      const alive = await chrome.tabs.get(tabId).catch(() => null);
      if (alive) {
        return new Error(
          `DIALOG_OPEN: tab ${tabId} stopped responding (a JavaScript dialog is likely open)\nremedy: run dialog accept|dismiss`,
        );
      }
    }
  } catch {
    /* ignore probe errors and fall back to caller behavior */
  }
  return null;
}

// Silent Tier: run __bc v7 methods in Chrome's ISOLATED content-script world (no yellow debugger banner).
// Chrome never settles an executeScript whose document a browser-side navigation replaces mid-call
// (tabs.update, omnibox, history), so each attempt pins its target document and watches for its replacement.
export async function runBcSilent(tabId, steps, opts = {}) {
  assertTabAllowed(tabId);
  const open = debuggerHub.getOpenDialog(tabId);
  if (open) {
    throw new Error(debuggerHub.formatDialogError(tabId, open));
  }
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 30_000;
  const deadline = Date.now() + timeoutMs;
  const probeDelayMs =
    Number(opts.dialogProbeDelayMs) > 0 ? Number(opts.dialogProbeDelayMs) : BC_DIALOG_PROBE_DELAY_MS;
  const livenessTimeoutMs =
    Number(opts.livenessProbeTimeoutMs) > 0 ? Number(opts.livenessProbeTimeoutMs) : BC_LIVENESS_PROBE_TIMEOUT_MS;
  const targetFrame = typeof opts.frameId === "number" ? opts.frameId : 0;
  let unsubscribe;
  let timer;
  let probeTimer;
  let settled = false;
  let cancelled = false;
  let timedOut = false;
  // Probe results belong to one attempt; a probe stranded on a replaced document never counts.
  let attempt = 0;
  let stalledAttempt = 0;
  let answeredAttempt = 0;
  let cur = null;
  let lastTarget = scriptTarget(tabId, opts.frameId);

  const changed = (kind) => cur?.changed(kind);
  const onCommitted = (d) => {
    if (!cur || d.tabId !== tabId || d.documentLifecycle === "prerender") return;
    if (d.documentId && d.documentId === cur.doc.documentId) return;
    if (d.frameId === targetFrame) changed("committed");
    else if (cur.doc.chain.has(d.frameId)) changed("frame-gone");
  };
  const onTabReplaced = (d) => {
    if (d?.replacedTabId === tabId) changed("replaced");
  };
  // bfcache restores and prerender activations swap the document; compare by documentId.
  const onUpdated = (id, info) => {
    const a = cur;
    if (id !== tabId || !a?.doc.documentId || !(info?.status === "loading" || info?.url)) return;
    Promise.resolve(chrome.webNavigation.getFrame({ tabId, frameId: targetFrame }))
      .then((f) => {
        if (a === cur && f?.documentId !== a.doc.documentId) changed(f ? "committed" : "frame-gone");
      })
      .catch(() => {});
  };
  chrome.webNavigation?.onCommitted?.addListener(onCommitted);
  chrome.webNavigation?.onTabReplaced?.addListener(onTabReplaced);
  chrome.tabs?.onUpdated?.addListener(onUpdated);

  const dialogPromise = new Promise((_, reject) => {
    unsubscribe = debuggerHub.subscribeDialogOpening(tabId, (dialog) => {
      cancelled = true;
      reject(new Error(debuggerHub.formatDialogError(tabId, dialog)));
    });
  });
  dialogPromise.catch(() => {});
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      cancelled = true;
      reject(new Error("__BC_TIMEOUT__"));
    }, timeoutMs);
  });
  timeoutPromise.catch(() => {});
  let rejectEarlyDialog;
  const earlyProbePromise = new Promise((_, reject) => {
    rejectEarlyDialog = (err) => {
      cancelled = true;
      reject(err);
    };
  });
  earlyProbePromise.catch(() => {});

  // Tiny silent script: true when the attempt's document answers within waitMs.
  const liveness = (n, target, waitMs) =>
    new Promise((resolve) => {
      let done = false;
      const livenessTimer = setTimeout(() => {
        if (done) return;
        done = true;
        if (n === attempt) stalledAttempt = n;
        resolve(false);
      }, waitMs);
      chrome.scripting
        .executeScript({ target, world: "ISOLATED", func: () => 1 })
        .catch(() => {})
        .then(() => {
          if (n === attempt) {
            answeredAttempt = n;
            if (stalledAttempt === n) stalledAttempt = 0;
          }
          if (done) return;
          done = true;
          clearTimeout(livenessTimer);
          resolve(true);
        });
    });

  const scheduleProbe = (n, target) => {
    clearTimeout(probeTimer);
    if (opts.noAttach || probeDelayMs >= deadline - Date.now()) return;
    probeTimer = setTimeout(async () => {
      try {
        if (n !== attempt || settled || cancelled || !tabAllowed(tabId)) return;
        const known = debuggerHub.getOpenDialog(tabId);
        if (known) {
          rejectEarlyDialog(new Error(debuggerHub.formatDialogError(tabId, known)));
          return;
        }
        // Probe silently first so healthy slow reads never attach chrome.debugger (which shows a banner).
        // Only attach and confirm a dialog if this tiny probe also stalls on a blocked renderer.
        const probeWaitMs = Math.min(livenessTimeoutMs, Math.max(100, deadline - Date.now()));
        if (await liveness(n, target, probeWaitMs)) return;
        if (n !== attempt || settled || cancelled || !tabAllowed(tabId)) return;
        const dialogErr = await probeOpenDialog(tabId, {
          allowUnconfirmed: false,
          waitMs: Math.min(1_000, Math.max(200, deadline - Date.now())),
        });
        if (n === attempt && !settled && !cancelled && dialogErr) rejectEarlyDialog(dialogErr);
      } catch {
        /* the probe is best effort */
      }
    }, probeDelayMs);
  };

  let navigations = 0;
  try {
    for (;;) {
      assertTabAllowed(tabId);
      const n = ++attempt;
      if (Date.now() >= deadline) throw new Error("__BC_TIMEOUT__");
      const token = { stale: false, ran: false };
      try {
        // Record commits that land during the frame lookup; the lookup may return the replaced document.
        let early = null;
        cur = { doc: { chain: new Set([0, targetFrame]) }, changed: (kind) => (early ??= kind) };
        const doc = await bcFrameDoc(tabId, targetFrame);
        assertTabAllowed(tabId);
        if (early === "replaced") throw bcNavigated("replaced");
        if (early && doc.documentId) {
          const f = await Promise.resolve(chrome.webNavigation.getFrame({ tabId, frameId: targetFrame })).catch(() => ({}));
          if (f?.documentId !== doc.documentId) throw bcNavigated(f ? "committed" : "frame-gone");
        }
        const target = doc.documentId ? { tabId, documentIds: [doc.documentId] } : scriptTarget(tabId, opts.frameId);
        lastTarget = target;
        const navigated = new Promise((_, reject) => {
          cur = { doc, changed: (kind) => reject(bcNavigated(kind)) };
        });
        navigated.catch(() => {});
        scheduleProbe(n, target);
        const stepsPromise = runBcSteps(tabId, steps, target, () => cancelled || token.stale, () => {
          token.ran = true;
        }).catch((err) => {
          // Chrome rejects a documentId whose document is already gone.
          throw /No document with id/i.test(String(err?.message || "")) ? bcNavigated("committed") : err;
        });
        stepsPromise.catch(() => {});
        return await Promise.race([stepsPromise, navigated, dialogPromise, earlyProbePromise, timeoutPromise]);
      } catch (err) {
        if (String(err?.message || "") !== "__BC_NAVIGATED__" || cancelled) throw err;
        token.stale = true;
        cur = null;
        if (err.kind === "replaced") {
          throw new Error(`EXECUTION_FAILED: page changed: tab ${tabId} was replaced during the call; run tabs, then retry`);
        }
        if (err.kind === "frame-gone") {
          throw new Error(`EXECUTION_FAILED: page changed: frame ${targetFrame} of tab ${tabId} is gone (a parent frame loaded a new page); snap, then retry`);
        }
        if (steps.some(bcStepHasRef)) {
          throw new Error(`EXECUTION_FAILED: page changed: tab ${tabId} loaded a new page, so refs from the old page are gone; snap, then retry`);
        }
        if (token.ran && !steps.every(bcStepReplaySafe)) {
          throw new Error(`EXECUTION_FAILED: page changed: tab ${tabId} loaded a new page while the step ran; snap, then retry`);
        }
        if (++navigations > BC_MAX_NAVIGATION_RETRIES) {
          throw new Error(`EXECUTION_FAILED: tab ${tabId} kept loading new pages during the call; wait for it to settle, then retry`);
        }
      }
    }
  } catch (err) {
    cancelled = true;
    if (timedOut || String(err?.message || "") === "__BC_TIMEOUT__") {
      const known = debuggerHub.getOpenDialog(tabId);
      if (known) throw new Error(debuggerHub.formatDialogError(tabId, known));
      // Suspect a dialog only when the current document is stalled right now.
      let stalled = stalledAttempt === attempt && attempt > 0;
      if (!stalled && answeredAttempt !== attempt && tabAllowed(tabId)) {
        // Check the frame's current document; the attempt's target may be a replaced or bfcached one.
        const now = await bcFrameDoc(tabId, targetFrame);
        const target = now.documentId ? { tabId, documentIds: [now.documentId] } : lastTarget;
        stalled = !(await liveness(attempt, target, livenessTimeoutMs));
      }
      if (stalled) {
        const dialogErr = tabAllowed(tabId) && !opts.noAttach ? await probeOpenDialog(tabId, { allowUnconfirmed: true, waitMs: 1_000 }) : null;
        throw dialogErr || new Error(`EXECUTION_FAILED: tab ${tabId} got no answer in ${timeoutMs} ms (a JavaScript dialog may be blocking the page)`);
      }
      throw new Error(`EXECUTION_FAILED: tab ${tabId} got no answer in ${timeoutMs} ms (no dialog detected; the page may be busy or still loading)`);
    }
    if (String(err?.message || err).startsWith("DIALOG_OPEN:")) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    throw scriptingError(err, tabId);
  } finally {
    settled = true;
    cur = null;
    clearTimeout(timer);
    clearTimeout(probeTimer);
    unsubscribe?.();
    chrome.webNavigation?.onCommitted?.removeListener(onCommitted);
    chrome.webNavigation?.onTabReplaced?.removeListener(onTabReplaced);
    chrome.tabs?.onUpdated?.removeListener(onUpdated);
  }
}

function bcNavigated(kind) {
  return Object.assign(new Error("__BC_NAVIGATED__"), { kind });
}

// The target frame's current document and its ancestor chain (target included).
async function bcFrameDoc(tabId, frameId) {
  const fallback = { chain: new Set([0, frameId]) };
  let frames;
  try {
    frames = await Promise.race([
      chrome.webNavigation?.getAllFrames?.({ tabId }),
      new Promise((resolve) => setTimeout(resolve, 500)),
    ]);
  } catch {
    return fallback;
  }
  if (!Array.isArray(frames)) return fallback;
  const byId = new Map(frames.map((f) => [f.frameId, f]));
  const chain = new Set();
  for (let f = byId.get(frameId); f && !chain.has(f.frameId); f = byId.get(f.parentFrameId)) chain.add(f.frameId);
  const me = byId.get(frameId);
  if (!me) return fallback;
  return { documentId: typeof me.documentId === "string" ? me.documentId : undefined, chain };
}

async function runBcSteps(tabId, steps, target, isCancelled = () => false, onRun = () => {}) {
  if (isCancelled() || debuggerHub.getOpenDialog(tabId)) {
    throw new Error("CANCELLED: bc_call aborted");
  }
  assertTabAllowed(tabId);
  const probe = await chrome.scripting.executeScript({
    target,
    world: "ISOLATED",
    func: (v) => Boolean(globalThis.__bc && globalThis.__bc.v === v),
    args: [PAGE_HELPERS_VERSION],
  });
  if (isCancelled() || debuggerHub.getOpenDialog(tabId)) {
    throw new Error("CANCELLED: bc_call aborted");
  }
  if (!probe?.[0]?.result) {
    assertTabAllowed(tabId);
    await chrome.scripting.executeScript({
      target,
      world: "ISOLATED",
      files: [PAGE_HELPERS_FILE],
    });
    if (isCancelled() || debuggerHub.getOpenDialog(tabId)) {
      throw new Error("CANCELLED: bc_call aborted");
    }
  }
  assertTabAllowed(tabId);
  onRun();
  const exec = await chrome.scripting.executeScript({
    target,
    world: "ISOLATED",
    func: async (stepList) => {
      try {
        const bc = globalThis.__bc;
        if (!bc) return { ok: false, error: "INTERNAL: __bc failed to install" };
        const out = [];
        for (const s of stepList) {
          if (s.kind === "href") {
            out.push(location.href);
          } else if (s.kind === "readyState") {
            out.push(document.readyState);
          } else if (s.kind === "origin") {
            out.push(location.origin);
          } else if (s.kind === "host") {
            out.push(location.host);
          } else if (s.kind === "title") {
            out.push(document.title);
          } else if (s.kind === "bc") {
            const fn = bc[s.method];
            if (typeof fn !== "function") return { ok: false, error: `INPUT_INVALID: unknown __bc.${s.method}` };
            out.push(await fn(...(s.args || [])));
          }
        }
        return { ok: true, values: out };
      } catch (err) {
        return { ok: false, error: String(err && err.message ? err.message : err) };
      }
    },
    args: [steps],
  });
  if (isCancelled()) {
    throw new Error("CANCELLED: bc_call aborted");
  }
  const payload = exec?.[0]?.result;
  if (!payload) throw new Error("EXECUTION_FAILED: scripting returned no result");
  if (!payload.ok) throw new Error(payload.error || "EXECUTION_FAILED: __bc step failed");
  return payload.values;
}

// Injected, so it must stay self-contained. Removes `tok` and expired markers, including inside open
// shadow roots, then stamps `ref` with `tok` unless `ref` is null.
function resolveMarkerInPage(ref, tok, refMode) {
  try {
    const now = Date.now();
    const roots = [document];
    for (const root of roots) {
      for (const el of root.querySelectorAll("[data-bc-resolve]")) {
        const val = el.getAttribute("data-bc-resolve") || "";
        const m = /^bc-(\d+)-/.exec(val);
        if (val === tok || !m || Number(m[1]) <= now) el.removeAttribute("data-bc-resolve");
      }
      for (const el of root.querySelectorAll("*")) {
        // A form control named "shadowRoot" shadows the property on its form; only a real root points back.
        if (el.shadowRoot?.host === el) roots.push(el.shadowRoot);
      }
    }
    if (ref === null) return { ok: true };
    const el = refMode ? globalThis.__bc?.el(ref) : document.querySelector(ref);
    if (!el || !el.isConnected) return { ok: false, error: refMode ? `STALE_REF: ${ref} not found` : `NO_MATCH: ${ref} not found` };
    el.setAttribute("data-bc-resolve", tok);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

function findMarkedNodeId(root, marker) {
  const stack = root ? [root] : [];
  while (stack.length) {
    const node = stack.pop();
    const attrs = node.attributes || [];
    const at = attrs.indexOf("data-bc-resolve");
    if (at >= 0 && attrs[at + 1] === marker) return node.nodeId;
    for (const child of node.children || []) stack.push(child);
    for (const shadow of node.shadowRoots || []) stack.push(shadow);
    if (node.contentDocument) stack.push(node.contentDocument);
  }
  return undefined;
}

// Bridge a ref or selector from the silent ISOLATED world to a CDP objectId for upload and styles.
// Primary: Runtime.enable + exact chrome-extension://<runtime.id> content-script context + Runtime.evaluate(uniqueContextId, returnByValue:false).
// Works inside open shadow roots without touching the DOM.
// Fallback: one-shot data-bc-resolve attribute stamp + DOM.querySelector, then a pierced tree search for shadow roots.
// Used when the context lookup fails, which is always the case for out-of-process iframes.
export async function resolveBcNode(tabId, refOrSelector, opts = {}) {
  assertTabAllowed(tabId);
  const target = String(refOrSelector ?? "").trim();
  if (!target) throw new Error("INPUT_INVALID: ref or selector is required");
  const isRef = opts.mode === "ref" || (opts.mode !== "selector" && /^@?e\d+$/.test(target));
  const expectedOrigin = `chrome-extension://${chrome.runtime.id}`;
  const cdpFrameId = typeof opts.cdpFrameId === "string" && opts.cdpFrameId !== "" ? opts.cdpFrameId : undefined;
  const isNonMainFrameWithoutCdpId = typeof opts.frameId === "number" && opts.frameId !== 0 && !cdpFrameId;

  await restoreReady;

  const evalInExtensionContext = async (ctx) => {
    const expression = isRef
      ? `globalThis.__bc?.el(${JSON.stringify(target)})`
      : target.includes("data-bc-resolve")
        ? `(() => { const now = Date.now(); for (const s of document.querySelectorAll("[data-bc-resolve]")) { const m = /^bc-(\\d+)-/.exec(s.getAttribute("data-bc-resolve") || ""); if (!m || Number(m[1]) <= now) s.removeAttribute("data-bc-resolve"); } return document.querySelector(${JSON.stringify(target)}); })()`
        : `document.querySelector(${JSON.stringify(target)})`;
    return debuggerHub.sendCommand(tabId, "Runtime.evaluate", {
      uniqueContextId: ctx.uniqueId,
      expression,
      returnByValue: false,
    });
  };

  let context;
  if (!isNonMainFrameWithoutCdpId) {
    context = await debuggerHub.findExtensionContext(tabId, {
      expectedOrigin,
      frameId: cdpFrameId,
      timeoutMs: 300,
    });

    if (context === undefined) {
      // Ensure the extension's ISOLATED world exists on the page (e.g. selector lookup before any bc_call).
      assertTabAllowed(tabId);
      await chrome.scripting
        .executeScript({
          target: scriptTarget(tabId, opts.frameId),
          world: "ISOLATED",
          func: () => true,
        })
        .catch(() => {});
      context = await debuggerHub.findExtensionContext(tabId, {
        expectedOrigin,
        frameId: cdpFrameId,
        timeoutMs: 500,
      });
    }

    if (context === undefined) {
      context = await debuggerHub.findExtensionContext(tabId, {
        expectedOrigin,
        frameId: cdpFrameId,
        timeoutMs: 500,
        forceRefresh: true,
      });
    }
  }

  if (context !== undefined) {
    let evalRes;
    try {
      evalRes = await evalInExtensionContext(context);
    } catch (err) {
      if (/Cannot find context|uniqueContextId not found|Execution context was destroyed/i.test(String(err?.message || err))) {
        debuggerHub.invalidateExtensionContext(tabId, context.uniqueId);
        const refreshed = await debuggerHub.findExtensionContext(tabId, {
          expectedOrigin,
          frameId: cdpFrameId,
          timeoutMs: 500,
          forceRefresh: true,
        });
        if (refreshed !== undefined) {
          context = refreshed;
          evalRes = await evalInExtensionContext(context);
        } else {
          context = undefined;
        }
      } else {
        throw err;
      }
    }

    if (context !== undefined) {
      if (evalRes?.exceptionDetails) {
        const detail =
          evalRes.exceptionDetails.exception?.description ||
          evalRes.exceptionDetails.text ||
          `NO_MATCH: could not resolve ${target}`;
        throw new Error(String(detail).replace(/^Error:\s*/, "").split("\n")[0]);
      }
      const obj = evalRes?.result;
      if (!obj?.objectId || obj.subtype !== "node") {
        throw new Error(isRef ? `STALE_REF: ${target} not found` : `NO_MATCH: could not resolve ${target}`);
      }
      // Populate Chrome's DOM agent document map so a subsequent DOM.requestNode({ objectId }) succeeds.
      await debuggerHub.sendCommand(tabId, "DOM.getDocument", { depth: 0 }).catch(() => {});
      return { objectId: obj.objectId };
    }
  }

  // Fallback: one-shot data-bc-resolve stamp + DOM.querySelector.
  assertTabAllowed(tabId);
  const markerTtlMs = Number(opts.markerTtlMs) > 0 ? Number(opts.markerTtlMs) : RESOLVE_MARKER_TTL_MS;
  const expiresAt = Date.now() + markerTtlMs;
  const marker = `bc-${expiresAt}-${Math.random().toString(36).slice(2, 10)}`;
  const stamped = await chrome.scripting.executeScript({
    target: scriptTarget(tabId, opts.frameId),
    world: "ISOLATED",
    func: resolveMarkerInPage,
    args: [target, marker, isRef],
  });
  const res = stamped?.[0]?.result;
  if (!res?.ok) throw new Error(res?.error || `NO_MATCH: could not resolve ${target}`);
  const session = { sessionId: typeof opts.sessionId === "string" && opts.sessionId !== "" ? opts.sessionId : undefined };
  try {
    const doc = await debuggerHub.sendCommand(tabId, "DOM.getDocument", { depth: 1 }, session);
    const rootId = doc?.root?.nodeId;
    if (!rootId) throw new Error("EXECUTION_FAILED: DOM.getDocument returned no root");
    if (Date.now() > expiresAt) throw new Error(`NO_MATCH: resolve marker expired for ${target}`);
    const q = await debuggerHub.sendCommand(
      tabId,
      "DOM.querySelector",
      { nodeId: rootId, selector: `[data-bc-resolve="${marker}"]` },
      session,
    );
    let nodeId = q?.nodeId;
    if (!nodeId) {
      // DOM.querySelector stops at shadow roots.
      const pierced = await debuggerHub.sendCommand(tabId, "DOM.getDocument", { depth: -1, pierce: true }, session);
      nodeId = findMarkedNodeId(pierced?.root, marker);
    }
    if (!nodeId) throw new Error(`NO_MATCH: CDP could not locate ${target}`);
    if (Date.now() > expiresAt) throw new Error(`NO_MATCH: resolve marker expired for ${target}`);
    const resolved = await debuggerHub.sendCommand(tabId, "DOM.resolveNode", { nodeId }, session);
    return { nodeId, objectId: resolved?.object?.objectId };
  } finally {
    if (tabAllowed(tabId)) {
      await chrome.scripting
        .executeScript({
          target: scriptTarget(tabId, opts.frameId),
          world: "ISOLATED",
          func: resolveMarkerInPage,
          args: [null, marker, false],
        })
        .catch(() => {});
    }
  }
}

async function getIsolatedContextForDebugger(tabId, forceFresh = false) {
  await restoreReady;
  const entry = await debuggerHub.ensureAttached(tabId);
  if (!forceFresh && typeof entry.isolatedContextId === "number") return entry.isolatedContextId;
  entry.isolatedContextId = undefined;
  const tree = await debuggerHub.sendCommand(tabId, "Page.getFrameTree", {});
  const frameId = tree?.frameTree?.frame?.id;
  if (!frameId) return undefined;
  const world = await debuggerHub.sendCommand(tabId, "Page.createIsolatedWorld", {
    frameId,
    worldName: "browser-control",
    grantUniveralAccess: true,
  });
  if (typeof world?.executionContextId === "number") {
    entry.isolatedContextId = world.executionContextId;
    return entry.isolatedContextId;
  }
  return undefined;
}

function stripHash(url) {
  const idx = String(url || "").indexOf("#");
  return idx >= 0 ? String(url).slice(0, idx) : String(url || "");
}

// Reuse survives only on the tab's freshest facts: the user can claim or pin it while the request waits.
async function assertReusable(tabIdToCheck, opts) {
  if (!opts.revalidate) return;
  const tab = await chrome.tabs.get(tabIdToCheck).catch(() => null);
  if (opts.revalidate(tab, tabIdToCheck)) return;
  const err = new Error("STALE_TAB: the session's tab is no longer ours to reuse");
  err.code = "STALE_TAB";
  throw err;
}

export async function navigateTab(tabId, rawUrl, until, timeoutMs, opts = {}) {
  const url = normalizeNavigateUrl(rawUrl);
  const wantDcl = until === "domcontentloaded";
  const createdNewTab = !tabId;
  let releaseLeave = null;

  if (tabId) {
    assertTabAllowed(tabId);
    if (opts.keepOpen === true && agentTabs.has(tabId)) tabCleanup.markKeepOpen(tabId, true);
    const existing = await chrome.tabs.get(tabId).catch(() => null);
    if (existing?.url && url.includes("#") && stripHash(existing.url) === stripHash(url) && existing.url !== url) {
      await assertReusable(tabId, opts);
      await chrome.tabs.update(tabId, { url });
      const updated = await chrome.tabs.get(tabId).catch(() => null);
      return { tabId, loaded: true, url: updated?.url || url, title: updated?.title || "" };
    }
    // Any other navigation unloads the page: stop on unsaved work before Chrome can
    // put a "Leave site?" box on this (possibly background) tab. A hash-only change
    // does not unload, so it skips the probe.
    const hashOnlyChange =
      Boolean(existing?.url) && existing.url !== url && stripHash(existing.url) === stripHash(url);
    // The daemon may already have probed before its pacing stamp (probe_unsaved op);
    // opts.probed skips the duplicate probe here. Direct navigate calls still probe.
    if (existing && !hashOnlyChange && opts.probed !== true) {
      await assertMayLeaveUnsaved(chrome, {
        tabId,
        leave: opts.leave === true,
        action: "navigate",
        isAgentTab: (id) => agentTabs.has(id),
        hub: debuggerHub,
      });
    }
  }

  let tid = tabId;
  let resolveLoaded;
  let done = false;
  const pendingEvents = [];

  const loadedPromise = new Promise((resolve) => {
    resolveLoaded = resolve;
  });

  const finish = (ok) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    if (chrome.webNavigation?.onDOMContentLoaded) {
      chrome.webNavigation.onDOMContentLoaded.removeListener(onDcl);
    }
    resolveLoaded(ok);
  };

  const timer = setTimeout(() => finish(false), timeoutMs);

  const onUpdated = (updatedId, info) => {
    if (tid === undefined) {
      pendingEvents.push({ type: "updated", tabId: updatedId, status: info.status });
      return;
    }
    if (updatedId !== tid) return;
    if (info.status === "complete") finish(true);
  };

  const onDcl = (details) => {
    if (details.frameId !== 0) return;
    if (tid === undefined) {
      pendingEvents.push({ type: "dcl", tabId: details.tabId });
      return;
    }
    if (details.tabId !== tid) return;
    finish(true);
  };

  chrome.tabs.onUpdated.addListener(onUpdated);
  if (wantDcl && chrome.webNavigation?.onDOMContentLoaded) {
    chrome.webNavigation.onDOMContentLoaded.addListener(onDcl);
  }

  try {
    if (!tid) {
      const created = await windowGroups.openAgentTab({
        url,
        active: false,
        newWindow: opts.newWindow === true,
      });
      tid = created?.id;
      if (typeof tid === "number") {
        await trackNewAgentTab(tid, { keepOpen: opts.keepOpen === true });
      }
      for (const ev of pendingEvents) {
        if (ev.tabId !== tid) continue;
        if (ev.type === "dcl" || (ev.type === "updated" && ev.status === "complete")) {
          finish(true);
          break;
        }
      }
      if (!done && typeof tid === "number") {
        const cur = await chrome.tabs.get(tid).catch(() => null);
        if (cur && cur.status === "complete" && cur.url && cur.url !== "about:blank") {
          finish(true);
        } else if (cur && cur.status === "complete" && url === "about:blank") {
          finish(true);
        }
      }
    } else {
      // Explicit leave: let the debugger accept a beforeunload dialog invisibly
      // instead of Chrome showing it and bringing this tab forward. Armed before
      // the freshness check so assertReusable still judges in the same tick as
      // the update below.
      if (opts.leave === true) {
        if (opts.preArmed === true && preArmedLeave.has(tid)) {
          const armed = preArmedLeave.get(tid);
          preArmedLeave.delete(tid);
          releaseLeave = () => armed();
        } else {
          releaseLeave = await armLeaveDialogs(debuggerHub, tid);
        }
        // Ownership can change between the probe and the update (the user claims
        // the tab while the debugger arms): re-check at action time.
        if (!agentTabs.has(tid)) {
          const err = new Error(
            `REFUSED: tab ${tid} is no longer owned by Browser Control; refusing to navigate it with its unsaved work discarded.`,
          );
          err.code = "REFUSED";
          throw err;
        }
      }
      await assertReusable(tid, opts);
      await chrome.tabs.update(tid, { url });
      if (!done) {
        const cur = await chrome.tabs.get(tid).catch(() => null);
        if (cur && cur.status === "complete" && stripHash(cur.url || "") === stripHash(url)) {
          finish(true);
        }
      }
    }
  } catch (err) {
    finish(false);
    releaseLeave?.();
    if (releaseLeave) await debuggerHub.detachTab(tid).catch(() => {});
    if (createdNewTab && typeof tid === "number") {
      await closeTabInternal(tid).catch(() => {});
    }
    throw err;
  }

  const loaded = await loadedPromise;
  if (releaseLeave) {
    releaseLeave();
    await debuggerHub.detachTab(tid).catch(() => {});
  }
  const finalTab = typeof tid === "number" ? await chrome.tabs.get(tid).catch(() => null) : null;
  return {
    tabId: tid,
    loaded,
    url: finalTab?.url || url,
    title: finalTab?.title || "",
    ...(createdNewTab ? { created: true } : {}),
  };
}

async function handleRequest(msg) {
  const { op, params = {} } = msg;
  const tabId = params.tabId !== undefined ? Number(params.tabId) : undefined;
  if (typeof tabId === "number") {
    // The popup holds the user's approvals (fast pacing, wall clears, payment fields); an agent must never drive it.
    const own = await chrome.tabs.get(tabId).catch(() => null);
    if (String(own?.url || own?.pendingUrl || "").startsWith(chrome.runtime.getURL(""))) {
      throw new Error("REFUSED: Browser Control's own pages are for the user only.");
    }
    if (handoffTabs.get(tabId)?.approvalHost !== undefined && blockedByApprovalCard(op)) {
      throw new Error(`APPROVAL_PENDING: tab ${tabId} is waiting for the user to click Approve or Deny.`);
    }
    tabCleanup.touchTab(tabId);
  }
  if (typeof params.url === "string" && params.url.startsWith(chrome.runtime.getURL(""))) {
    throw new Error("REFUSED: Browser Control's own pages are for the user only.");
  }

  switch (op) {
    case "list_tabs": {
      const all = await chrome.tabs.query({});
      const includeAll = params.includeAll === true;
      const tabs = all
        .filter((t) => typeof t.id === "number" && tabAllowed(t.id))
        .filter((t) => includeAll || (!String(t.url || "").startsWith("chrome://") && !String(t.url || "").startsWith("devtools://")))
        .map((t) => ({
          tabId: t.id,
          url: t.url || "",
          title: t.title || "",
          active: Boolean(t.active),
        }));
      return { tabs, mode: config.mode };
    }

    case "open_tab": {
      const url = normalizeNavigateUrl(params.url || "about:blank");
      const tab = await windowGroups.openAgentTab({
        url,
        active: params.active === true,
        newWindow: params.newWindow === true,
      });
      if (typeof tab?.id === "number") {
        await trackNewAgentTab(tab.id, { keepOpen: params.keepOpen === true });
        await sessionTabs.remember(params.sessionKey, tab.id);
      }
      return { tabId: tab?.id, url: tab?.url || url, title: tab?.title || "" };
    }

    case "activate_tab": {
      assertTabAllowed(tabId);
      await windowGroups.expandGroupForTab(tabId);
      return { ok: true };
    }

    case "close_tab": {
      return await closeTab(tabId, params.leave === true);
    }

    case "reload": {
      return await reloadTab(tabId, params.leave === true, params.bypassCache === true);
    }

    case "list_frames": {
      assertTabAllowed(tabId);
      const frames = (await chrome.webNavigation.getAllFrames({ tabId })) || [];
      return {
        frames: frames.map((f) => ({ frameId: f.frameId, parentFrameId: f.parentFrameId, url: f.url || "" })),
      };
    }

    case "hold_debugger": {
      await restoreReady;
      await debuggerHub.holdDebugger(tabId, params.ms);
      return { ok: true };
    }

    case "handoff_start": {
      return await handoffStart(tabId, params.message, params.handoffId, undefined, { timeoutMs: params.timeoutMs });
    }

    case "approval_start": {
      return await approvalStart(tabId, params);
    }

    case "handoff_clear": {
      return await handoffClear(tabId, params.handoffId);
    }

    case "handoff_expire": {
      // Timeout/abort ending, not a completion: clear by id with no tab restore.
      return { ok: true, tabId, expired: expireHandoff(tabId, params.handoffId) };
    }

    case "probe_unsaved": {
      assertTabAllowed(tabId);
      const probe = await probeUnsaved(chrome, tabId, debuggerHub);
      return { probe, agentOwned: agentTabs.has(tabId) };
    }

    case "arm_leave": {
      assertTabAllowed(tabId);
      if (!agentTabs.has(tabId)) {
        throw new Error(`REFUSED: tab ${tabId} was not opened by Browser Control; refusing to arm a leave on it.`);
      }
      if (!preArmedLeave.has(tabId)) {
        preArmedLeave.set(tabId, await armLeaveDialogs(debuggerHub, tabId));
      }
      return { ok: true };
    }

    case "disarm_leave": {
      const release = preArmedLeave.get(tabId);
      if (release) {
        preArmedLeave.delete(tabId);
        release();
        await debuggerHub.detachTab(tabId).catch(() => {});
      }
      return { ok: true };
    }

    case "navigate": {
      const timeoutMs = Number(params.timeoutMs) || 30_000;
      const sessionKey = validSessionKey(params.sessionKey);
      const forceNew = params.newTab === true || params.newWindow === true;
      // reserve() takes the tab in one synchronous step, so two calls for one session can't share it.
      const reserved =
        tabId === undefined && sessionKey && !forceNew ? await sessionTabs.reserve(sessionKey) : undefined;
      const baseOpts = { newWindow: params.newWindow === true, keepOpen: params.keepOpen === true, leave: params.leave === true };
      let target = tabId ?? reserved;
      if (reserved !== undefined) tabCleanup.touchTab(reserved);
      const releaseBusy = tabBusy.hold(target);
      try {
        // The user can claim or pin the tab while this request waits; then it is not ours to reuse.
        if (reserved !== undefined && !(await sessionTabs.confirm(sessionKey, reserved))) target = undefined;
        let res;
        if (target !== undefined) {
          try {
            const opts =
              reserved !== undefined && target === reserved
                ? { ...baseOpts, revalidate: (tab) => sessionTabs.confirmSync(sessionKey, reserved, tab) }
                : baseOpts;
            res = await navigateTab(target, params.url, params.until, timeoutMs, opts);
          } catch (err) {
            // Claimed or pinned between the check and the update: let the tab go and open a new one.
            if (reserved === undefined || err?.code !== "STALE_TAB") throw err;
            target = undefined;
            releaseBusy();
            sessionTabs.release(reserved);
          }
        }
        if (res === undefined) {
          res = await navigateTab(undefined, params.url, params.until, timeoutMs, baseOpts);
        }
        if (sessionKey && typeof res?.tabId === "number") await sessionTabs.remember(sessionKey, res.tabId);
        return reserved !== undefined && res?.tabId === reserved ? { ...res, reused: true } : res;
      } finally {
        releaseBusy();
        if (reserved !== undefined) sessionTabs.release(reserved);
      }
    }

    case "bc_call": {
      const opts = { frameId: params.frameId, timeoutMs: params.timeoutMs, noAttach: params.noAttach === true };
      const values = await runBcSilent(tabId, params.steps || [], opts);
      return { values };
    }

    case "resolve_bc_node": {
      return await resolveBcNode(tabId, params.ref, {
        mode: params.mode,
        frameId: params.frameId,
        cdpFrameId: params.cdpFrameId,
        sessionId: params.sessionId || (await frameSessionFor(tabId, params.frameId)),
      });
    }

    case "screenshot": {
      const format = params.format === "jpeg" ? "jpeg" : "png";
      const quality = typeof params.quality === "number" ? params.quality : 60;
      // Use silent captureVisibleTab for plain viewport shots of the active tab; otherwise CDP.
      if (!params.fullPage && !params.clip) {
        const tab = await chrome.tabs.get(tabId);
        if (tab?.active && tabAllowed(tabId)) {
          try {
            const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
              format,
              ...(format === "jpeg" ? { quality } : {}),
            });
            const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
            return { data: b64 };
          } catch {
            /* fall through to debugger capture */
          }
        }
      }
      await restoreReady;
      const cdpParams = {
        format,
        ...(format === "jpeg" ? { quality } : {}),
        ...(params.fullPage ? { captureBeyondViewport: true } : {}),
        ...(params.clip ? { clip: params.clip } : {}),
      };
      const res = await debuggerHub.sendCommand(tabId, "Page.captureScreenshot", cdpParams);
      return { data: res.data };
    }

    case "cdp": {
      const method = String(params.method || "");
      if (isBlockedCdp(method)) {
        throw new Error(`REFUSED: ${method} is blocked so browser-control never closes or crashes the user's browser`);
      }
      await restoreReady;
      const result = await debuggerHub.sendCommand(tabId, method, params.params || {}, {
        sessionId: params.sessionId || (await frameSessionFor(tabId, params.frameId)),
      });
      return { result: result ?? {} };
    }

    case "eval": {
      const expression = String(params.expression || "");
      const isolated = params.isolated === true;
      const openBefore = debuggerHub.getOpenDialog(tabId);
      if (openBefore) {
        throw new Error(debuggerHub.formatDialogError(tabId, openBefore));
      }
      await restoreReady;
      const entry = await debuggerHub.ensureAttached(tabId);
      const openAfterAttach = debuggerHub.getOpenDialog(tabId);
      if (openAfterAttach) {
        throw new Error(debuggerHub.formatDialogError(tabId, openAfterAttach));
      }

      const requestedMs = Number(params.timeoutMs) > 0 ? Number(params.timeoutMs) : 30_000;
      const evalTimeoutMs = entry.postAttachTimedOut ? Math.min(requestedMs, 2_000) : requestedMs;
      let timer;
      let timedOut = false;
      const raceEval = (promise) => {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error("__EVAL_TIMEOUT__"));
          }, evalTimeoutMs);
        });
        return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
      };

      let res;
      let contextId;
      try {
        if (isolated) contextId = await raceEval(getIsolatedContextForDebugger(tabId));
        const evalParams = {
          expression,
          returnByValue: true,
          awaitPromise: true,
          ...(contextId !== undefined ? { contextId } : { replMode: true }),
        };
        try {
          res = await raceEval(debuggerHub.sendCommand(tabId, "Runtime.evaluate", evalParams));
        } catch (err) {
          if (isolated && /Cannot find context|Execution context was destroyed/i.test(String(err?.message || err))) {
            contextId = await raceEval(getIsolatedContextForDebugger(tabId, true));
            res = await raceEval(debuggerHub.sendCommand(tabId, "Runtime.evaluate", { ...evalParams, contextId }));
          } else {
            throw err;
          }
        }
      } catch (err) {
        if (timedOut || String(err?.message || "") === "__EVAL_TIMEOUT__") {
          const openNow = debuggerHub.getOpenDialog(tabId);
          if (openNow) throw new Error(debuggerHub.formatDialogError(tabId, openNow));
          throw new Error(
            `DIALOG_OPEN: tab ${tabId} stopped responding during eval (a JavaScript dialog may be open)\nremedy: run dialog accept|dismiss`,
          );
        }
        throw err;
      }
      if (res?.exceptionDetails) {
        const detail = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "unknown";
        throw new Error(`JS_EXCEPTION: ${String(detail).slice(0, 600)}`);
      }
      const r = res?.result;
      const value = r && "value" in r ? r.value : (r?.unserializableValue ?? r?.description);
      return { value, ...(contextId !== undefined ? { contextId } : {}) };
    }

    case "detach_all": {
      await debuggerHub.detachAll();
      return { ok: true };
    }

    case "diagnostics": {
      // Never include the token or nonces: this output goes into bug reports.
      return {
        extensionVersion: chrome.runtime.getManifest().version,
        protocolVersion: PROTOCOL_VERSION,
        hasToken: Boolean(config.token),
        mode: config.mode,
        settings: { ...settings },
        lastError,
        fault,
        connections: [...connections.values()].map((c) => ({
          port: c.port,
          state: c.state,
          instanceId: c.instanceId ?? null,
        })),
        attachedCount: debuggerHub.size(),
        lentTabs: lentTabs.size,
        handoffs: handoffTabs.size,
      };
    }

    default:
      throw new Error(`INPUT_INVALID: unknown extension op "${op}"`);
  }
}

// Pacing goes to the first ready daemon; the user's decisions ride this paired, authenticated socket only.
const pacingClient = createPacingClient({
  send: (obj) => sendJsonTo([...connections.values()].find((c) => c.state === "ready"), obj),
  onSummary: (summary) => {
    if (settings.approvals === "auto") {
      for (const { action, host } of autoApprovals(summary)) pacingClient.request(action, host).catch(() => {});
    }
    const waiting = summary.requests.length + summary.paymentRequests.length;
    if (waiting === approvalsPending) return;
    approvalsPending = waiting;
    updateBadge();
  },
});

function sendJsonTo(entry, obj) {
  if (!entry?.ws || entry.ws.readyState !== WebSocket.OPEN) return false;
  const encoded = encodeMessage(obj);
  if (!encoded.ok) {
    if (obj.type === "res" && obj.id !== undefined) {
      entry.ws.send(JSON.stringify({ type: "res", id: obj.id, ok: false, error: encoded.error }));
    }
    return false;
  }
  for (const frame of encoded.frames) entry.ws.send(frame);
  return true;
}

/** Tell a ready daemon about a rename. An older daemon ignores the message. */
function syncProfileName(entry) {
  if (entry.state !== "ready" || entry.sentProfileName === settings.profileName) return;
  if (sendJsonTo(entry, { type: "profile", name: settings.profileName })) entry.sentProfileName = settings.profileName;
}

function closeConnection(port) {
  const entry = connections.get(port);
  if (!entry) return;
  if (entry.keepaliveTimer) {
    clearInterval(entry.keepaliveTimer);
    entry.keepaliveTimer = null;
  }
  connections.delete(port);
  entry.decoder.clear();
  try {
    entry.ws?.close();
  } catch {
    /* ignore */
  }
}

function closeAllConnections() {
  for (const port of [...connections.keys()]) {
    closeConnection(port);
  }
}

function scheduleScan(delayMs) {
  if (scanTimer) clearTimeout(scanTimer);
  scanTimer = setTimeout(() => {
    scanTimer = null;
    scanAndConnect().catch(() => {});
  }, delayMs);
}

async function openRelaySocket(port, versionInfo) {
  if (connections.has(port)) return;
  if (!cachedProfileId) cachedProfileId = await getOrCreateProfileId();
  const browser = detectBrowserBrand();
  const extVersion = chrome.runtime.getManifest().version;
  const token = config.token;
  const extNonce = randomNonceHex(16);

  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}/extension`);
  } catch {
    return;
  }

  const entry = {
    port,
    ws,
    state: "connecting",
    extNonce,
    instanceId: versionInfo?.instanceId || "",
    keepaliveTimer: null,
    touchedTabs: new Set(),
    decoder: createFrameDecoder({
      onExpire: ({ reqId }) => {
        if (reqId === undefined) return;
        sendJsonTo(entry, { type: "res", id: reqId, ok: false, error: "EXECUTION_FAILED: chunked request timed out" });
      },
    }),
  };
  connections.set(port, entry);

  ws.addEventListener("open", () => {
    if (connections.get(port) !== entry) return;
    entry.state = "hello";
    sendJsonTo(entry, {
      type: "hello",
      profileId: cachedProfileId,
      browser,
      version: extVersion,
      helpersVersion: PAGE_HELPERS_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      features: ["agent_close"],
      nonce: extNonce,
    });
  });

  ws.addEventListener("message", async (ev) => {
    if (connections.get(port) !== entry) return;
    const raw = String(ev.data);
    // Daemon frames are at most 1 MiB of UTF-8. Browsers only allow close codes 1000 and 3000-4999.
    if (raw.length > TRANSPORT_MAX_PAYLOAD_BYTES || utf8ByteLength(raw) > TRANSPORT_MAX_PAYLOAD_BYTES) {
      ws.close(4009, "message too big");
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (entry.state === "hello" && msg.type === "auth.challenge") {
      entry.state = "verifying";
      const relayNonce = msg.nonce;
      const relayProof = msg.proof;
      if (!isValidNonceHex(relayNonce)) {
        ws.close(4006, "invalid relay nonce");
        return;
      }
      const validRelay = await verifyHmacHex(
        token,
        relayProofMessage(port, extNonce, relayNonce.toLowerCase()),
        relayProof,
      );
      if (!validRelay) {
        lastError = `Relay auth failed on port ${port}`;
        fault = "auth";
        ws.close(4006, "invalid relay proof");
        return;
      }
      const extProof = await hmacHex(
        token,
        extProofMessage(port, relayNonce.toLowerCase(), extNonce),
      );
      entry.state = "auth_sent";
      // The relay has proved the token by now. The name is not part of the proof; an older daemon ignores it.
      entry.sentProfileName = settings.profileName;
      sendJsonTo(entry, { type: "auth.response", proof: extProof, profileName: entry.sentProfileName });
      return;
    }

    if (msg.type === "welcome") {
      // Only a relay that proved the token and got our proof back may open the session.
      if (entry.state !== "auth_sent") {
        ws.close(4006, "welcome before auth");
        return;
      }
      entry.state = "ready";
      if (msg.instanceId) entry.instanceId = msg.instanceId;
      lastError = "";
      fault = "";
      backoffMs = BACKOFF_MIN_MS;
      updateBadge();
      syncProfileName(entry);
      if (entry.keepaliveTimer) clearInterval(entry.keepaliveTimer);
      entry.keepaliveTimer = setInterval(async () => {
        // Calling chrome.runtime.getPlatformInfo() resets Chromium's 30 s MV3 worker idle timer.
        try {
          await chrome.runtime.getPlatformInfo();
        } catch {
          /* ignore */
        }
        sendJsonTo(entry, { type: "ping" });
      }, KEEPALIVE_MS);
      return;
    }

    if (msg.type === "pong") return;

    if (entry.state === "ready" && msg.type === "chunk") {
      const decoded = entry.decoder.push(msg);
      if (decoded.kind === "error" && decoded.reqId !== undefined) {
        sendJsonTo(entry, { type: "res", id: decoded.reqId, ok: false, error: decoded.error });
      }
      if (decoded.kind !== "message") return;
      msg = decoded.message;
    }

    if (entry.state === "ready" && pacingClient.handle(msg)) return;

    if (entry.state === "ready" && msg.type === "req" && msg.id !== undefined) {
      const releaseBusy = tabBusy.hold(msg.params && msg.params.tabId !== undefined ? Number(msg.params.tabId) : undefined);
      try {
        await tabSetsReady;
        if (msg.params && msg.params.tabId !== undefined) {
          entry.touchedTabs.add(Number(msg.params.tabId));
        }
        // Released only when this command settles: a hung command keeps its tab busy, so it is never
        // reused and the session gets a new tab instead.
        const result = await handleRequest(msg);
        if (result && typeof result.tabId === "number") {
          entry.touchedTabs.add(result.tabId);
        }
        sendJsonTo(entry, { type: "res", id: msg.id, ok: true, result });
      } catch (err) {
        sendJsonTo(entry, { type: "res", id: msg.id, ok: false, error: String(err?.message || err) });
      } finally {
        releaseBusy();
      }
    }
  });

  ws.addEventListener("close", (ev) => {
    entry.decoder.clear();
    if (entry.keepaliveTimer) {
      clearInterval(entry.keepaliveTimer);
      entry.keepaliveTimer = null;
    }
    if (connections.get(port) === entry) {
      connections.delete(port);
    }
    if (!isAnyConnected()) {
      lastError = ev.reason && ev.code !== 1000 && ev.code !== 1001 ? ev.reason : WAITING;
      fault = closeFault(ev.code, ev.reason) || fault;
      scheduleScan(nextBackoff());
    }
    updateBadge();
  });

  ws.addEventListener("error", () => {
    if (!isAnyConnected()) lastError = WAITING;
  });
}

async function scanAndConnect() {
  if (scanning) return;
  scanning = true;
  try {
    await loadConfig();
    if (!config.token) {
      lastError = "Not paired yet. Run: browser-control-daemon extension setup";
      updateBadge();
      return;
    }

    const ports = candidatePorts().filter((p) => !connections.has(p));
    const results = await Promise.all(
      ports.map(async (port) => ({ port, info: await probeVersion(port) })),
    );

    let foundAny = false;
    for (const { port, info } of results) {
      if (info) {
        foundAny = true;
        await openRelaySocket(port, info);
      }
    }

    if (!foundAny && !isAnyConnected()) {
      lastError = WAITING;
      updateBadge();
      scheduleScan(nextBackoff());
    }
  } finally {
    scanning = false;
  }
}

// Forward CDP events and child OOPIF detaches through debuggerHub.
chrome.debugger.onEvent.addListener((source, method, params) => {
  debuggerHub.handleDebuggerEvent(source, method, params);
});

chrome.debugger.onDetach.addListener((source, reason) => {
  debuggerHub.handleDebuggerDetach(source, reason);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabCleanup.handleTabRemoved(tabId);
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  // Chrome swapped a tab id. replace() registers the swap synchronously, so a purge of the old id can
  // never drop the session mapping while we wait.
  sessionTabs.replace(addedTabId, removedTabId).catch(() => {});
  // A worker start may still be restoring from storage. Reading ownership or keepOpen first sees an
  // empty set, transfers nothing, and the purge then loses the live tab's state for good.
  tabSetsReady
    .then(() => {
      const wasAgent = agentTabs.has(removedTabId);
      if (wasAgent) {
        agentTabs.add(addedTabId);
        tabCleanup.touchTab(addedTabId);
        if (tabCleanup.keepOpenTabs.has(removedTabId)) tabCleanup.markKeepOpen(addedTabId, true);
        tabCleanup.syncAgentTabFingerprint(addedTabId).catch(() => {});
        tabCleanup.protect(addedTabId).catch(() => {});
        for (const conn of connections.values()) {
          if (conn.touchedTabs.has(removedTabId)) conn.touchedTabs.add(addedTabId);
        }
        saveTabSets().catch(() => {});
      }
      tabCleanup.handleTabReplaced(addedTabId, removedTabId);
    })
    .catch(() => {});
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  windowGroups.handleTabActivated(activeInfo).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  windowGroups.handleTabUpdated(tabId, changeInfo, tab).catch(() => {});
  // Keep the durable fingerprint current across navigations and group/window moves, so an
  // extension reload later validates against the tab's last known state, not its open state.
  if (agentTabs.has(tabId)) tabCleanup.syncAgentTabFingerprint(tabId, tab).catch(() => {});
  // Re-show handoff overlay if the user navigates during a multi-step login/2FA handoff.
  if (changeInfo.status === "complete" && handoffTabs.has(tabId)) {
    const info = handoffTabs.get(tabId);
    if (info.approvalHost !== undefined && hostOfUrl(tab?.url) !== info.approvalHost) {
      handoffClear(tabId, info.handoffId).catch(() => {});
      return;
    }
    info.origin = originOfUrl(tab?.url || info.origin);
    sendHandoffOverlay(tabId, info).catch(() => {});
  }
});

if (chrome.webNavigation?.onCreatedNavigationTarget) {
  chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
    tabSetsReady
      .then(() => windowGroups.handleCreatedNavigationTarget(details))
      .catch(() => {});
  });
}

function parseHandoffNotificationId(notifId) {
  if (typeof notifId !== "string" || !notifId.startsWith(HANDOFF_NOTIF_PREFIX)) return null;
  const rest = notifId.slice(HANDOFF_NOTIF_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep < 0) return null;
  const tabId = Number(rest.slice(0, sep));
  const handoffId = rest.slice(sep + 1);
  return Number.isInteger(tabId) && handoffId !== "" ? { tabId, handoffId } : null;
}

if (chrome.notifications?.onClicked) {
  chrome.notifications.onClicked.addListener((notifId) => {
    const parsed = parseHandoffNotificationId(notifId);
    if (!parsed) return;
    if (handoffTabs.get(parsed.tabId)?.approvalHost !== undefined) windowGroups.expandGroupForTab(parsed.tabId).catch(() => {});
    else completeHandoff(parsed.tabId, parsed.handoffId).catch(() => {});
  });
}

if (chrome.notifications?.onButtonClicked) {
  chrome.notifications.onButtonClicked.addListener((notifId) => {
    const parsed = parseHandoffNotificationId(notifId);
    if (parsed) completeHandoff(parsed.tabId, parsed.handoffId).catch(() => {});
  });
}

if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    let touched = false;
    const merged = { ...settings };
    for (const key of SETTINGS_KEYS) {
      if (key in changes) {
        merged[key] = changes[key].newValue;
        touched = true;
      }
    }
    if (touched) {
      settings = normalizeSettings(merged);
      scheduleIdleSweepTimer();
      for (const entry of connections.values()) syncProfileName(entry);
      if ("groupName" in changes || "groupColor" in changes) windowGroups.refreshAllAgentGroups().catch(() => {});
    }
  });
}

function setLentBadge(tabId) {
  const text = config.mode === "lent" && lentTabs.has(tabId) ? "ON" : "";
  try {
    chrome.action.setBadgeText?.({ tabId, text })?.catch?.(() => {});
  } catch {
    /* tab may be gone */
  }
}

async function toggleLend(tabId) {
  if (lentTabs.has(tabId)) {
    lentTabs.delete(tabId);
    await debuggerHub.detachTab(tabId);
  } else {
    lentTabs.add(tabId);
  }
  await saveTabSets();
  setLentBadge(tabId);
  return lentTabs.has(tabId);
}

try {
  chrome.action.setBadgeBackgroundColor?.({ color: "#2563eb" })?.catch?.(() => {});
} catch {
  /* ignore */
}
tabSetsReady.then(() => lentTabs.forEach(setLentBadge)).catch(() => {});

// Chrome reports a rename on every keystroke; act once the user has stopped typing.
const groupEditTimers = new Map();
chrome.tabGroups?.onUpdated?.addListener((group) => {
  clearTimeout(groupEditTimers.get(group.id));
  groupEditTimers.set(
    group.id,
    setTimeout(() => {
      groupEditTimers.delete(group.id);
      windowGroups.handleGroupUpdated(group).catch(() => {});
    }, 800),
  );
});

// Popup and content-overlay messages.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    await tabSetsReady;
    if (msg?.type === "bc:handoff-done") {
      const tabId = typeof sender?.tab?.id === "number" ? sender.tab.id : Number(msg.tabId);
      if (Number.isInteger(tabId)) {
        await completeHandoff(tabId, msg.handoffId);
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg?.type === "bc:approval-decision") {
      sendResponse(await decideApproval(msg, sender));
      return;
    }

    if (msg.type === "status") {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const activeId = activeTab?.id;
      const ports = connectedPorts();
      const activeHandoffs = [];
      for (const [tid, info] of handoffTabs) {
        // The popup shows an approval as its own Allow/Deny card.
        if (info.approvalHost !== undefined) continue;
        activeHandoffs.push({ tabId: tid, handoffId: info.handoffId, message: info.message, origin: info.origin });
      }
      sendResponse({
        connected: ports.length > 0,
        ports,
        lastError,
        port: ports[0] || config.port,
        hasToken: Boolean(config.token),
        mode: config.mode,
        attachedCount: debuggerHub.size(),
        activeTabId: activeId,
        activeTabLent: typeof activeId === "number" ? lentTabs.has(activeId) : false,
        agentTabCount: agentTabs.size,
        settings: { ...settings },
        handoffs: activeHandoffs,
        notice: currentNotice(),
      });
    } else if (msg.type === "setMode") {
      config.mode = msg.mode === "lent" ? "lent" : "all";
      await chrome.storage.local.set({ mode: config.mode });
      lentTabs.forEach(setLentBadge);
      updateBadge();
      sendResponse({ ok: true, mode: config.mode });
    } else if (msg.type === "setSettings") {
      // A just-started worker still holds defaults; saving over them would wipe the stored settings.
      if (!configLoaded) await loadConfig();
      const patch = { ...(msg.settings || {}) };
      if (!isPopupSender(sender, chrome.runtime.getURL("popup.html"))) delete patch.approvals;
      const before = settings.approvals;
      settings = normalizeSettings({ ...settings, ...patch });
      await chrome.storage.local.set({ ...settings });
      if (settings.approvals !== before) {
        // Auto answers what is already waiting. Back to Ask also ends the payment approvals still running.
        const summary = await pacingClient.request("summary");
        if (settings.approvals === "ask") for (const p of summary?.payments ?? []) await pacingClient.request("denyPayment", p.host);
      }
      scheduleIdleSweepTimer();
      sendResponse({ ok: true, settings: { ...settings } });
    } else if (msg.type === "completeHandoff" && typeof msg.tabId === "number") {
      // The popup must name the handoff it showed, so a stale popup cannot finish a newer one.
      const res = await completeHandoff(msg.tabId, typeof msg.handoffId === "string" ? msg.handoffId : "");
      sendResponse(res);
    } else if (msg.type === "toggleLend" && typeof msg.tabId === "number") {
      sendResponse({ ok: true, lent: await toggleLend(msg.tabId) });
    } else if (msg.type === "viewAgentTabs") {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = firstAgentTab(await chrome.tabs.query({}), (id) => agentTabs.has(id), activeTab?.windowId);
      if (tab) await windowGroups.expandGroupForTab(tab.id);
      sendResponse({ ok: true, tabId: tab?.id ?? null });
    } else if (msg.type === "closeAgentTabs") {
      sendResponse({ ok: true, closed: await tabCleanup.closeAllAgentTabs() });
    } else if (msg.type === "pacing") {
      const fromPopup = isPopupSender(sender, chrome.runtime.getURL("popup.html"));
      sendResponse(fromPopup ? { ok: true, summary: await pacingClient.request(msg.action, msg.host) } : { ok: false });
    } else if (msg.type === "detachAll") {
      await debuggerHub.detachAll();
      sendResponse({ ok: true });
    } else if (msg.type === "pair") {
      await chrome.storage.local.set({ port: Number(msg.port || DEFAULT_PORT), token: String(msg.token || "").trim() });
      fault = "";
      closeAllConnections();
      backoffMs = BACKOFF_MIN_MS;
      await scanAndConnect();
      sendResponse({ ok: true });
    } else if (msg.type === "reconnect") {
      fault = "";
      closeAllConnections();
      backoffMs = BACKOFF_MIN_MS;
      await scanAndConnect();
      sendResponse({ ok: true });
    }
  })();
  return true;
});

// 30 s is Chrome's minimum alarm period (Chrome 120+); it bounds how long a freshly started daemon waits for us.
chrome.alarms.create("bc-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "bc-keepalive") {
    scanAndConnect().catch(() => {});
    tabCleanup.runIdleSweep().catch(() => {});
    // Pushes keep the dot current; this catches requests that expired and daemons that never push.
    if (isAnyConnected()) pacingClient.request("summary").catch(() => {});
    return;
  }
  // Handoff expiry: bc-handoff-expiry:<tabId>:<handoffId>
  const parts = String(alarm.name || "").split(":");
  if (parts[0] === "bc-handoff-expiry" && parts.length === 3) {
    const tabId = Number(parts[1]);
    const handoffId = parts.slice(2).join(":");
    const entry = handoffTabs.get(tabId);
    if (entry?.handoffId === handoffId) expireHandoff(tabId, handoffId);
  }
});

chrome.runtime.onStartup.addListener(() => {
  // Tab IDs recycle across browser restarts, so clear any persisted debugger attachments first.
  debuggerHub.clearPersisted().catch(() => {});
  scanAndConnect().catch(() => {});
});
chrome.runtime.onInstalled.addListener((details) => {
  (async () => {
    await scanAndConnect();
    if (details?.reason !== "install") return;
    // A scan already in flight returns early, so read the token directly.
    await loadConfig();
    if (!config.token) await chrome.tabs.create({ url: chrome.runtime.getURL("popup.html#connection") });
  })().catch(() => {});
});
scanAndConnect().catch(() => {});
// An earlier build cleared the popup with setPopup; make sure the manifest default is back.
try {
  chrome.action.setPopup?.({ popup: "popup.html" })?.catch?.(() => {});
} catch {
  /* ignore */
}
