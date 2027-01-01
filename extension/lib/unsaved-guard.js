// Unsaved-work guard: before a tab is navigated, reloaded, or closed, probe the page
// from the extension without touching it. A page the probe finds guarded stops the
// action with a clear UNSAVED_WORK error before anything unloads, so detected work
// never reaches Chrome's "Leave site?" prompt. An explicit leave discards the work
// on tabs Browser Control opened, through the debugger dialog path: when arming
// succeeds the dialog is delivered here instead of shown, and no tab is brought
// forward. Residual: dirty state kept only in page JavaScript under an
// addEventListener handler is invisible to the probe and can still prompt in
// headed Chrome when leave is not armed.
// The probe logic mirrors src/unsaved.ts (the CDP-side probe); keep the two in sync.

/**
 * Runs inside the page. Self-contained on purpose: chrome.scripting serializes this
 * function, so it cannot close over module state. Returns counts only, never values.
 */
export function probeUnsavedInPage() {
  let dirtyCount = 0;
  const els = document.querySelectorAll("input,textarea,select");
  for (const el of els) {
    const type = String(el.type || "").toLowerCase();
    if (type === "hidden" || type === "submit" || type === "button" || type === "reset" || type === "file" || type === "image") continue;
    // Captcha widgets fill these token fields themselves, with no user input.
    if (/^(g-recaptcha|h-captcha|cf-turnstile)-response$/.test(el.name)) continue;
    let dirty = false;
    if (type === "checkbox" || type === "radio") {
      dirty = el.checked !== el.defaultChecked;
    } else if (el.tagName === "SELECT") {
      // A select with no explicit selected attribute defaults to its first option
      // (selectedness), while every option's defaultSelected stays false. Compare
      // indices against that implicit default, or every such select reads dirty.
      const opts = [...el.options];
      const defaultIndex = Math.max(0, opts.findIndex((o) => o.defaultSelected));
      dirty = el.selectedIndex !== defaultIndex;
    } else {
      dirty = el.value !== el.defaultValue;
    }
    if (dirty) dirtyCount++;
  }
  let editablePresent = false;
  for (const el of document.querySelectorAll('[contenteditable=""],[contenteditable="true"]')) {
    if (String(el.textContent || "").trim() !== "") {
      editablePresent = true;
      break;
    }
  }
  let href = "";
  try {
    href = location.href;
  } catch {
    /* no location in this world */
  }
  return { probed: true, dirtyCount, editablePresent, href };
}

/** Runs in the page main world. Self-contained like probeUnsavedInPage. */
export function probeBeforeUnloadHandlerInPage() {
  try {
    return typeof window.onbeforeunload === "function";
  } catch {
    return false;
  }
}

const UNPROBED = { probed: false, guarded: false, reasons: [], dirtyCount: 0, handlerPresent: false, editablePresent: false, href: "" };

/** The one guarded rule, shared with src/unsaved.ts. Handler presence alone never guards. */
export function guardedReasons(dirtyCount, editablePresent, handlerPresent) {
  const reasons = [];
  if (dirtyCount > 0) reasons.push("unsaved-form-fields");
  if (handlerPresent && editablePresent) reasons.push("unsaved-editor-content");
  return reasons;
}

/**
 * Enumerate beforeunload listeners through the debugger hub, which sees
 * addEventListener handlers that neither world probe can observe. Best-effort:
 * any failure reads as no listener found. The hub keeps the attachment alive on
 * its idle timer, so nothing is detached here.
 */
async function enumerateBeforeUnloadListener(hub, tabId) {
  try {
    await hub.ensureAttached(tabId);
    const win = await hub.sendCommand(tabId, "Runtime.evaluate", { expression: "window", returnByValue: false });
    const objectId = win?.result?.objectId;
    if (!objectId) return false;
    const listed = await hub.sendCommand(tabId, "DOMDebugger.getEventListeners", { objectId, depth: 1 });
    return listed?.listeners?.some((l) => l.type === "beforeunload") === true;
  } catch {
    return false;
  }
}

/**
 * Probe one tab. Any scripting failure reads as unprobed, never as clean.
 * Passes: dirty-form check in the isolated world (invisible to the page), a
 * handler check in the main world (an isolated world cannot see a
 * `window.onbeforeunload =` handler the page set in its own world; verified in
 * Chrome for Testing), and listener enumeration through the debugger hub when
 * one is supplied (addEventListener handlers). Guarded means: dirty fields, or
 * editor content under a handler. A handler on a clean page does not guard.
 * Residual: JS-only dirty state with no form/editor signal stays invisible.
 */
export async function probeUnsaved(chromeApi = globalThis.chrome, tabId, hub = null) {
  try {
    if (typeof chromeApi?.scripting?.executeScript !== "function") return { ...UNPROBED };
    const results = await chromeApi.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: probeUnsavedInPage,
    });
    const result = results?.[0]?.result;
    if (!result || result.probed !== true) return { ...UNPROBED };
    const dirtyCount = Number(result.dirtyCount) || 0;
    const editablePresent = result.editablePresent === true;
    let handlerPresent = false;
    try {
      const handlerResults = await chromeApi.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: probeBeforeUnloadHandlerInPage,
      });
      handlerPresent = handlerResults?.[0]?.result === true;
    } catch {
      /* handler check is best-effort once the form probe succeeded */
    }
    // Listener enumeration attaches the debugger, so it runs only when its answer
    // can change the outcome: handler presence matters only alongside editor
    // content. On ordinary form pages the probe stays attach-free and fast.
    if (!handlerPresent && hub && editablePresent) {
      handlerPresent = await enumerateBeforeUnloadListener(hub, tabId);
    }
    const reasons = guardedReasons(dirtyCount, editablePresent, handlerPresent);
    return {
      probed: true,
      guarded: reasons.length > 0,
      reasons,
      dirtyCount,
      handlerPresent,
      editablePresent,
      href: typeof result.href === "string" ? result.href : "",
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
  { tabId, leave = false, action = "navigate", isAgentTab = () => false, hub = null },
) {
  const probe = await probeUnsaved(chromeApi, tabId, hub);
  const decision = unsavedDecision({ probe, leave, agentOwned: isAgentTab(tabId) === true, tabId, action });
  if (!decision.allow) throw codedError(decision.code, decision.message);
  return probe;
}

/**
 * Arm the debugger dialog path for an explicit leave: attach, verify Page is
 * actually enabled, then auto-accept only beforeunload dialogs so the dialog is
 * delivered here instead of shown by Chrome and the background tab is not brought
 * forward. Returns an unsubscribe function. If arming
 * fails for any reason this throws a coded REFUSED error instead of letting the caller
 * proceed blind into a possible Chrome UI box.
 */
export async function armLeaveDialogs(hub, tabId) {
  let unsubscribe;
  try {
    await hub.ensureAttached(tabId);
    // Attach alone is not proof Page is on: the hub tolerates a failed Page.enable
    // so dialog probing can surface an already-open dialog. Leave arming cannot
    // tolerate it, because without Page enabled a beforeunload dialog goes to
    // Chrome UI instead of the hub. Enable explicitly and fail here if it refuses.
    await hub.sendCommand(tabId, "Page.enable", {});
    unsubscribe = hub.subscribeDialogOpening(tabId, (info) => {
      if (info?.type !== "beforeunload") return;
      hub.sendCommand(tabId, "Page.handleJavaScriptDialog", { accept: true }, { allowWhileDialog: true }).catch(() => {});
    });
  } catch (err) {
    throw codedError(
      "REFUSED",
      `REFUSED: could not arm dialog handling for tab ${tabId} (${err?.message || err}); refusing to leave it blind. ` +
        `Save or discard the work on the page yourself, then retry.`,
    );
  }
  return typeof unsubscribe === "function" ? unsubscribe : () => {};
}
