/**
 * Unsaved-work probe for the CDP backend, mirroring extension/lib/unsaved-guard.js.
 * Keep the two probes in sync: both report reason codes only, never field values.
 *
 * Guarded means the page would lose work if unloaded: dirty form fields, or editor
 * content on a page that also carries a beforeunload handler. A handler by itself
 * never refuses: most handlers only prompt when the page's own dirty flag is set,
 * and a clean page must stay navigable. Ownership on CDP is "created through
 * Target.createTarget in this process" (see session.ts): a guarded page on any other
 * tab always refuses, even with leave, because discarding there is the user's call.
 * An unprobed page (restricted scheme, no script context) is allowed through so
 * those pages keep working.
 */

export type UnsavedProbe = {
  readonly probed: boolean;
  readonly guarded: boolean;
  readonly reasons: readonly string[];
  readonly dirtyCount: number;
  readonly handlerPresent: boolean;
  readonly editablePresent: boolean;
  readonly href?: string;
};

export const UNPROBED: UnsavedProbe = {
  probed: false,
  guarded: false,
  reasons: [],
  dirtyCount: 0,
  handlerPresent: false,
  editablePresent: false,
  href: "",
};

/** Self-contained page probe. Returns a JSON string so CDP and extension callers share the shape. */
export const UNSAVED_PROBE_EXPRESSION = `(()=>{let dirtyCount=0;const els=document.querySelectorAll("input,textarea,select");for(const el of els){const type=String(el.type||"").toLowerCase();if(type==="hidden"||type==="submit"||type==="button"||type==="reset"||type==="file"||type==="image")continue;if(/^(g-recaptcha|h-captcha|cf-turnstile)-response$/.test(el.name))continue;let dirty=false;if(type==="checkbox"||type==="radio"){dirty=el.checked!==el.defaultChecked;}else if(el.tagName==="SELECT"){const opts=[...el.options];const di=Math.max(0,opts.findIndex((o)=>o.defaultSelected));dirty=el.selectedIndex!==di;}else{dirty=el.value!==el.defaultValue;}if(dirty)dirtyCount++;}let editablePresent=false;for(const el of document.querySelectorAll('[contenteditable=""],[contenteditable="true"]')){if(String(el.textContent||"").trim()!==""){editablePresent=true;break;}}let handlerPresent=false;try{handlerPresent=typeof window.onbeforeunload==="function";}catch(e){}return JSON.stringify({probed:true,dirtyCount,editablePresent,handlerPresent,href:location.href});})()`;

/** The one guarded rule, shared by both backends: dirty forms, or editor content under a handler. */
export function guardedFromParts(dirtyCount: number, editablePresent: boolean, handlerPresent: boolean): string[] {
  const reasons: string[] = [];
  if (dirtyCount > 0) reasons.push("unsaved-form-fields");
  if (handlerPresent && editablePresent) reasons.push("unsaved-editor-content");
  return reasons;
}

/** Upgrade a probe with handler presence found by listener enumeration (addEventListener guards). */
export function withHandlerPresent(probe: UnsavedProbe): UnsavedProbe {
  if (!probe.probed || probe.handlerPresent) return probe;
  const reasons = guardedFromParts(probe.dirtyCount, probe.editablePresent, true);
  return { ...probe, handlerPresent: true, guarded: reasons.length > 0, reasons };
}

export function parseUnsavedProbe(value: unknown): UnsavedProbe {
  if (typeof value !== "string") return UNPROBED;
  try {
    const parsed = JSON.parse(value) as {
      probed?: unknown;
      dirtyCount?: unknown;
      editablePresent?: unknown;
      handlerPresent?: unknown;
    };
    if (parsed.probed !== true) return UNPROBED;
    const dirtyCount = Number(parsed.dirtyCount) || 0;
    const editablePresent = parsed.editablePresent === true;
    const handlerPresent = parsed.handlerPresent === true;
    const reasons = guardedFromParts(dirtyCount, editablePresent, handlerPresent);
    return {
      probed: true,
      guarded: reasons.length > 0,
      reasons,
      dirtyCount,
      handlerPresent,
      editablePresent,
      href: typeof (parsed as { href?: unknown }).href === "string" ? ((parsed as { href?: unknown }).href as string) : "",
    };
  } catch {
    return UNPROBED;
  }
}

/** Current href out of a probe payload, for same-document (hash-only) detection. */
export function probeHref(value: unknown): string {
  if (typeof value !== "string") return "";
  try {
    const parsed = JSON.parse(value) as { href?: unknown };
    return typeof parsed.href === "string" ? parsed.href : "";
  } catch {
    return "";
  }
}

/**
 * Refusal message for a guarded page, or null when the action may proceed. `leave`
 * is the explicit discard choice (CLI --leave / op input leave:true); it is honored
 * only on tabs Browser Control created. `agentOwned` is that ownership answer.
 */
export function unsavedRefusal(
  probe: UnsavedProbe,
  action: string,
  leave: boolean,
  agentOwned = false,
): string | null {
  if (!probe.probed || !probe.guarded) return null;
  const what = probe.reasons.join(", ");
  if (leave && agentOwned) return null;
  if (leave && !agentOwned) {
    return (
      `REFUSED: leave was given to ${action} this page, but this tab was not opened through Browser Control, ` +
      `so it will not discard unsaved work there (${what}). Leave that tab yourself if the work should be discarded.`
    );
  }
  if (agentOwned) {
    return (
      `UNSAVED_WORK: this page has unsaved changes (${what}); refusing to ${action} it. ` +
      `Save the work on the page first, then retry, or rerun with leave:true (CLI: --leave) to discard it.`
    );
  }
  return (
    `UNSAVED_WORK: this page has unsaved changes (${what}); refusing to ${action} a tab Browser Control did not open. ` +
    `Save the work there yourself; Browser Control never leaves a page like this silently.`
  );
}
