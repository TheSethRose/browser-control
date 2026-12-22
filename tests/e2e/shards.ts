// E2E sections in the order a full run executes them, and the CI shards that split them.
// `BC_E2E_SHARD=<name>` runs only that shard's sections (still in this order) after the shared setup.

export const SECTIONS = [
  "nav",
  "shadow-dom",
  "iframes",
  "file-input",
  "hash-link",
  "confirm-dialog",
  "alert-dialog",
  "popup",
  "challenge",
  "challenge-wall",
  "handoff-timeout",
  "handoff-continue",
  "handoff-modal",
  "handoff-password-manager",
  "restricted-page",
  "refused-new-tab",
  "close-tab",
  "unsaved-nav",
  "tab-ownership-reload",
  "session-reuse",
  "natural-fill-1",
  "natural-fill-2",
  "natural-fill-3",
  "natural-fill-4",
  "natural-fill-5",
  "natural-type-600",
  "payment-approval",
  "site-pacing",
  "busy-page-rerun",
  "recipe",
  "backends-file",
  "pacing",
  "stale-extension",
] as const;

export type Section = (typeof SECTIONS)[number];

// Every functional section reads or leaves state on the fixture tab the one before it used, and
// backends-file evals the first fixture tab `tabs` lists, so they all stay in one shard. Each
// fill run, the long type, the busy-page rerun, recipe and pacing open and close their own tab.
export const SHARDS: Record<string, readonly Section[]> = {
  functional: [
    "nav",
    "shadow-dom",
    "iframes",
    "file-input",
    "hash-link",
    "confirm-dialog",
    "alert-dialog",
    "popup",
    "challenge",
    "challenge-wall",
    "handoff-timeout",
    "handoff-continue",
    "handoff-modal",
    "handoff-password-manager",
    "restricted-page",
    "refused-new-tab",
    "close-tab",
    "unsaved-nav",
    "tab-ownership-reload",
    "session-reuse",
    "backends-file",
    "stale-extension",
  ],
  "fill-a": ["natural-fill-1", "natural-fill-2"],
  "fill-b": ["natural-fill-3", "natural-fill-4"],
  "fill-c": ["natural-fill-5", "busy-page-rerun", "recipe"],
  "type-long": ["natural-type-600", "payment-approval", "site-pacing"],
  // One shard: its timing checks are judged against a fast-step baseline from its first fill, and
  // pacing-all-trusted and the wall-clock totals sum events from every part.
  pacing: ["pacing"],
};

export const SHARD_ENV = "BC_E2E_SHARD";

/** Sections to run, in full-run order: all of them when no shard is named. */
export function selectSections(shard: string | undefined): Section[] | { error: string } {
  if (shard === undefined || shard === "") return [...SECTIONS];
  const picked = SHARDS[shard];
  if (!picked) return { error: `unknown ${SHARD_ENV}=${shard}; known: ${Object.keys(SHARDS).join(", ")}` };
  return SECTIONS.filter((s) => picked.includes(s));
}
