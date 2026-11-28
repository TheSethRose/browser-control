/**
 * Recipes: a saved routine of `do` steps for one page, replayed later without the model, but only
 * when the page is an exact match (same site, same normalised path, same full set of controls).
 * Stored under ~/.config/browser-control/recipes/<site>/<name>.json (dir 0700, file 0600).
 * Steps target controls by label, never by ref, and secret values are only ever stored as {{param}}.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { SECRET_KEY } from "./flows";

// Whole words only: the flow pattern is for URL parameter names and would refuse labels like "Shipping" or "Design".
export const SECRET_LABEL =
  /\b(token|api[ -]?key|key|sig|signature|session|password|passwd|passcode|secret|csrf|auth|otp|pin|cvv|cvc|card|cookie|ssn)\b/i;

export type Control = { label: string; role: string; type?: string };
export type PageControl = Control & { ref: string; secure: boolean };
export type RecipePage = { site: string; path: string; controls: PageControl[] };

export type Recipe = {
  version: 1;
  name: string;
  site: string;
  path: string;
  fingerprint: string;
  controlCount: number;
  controls: Control[];
  steps: unknown[];
  params: Array<{ name: string; example?: string }>;
  createdAt: string;
  lastRunAt?: string;
  runs: number;
};

export type RecipeMatch = { exact: boolean; usable: boolean; diffs: string[] };

const PARAM_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,23}$/;
const PLACEHOLDER_ONLY = /^\{\{[a-zA-Z_][a-zA-Z0-9_]{0,23}\}\}$/;
const TYPEABLE = /^(textbox|searchbox|combobox|spinbutton|listbox)$/;

export function defaultRecipesDir(): string {
  const cfg = process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config");
  return join(cfg, "browser-control", "recipes");
}

export function safeRecipeName(name: string): string {
  if (!/^[a-z0-9-]{1,40}$/.test(name)) throw new Error(`INPUT_INVALID: recipe name must match [a-z0-9-]{1,40}, got "${name}"`);
  return name;
}

function siteDirName(site: string): string {
  const s = site.trim().toLowerCase().replace(/:/g, "_");
  if (!/^[a-z0-9._-]+$/.test(s) || s.includes("..")) throw new Error(`INPUT_INVALID: unsafe site "${site}"`);
  return s;
}

/**
 * The URL path with ids replaced, so /orders/123 and /orders/456 share a recipe: all-digit segments
 * become ":n"; UUIDs, hex runs of 8+ with a digit, and 16+ char tokens mixing letters and digits
 * become ":id". The query and hash are ignored, and a trailing slash is dropped.
 */
export function normalizeRecipePath(pathname: string): string {
  const parts = pathname.split("/").filter(Boolean).map((seg) => {
    if (/^\d+$/.test(seg)) return ":n";
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return ":id";
    if (/^[0-9a-f]{8,}$/i.test(seg) && /\d/.test(seg)) return ":id";
    if (/^[A-Za-z0-9_-]{16,}$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg)) return ":id";
    return seg;
  });
  return `/${parts.join("/")}`;
}

/** Controls from a `__bc.snapshot({ within: "body", full: true })` listing; values are never kept. */
export function parseControls(snapshot: string): PageControl[] {
  const out: PageControl[] = [];
  for (const line of snapshot.split("\n")) {
    const m = /^- (\S+)(?: "([^"]*)")? \[(e\d+)\]( \[type=([\w-]+)\])?(.*)$/.exec(line);
    if (!m) continue;
    const type = m[5];
    out.push({ label: m[2] ?? "", role: m[1]!, ...(type ? { type } : {}), ref: m[3]!, secure: /\[[^\]"]*\bsecure\b[^\]"]*\]/.test(m[6] ?? "") });
  }
  return out;
}

const keyOf = (c: Control) => `${c.role}\0${c.label}\0${c.type ?? ""}`;
const describe = (c: Control) => `${c.role} "${c.label}"${c.type ? ` [type=${c.type}]` : ""}`;

export function fingerprintOf(controls: Control[]): string {
  const keys = controls.map(keyOf).sort();
  return createHash("sha256").update(keys.join("\n")).digest("hex").slice(0, 16);
}

/** `exact`: the whole control set is unchanged. `usable`: every touched control is there once, but the page differs. */
export function matchRecipe(recipe: Recipe, page: RecipePage): RecipeMatch {
  const diffs: string[] = [];
  if (recipe.site !== page.site) diffs.push(`site is ${page.site}, recipe is for ${recipe.site}`);
  if (recipe.path !== page.path) diffs.push(`path is ${page.path}, recipe is for ${recipe.path}`);
  const counts = new Map<string, number>();
  for (const c of page.controls) counts.set(keyOf(c), (counts.get(keyOf(c)) ?? 0) + 1);
  for (const c of recipe.controls) {
    const n = counts.get(keyOf(c)) ?? 0;
    if (n === 0) diffs.push(`missing: ${describe(c)}`);
    else if (n > 1) diffs.push(`duplicate (${n}): ${describe(c)}`);
  }
  const usable = diffs.length === 0;
  const exact = usable && fingerprintOf(page.controls) === recipe.fingerprint;
  if (usable && !exact) {
    diffs.push(`other controls changed (${page.controls.length} on the page, ${recipe.controlCount} when saved)`);
  }
  return { exact, usable, diffs };
}

/** Replace `{{name}}` in every string of a step list. */
function mapStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, mapStrings(v, fn)]));
  }
  return value;
}

type StepView = { verb: string; arg: unknown; targets: number[]; valueAt?: number };

function viewOf(step: unknown, i: number): StepView {
  const keys = step && typeof step === "object" ? Object.keys(step as object).filter((k) => k !== "fast") : [];
  const verb = keys[0];
  if (keys.length !== 1 || !verb) throw new Error(`INPUT_INVALID: step ${i + 1}: each step is one verb`);
  const arg = (step as Record<string, unknown>)[verb];
  if (verb === "click") return { verb, arg, targets: [-1] };
  if (verb === "type" || verb === "select" || verb === "upload") return { verb, arg, targets: [0], valueAt: 1 };
  if (verb === "drag") return { verb, arg, targets: [0, 1] };
  return { verb, arg, targets: [] };
}

/**
 * Build a recipe from `do` steps on the current page. Every target must resolve to exactly one
 * control by its exact label (refs are turned into labels), and no secret value is stored.
 */
export function buildRecipe(
  name: string,
  page: RecipePage & { controlCount?: number },
  rawSteps: unknown[],
  paramMap: Record<string, string> = {},
): Recipe {
  safeRecipeName(name);
  for (const k of Object.keys(paramMap)) {
    if (!PARAM_NAME.test(k)) throw new Error(`INPUT_INVALID: invalid param name "${k}"`);
    if (!paramMap[k]) throw new Error(`INPUT_INVALID: param "${k}" needs a non-empty value`);
  }
  const used = new Set<string>();
  const secretParams = new Set<string>();
  const touched: Control[] = [];
  const parameterise = (s: string) => {
    let r = s;
    for (const [k, v] of Object.entries(paramMap)) {
      if (!r.includes(v)) continue;
      r = r.split(v).join(`{{${k}}}`);
      used.add(k);
    }
    return r;
  };
  const steps = rawSteps.map((step, i) => {
    const view = viewOf(step, i);
    let arg = Array.isArray(view.arg) ? [...view.arg] : view.arg;
    const resolved: PageControl[] = [];
    for (const at of view.targets) {
      const raw = at === -1 ? arg : (arg as unknown[])[at];
      if (typeof raw !== "string") throw new Error(`INPUT_INVALID: step ${i + 1}: target must be a label`);
      const control = resolveTarget(raw, view.verb, page.controls, i);
      resolved.push(control);
      touched.push({ label: control.label, role: control.role, ...(control.type ? { type: control.type } : {}) });
      if (/^@?e\d+$/.test(raw)) {
        if (at === -1) arg = control.label;
        else (arg as unknown[])[at] = control.label;
      }
    }
    if (view.valueAt !== undefined && typeof (arg as unknown[])[view.valueAt] === "string") {
      (arg as unknown[])[view.valueAt] = parameterise((arg as string[])[view.valueAt]!);
    } else if (view.verb === "wait") {
      arg = mapStrings(arg, parameterise);
    }
    if (view.valueAt !== undefined && (view.verb === "type" || view.verb === "select")) {
      const value = String((arg as unknown[])[view.valueAt] ?? "");
      const control = resolved[0]!;
      const secret = control.secure || SECRET_LABEL.test(control.label) || SECRET_LABEL.test(value);
      if (secret && !PLACEHOLDER_ONLY.test(value)) {
        throw new Error(
          `REFUSED: step ${i + 1} puts a value into "${control.label}", which looks secret; pass --param <name>=<value> so only {{name}} is saved`,
        );
      }
      if (secret) secretParams.add(value.slice(2, -2));
    }
    return { ...(step as object), [view.verb]: arg };
  });
  for (const k of Object.keys(paramMap)) {
    if (!used.has(k)) throw new Error(`INPUT_INVALID: param "${k}": its value is not in any step`);
  }
  return {
    version: 1,
    name,
    site: page.site,
    path: page.path,
    fingerprint: fingerprintOf(page.controls),
    controlCount: page.controls.length,
    controls: touched,
    steps,
    params: Object.keys(paramMap).map((k) =>
      secretParams.has(k) || SECRET_KEY.test(k) || SECRET_LABEL.test(k) ? { name: k } : { name: k, example: paramMap[k]!.slice(0, 40) },
    ),
    createdAt: new Date().toISOString(),
    runs: 0,
  };
}

function resolveTarget(raw: string, verb: string, controls: PageControl[], i: number): PageControl {
  if (/^(f\d+:)?a\d+$|^f\d+:e\d+$/.test(raw)) {
    throw new Error(`INPUT_INVALID: step ${i + 1}: "${raw}" is an iframe or accessibility ref; recipes need labels on the main page`);
  }
  if (/^@?e\d+$/.test(raw)) {
    const hit = controls.find((c) => c.ref === raw.replace(/^@/, ""));
    if (!hit || !hit.label) throw new Error(`INPUT_INVALID: step ${i + 1}: ref ${raw} has no label on this page; use a labelled control`);
    raw = hit.label;
  }
  // Same order as the page's own label lookup: narrow by step kind, exact name, then substring.
  const want = raw.trim().replace(/\s+/g, " ").toLowerCase();
  let pool = controls;
  if (verb === "type" && pool.some((c) => TYPEABLE.test(c.role) || c.type)) pool = pool.filter((c) => TYPEABLE.test(c.role) || c.type);
  if (verb === "select" && pool.some((c) => /^(combobox|listbox)$/.test(c.role))) pool = pool.filter((c) => /^(combobox|listbox)$/.test(c.role));
  let hits = pool.filter((c) => c.label.toLowerCase() === want);
  if (!hits.length) hits = pool.filter((c) => c.label.toLowerCase().includes(want));
  if (hits.length !== 1) {
    throw new Error(
      `INPUT_INVALID: step ${i + 1}: "${raw}" matches ${hits.length} controls on this page; a recipe needs a label that names one control (see snap)`,
    );
  }
  return hits[0]!;
}

/** Steps with every {{param}} filled; each param must be given, and no unknown one. */
export function fillRecipeSteps(recipe: Recipe, given: Record<string, string> = {}): unknown[] {
  const names = new Set(recipe.params.map((p) => p.name));
  for (const k of Object.keys(given)) {
    if (!names.has(k)) throw new Error(`INPUT_INVALID: unknown recipe param "${k}". Expected: ${[...names].join(", ") || "(none)"}`);
  }
  for (const k of names) if (given[k] === undefined) throw new Error(`INPUT_INVALID: missing recipe param "${k}" (--param ${k}=<value>)`);
  return recipe.steps.map((s) => mapStrings(s, (str) => str.replace(/\{\{([a-zA-Z_][a-zA-Z0-9_]{0,23})\}\}/g, (all, k: string) => given[k] ?? all)));
}

export function recipeOfferLine(recipe: Recipe): string {
  const params = recipe.params.map((p) => ` --param ${p.name}=<${p.name}>`).join("");
  return `# recipe: ${recipe.name} (exact match) — run: recipe run ${recipe.name}${params}`;
}

export async function saveRecipeFile(recipe: Recipe, dir = defaultRecipesDir()): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  const siteDir = join(dir, siteDirName(recipe.site));
  await mkdir(siteDir, { recursive: true, mode: 0o700 });
  await chmod(siteDir, 0o700).catch(() => {});
  const filePath = join(siteDir, `${safeRecipeName(recipe.name)}.json`);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(recipe, null, 2)}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600).catch(() => {});
  await rename(tmp, filePath);
  return filePath;
}

export async function loadRecipeFile(name: string, site: string, dir = defaultRecipesDir()): Promise<Recipe> {
  const filePath = join(dir, siteDirName(site), `${safeRecipeName(name)}.json`);
  if (!existsSync(filePath)) throw new Error(`NO_MATCH: no recipe "${name}" for ${site}`);
  return JSON.parse(await readFile(filePath, "utf8")) as Recipe;
}

/** Every readable recipe for one site; [] without touching disk further when the site has none. */
export async function recipesForSite(site: string, dir = defaultRecipesDir()): Promise<Recipe[]> {
  const siteDir = join(dir, siteDirName(site));
  if (!existsSync(siteDir)) return [];
  const out: Recipe[] = [];
  for (const f of (await readdir(siteDir)).filter((x) => x.endsWith(".json")).sort()) {
    try {
      out.push(JSON.parse(await readFile(join(siteDir, f), "utf8")) as Recipe);
    } catch { /* skip malformed */ }
  }
  return out;
}

export async function listRecipes(site: string | undefined, dir = defaultRecipesDir()): Promise<string> {
  if (!existsSync(dir)) return "# no saved recipes";
  const sites = site ? [siteDirName(site)] : (await readdir(dir)).sort();
  const lines: string[] = [];
  for (const s of sites) {
    for (const r of await recipesForSite(s, dir)) {
      const params = r.params.map((p) => p.name).join(", ");
      lines.push(`- ${r.site}${r.path} :: ${r.name}(${params}) ${r.steps.length} step(s), ${r.runs} run(s)`);
    }
  }
  return lines.length ? [`# ${lines.length} saved recipe(s):`, ...lines].join("\n") : "# no saved recipes";
}

export async function removeRecipeFile(name: string, site: string, dir = defaultRecipesDir()): Promise<string> {
  await loadRecipeFile(name, site, dir);
  await rm(join(dir, siteDirName(site), `${safeRecipeName(name)}.json`), { force: true });
  return `removed recipe ${name} (${site})`;
}
