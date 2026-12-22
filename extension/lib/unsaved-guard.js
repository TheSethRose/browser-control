// Unsaved-work guard: before a tab is navigated, reloaded, or closed, probe the page
// from the extension without touching it. A guarded page stops the action with a clear
// UNSAVED_WORK error instead of letting Chrome put a "Leave site?" box on a background
// tab. An explicit leave discards the work on tabs Browser Control opened, through the
// debugger dialog path so Chrome never shows the box or brings the tab forward.
// The probe logic mirrors src/unsaved.ts (the CDP-side probe); keep the two in sync.

/**
 * Runs inside the page. Self-contained on purpose: chrome.scripting serializes this
 * function, so it cannot close over module state. Returns reason codes only, never
 * field values.
 */
export function probeUnsavedInPage() {
  const reasons = [];
  let dirtyCount = 0;
  try {
    if (window.onbeforeunload) reasons.push("beforeunload-handler");
  } catch {
    /* cross-origin induced failure: fall through to the form check */
  }
  const els = document.querySelectorAll("input,textarea,select");
  for (const el of els) {
    const type = String(el.type || "").toLowerCase();
    if (type === "hidden" || type === "submit" || type === "button" || type === "reset" || type === "file" || type === "image") continue;
    let dirty = false;
    if (type === "checkbox" || type === "radio") {
      dirty = el.checked !== el.defaultChecked;
    } else if (el.tagName === "SELECT") {
      dirty = [...el.options].some((o) => o.selected !== o.defaultSelected);
    } else {
      dirty = el.value !== el.defaultValue;
    }
    if (dirty) dirtyCount++;
  }
  if (dirtyCount > 0) reasons.push("unsaved-form-fields");
  return { probed: true, guarded: reasons.length > 0, reasons, dirtyCount };
}

/** Runs in the page main world. Self-contained like probeUnsavedInPage. */
export function probeBeforeUnloadHandlerInPage() {
  try {
    return typeof window.onbeforeunload === "function";
  } catch {
    return false;
  }
}

const UNPROBED = { probed: false, guarded: false, reasons: [], dirtyCount: 0 };

/**
 * Probe one tab. Any scripting failure reads as unprobed, never as clean.
 * Two passes: the dirty-form check runs in the isolated world (invisible to the
 * page), and a handler-only check runs in the main world because an isolated
 * world cannot see a `window.onbeforeunload =` handler the page set in its own
 * world (verified in Chrome for Testing). addEventListener guards with JS-only
 * dirty state are visible in neither world and remain a known residual.
 */
export async function probeUnsaved(chromeApi = globalThis.chrome, tabId) {
  try {
    if (typeof chromeApi?.scripting?.executeScript !== "function") return { ...UNPROBED };
    const results = await chromeApi.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: probeUnsavedInPage,
    });
    const result = results?.[0]?.result;
    if (!result || result.probed !== true) return { ...UNPROBED };
    const reasons = Array.isArray(result.reasons) ? result.reasons.map(String) : [];
    let dirtyCount = Number(result.dirtyCount) || 0;
    try {
      const handlerResults = await chromeApi.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: probeBeforeUnloadHandlerInPage,
      });
      if (handlerResults?.[0]?.result === true && !reasons.includes("beforeunload-handler")) {
        reasons.push("beforeunload-handler");
      }
    } catch {
      /* handler check is best-effort once the form probe succeeded */
    }
    return {
      probed: true,
      guarded: reasons.length > 0,
      reasons,
      dirtyCount,
    };
  } catch {
    return { ...UNPROBED };
  }
}

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Pure decision so tests can pin the wording. `agentOwned` is the extension's own
 * agent-tab set membership: tabs it did not open (the user's own, shared/lent, or
 * unattributed) are never silently left, and an explicit leave does not override that.
 */
export function unsavedDecision({ probe, leave = false, agentOwned = false, tabId, action = "navigate" }) {
  const what = probe?.probed ? probe.reasons.join(", ") : "unknown";
  if (!probe?.probed) {
    if (agentOwned) return { allow: true };
    return {
      allow: false,
      code: "UNSAVED_WORK",
      message:
        `UNSAVED_WORK: could not check tab ${tabId} for unsaved changes, and Browser Control did not open it; ` +
        `refusing to ${action} it blind. Look at the tab first, and save or discard the work there yourself.`,
    };
  }
  if (!probe.guarded) return { allow: true };
  if (leave && agentOwned) return { allow: true };
  if (leave && !agentOwned) {
    return {
      allow: false,
      code: "REFUSED",
      message:
        `REFUSED: --leave was given for tab ${tabId}, but Browser Control did not open it, so it will not discard ` +
        `unsaved work there (${what}). Leave that tab yourself if the work should be discarded.`,
    };
  }
  if (agentOwned) {
    return {
      allow: false,
      code: "UNSAVED_WORK",
      message:
        `UNSAVED_WORK: tab ${tabId} has unsaved changes (${what}); refusing to ${action} it. ` +
        `Save the work on the page first, then retry, or rerun with --leave to discard it.`,
    };
  }
  return {
    allow: false,
    code: "UNSAVED_WORK",
    message:
      `UNSAVED_WORK: tab ${tabId} has unsaved changes (${what}); refusing to ${action} a tab Browser Control did not open. ` +
      `Save the work there yourself; Browser Control never leaves a page like this silently.`,
  };
}

/** Probe + decide in one call. Throws a coded error when the action must stop. */
export async function assertMayLeaveUnsaved(
  chromeApi,
  { tabId, leave = false, action = "navigate", isAgentTab = () => false },
) {
  const probe = await probeUnsaved(chromeApi, tabId);
  const decision = unsavedDecision({ probe, leave, agentOwned: isAgentTab(tabId) === true, tabId, action });
  if (!decision.allow) throw codedError(decision.code, decision.message);
  return probe;
}

/**
 * Arm the debugger dialog path for an explicit leave: attach (the hub enables Page on
 * attach), then auto-accept only beforeunload dialogs so Chrome shows no box and the
 * background tab is not brought forward. Returns an unsubscribe function. If the
 * debugger cannot attach, the returned function is a no-op and the caller's action
 * proceeds the ordinary way.
 */
export async function armLeaveDialogs(hub, tabId) {
  try {
    await hub.ensureAttached(tabId);
  } catch {
    return () => {};
  }
  const unsubscribe = hub.subscribeDialogOpening(tabId, (info) => {
    if (info?.type !== "beforeunload") return;
    hub.sendCommand(tabId, "Page.handleJavaScriptDialog", { accept: true }, { allowWhileDialog: true }).catch(() => {});
  });
  return typeof unsubscribe === "function" ? unsubscribe : () => {};
}
