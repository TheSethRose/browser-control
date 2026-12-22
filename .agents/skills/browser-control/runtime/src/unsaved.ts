/**
 * Unsaved-work probe for the CDP backend, mirroring extension/lib/unsaved-guard.js.
 * Keep the two probes in sync: both report reason codes only, never field values.
 *
 * The CDP backend cannot tell which tabs it opened, so ownership is unknown here:
 * a guarded page stops the action unless the caller explicitly passes leave, and an
 * unprobed page (restricted scheme, no script context) is allowed through so those
 * pages keep working. The extension backend is stricter because it tracks ownership.
 */

export type UnsavedProbe = {
  readonly probed: boolean;
  readonly guarded: boolean;
  readonly reasons: readonly string[];
  readonly dirtyCount: number;
};

export const UNPROBED: UnsavedProbe = { probed: false, guarded: false, reasons: [], dirtyCount: 0 };

/** Self-contained page probe. Returns a JSON string so CDP and extension callers share the shape. */
export const UNSAVED_PROBE_EXPRESSION = `(()=>{const reasons=[];let dirtyCount=0;try{if(window.onbeforeunload)reasons.push("beforeunload-handler");}catch(e){}const els=document.querySelectorAll("input,textarea,select");for(const el of els){const type=String(el.type||"").toLowerCase();if(type==="hidden"||type==="submit"||type==="button"||type==="reset"||type==="file"||type==="image")continue;let dirty=false;if(type==="checkbox"||type==="radio"){dirty=el.checked!==el.defaultChecked;}else if(el.tagName==="SELECT"){dirty=[...el.options].some((o)=>o.selected!==o.defaultSelected);}else{dirty=el.value!==el.defaultValue;}if(dirty)dirtyCount++;}if(dirtyCount>0)reasons.push("unsaved-form-fields");return JSON.stringify({probed:true,guarded:reasons.length>0,reasons,dirtyCount,href:location.href});})()`;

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

export function parseUnsavedProbe(value: unknown): UnsavedProbe {
  if (typeof value !== "string") return UNPROBED;
  try {
    const parsed = JSON.parse(value) as { probed?: unknown; guarded?: unknown; reasons?: unknown; dirtyCount?: unknown };
    if (parsed.probed !== true) return UNPROBED;
    return {
      probed: true,
      guarded: parsed.guarded === true,
      reasons: Array.isArray(parsed.reasons) ? parsed.reasons.map(String) : [],
      dirtyCount: Number(parsed.dirtyCount) || 0,
    };
  } catch {
    return UNPROBED;
  }
}

/**
 * Refusal message for a guarded page on the CDP backend, or null when the action may
 * proceed. `leave` is the explicit discard choice (CLI --leave / op input leave:true).
 */
export function unsavedRefusal(probe: UnsavedProbe, action: string, leave: boolean): string | null {
  if (!probe.probed || !probe.guarded) return null;
  if (leave) return null;
  return (
    `UNSAVED_WORK: this page has unsaved changes (${probe.reasons.join(", ")}); refusing to ${action} it. ` +
    `Save the work on the page first, then retry, or rerun with leave:true (CLI: --leave) to discard it.`
  );
}
