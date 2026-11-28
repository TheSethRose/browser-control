import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRecipe,
  fillRecipeSteps,
  fingerprintOf,
  listRecipes,
  loadRecipeFile,
  matchRecipe,
  normalizeRecipePath,
  parseControls,
  recipeOfferLine,
  recipesForSite,
  removeRecipeFile,
  safeRecipeName,
  saveRecipeFile,
  type RecipePage,
} from "../src/recipes";

const SNAP = [
  "# E2E Form | http://127.0.0.1:5000/form",
  '- textbox "Full name" [e1]',
  '- textbox "Email address" [e2] value="ada@example.com"',
  '- textbox "Password" [e3] [secure]',
  '- textbox "Start date" [e4] [type=date]',
  '- combobox "Country" [e5]',
  '- checkbox "Accept terms" [e6]',
  '- button [e7] (icon "x")',
  '- textbox "Shipping notes" [e8]',
].join("\n");

const page = (snap = SNAP, path = "/form"): RecipePage => ({ site: "127.0.0.1:5000", path, controls: parseControls(snap) });

describe("recipes: pure parts", () => {
  test("path normalisation replaces numeric and id-like segments", () => {
    expect(normalizeRecipePath("/")).toBe("/");
    expect(normalizeRecipePath("/orders/123/edit/")).toBe("/orders/:n/edit");
    expect(normalizeRecipePath("/u/3f2a9c1e0b")).toBe("/u/:id");
    expect(normalizeRecipePath("/t/123e4567-e89b-12d3-a456-426614174000")).toBe("/t/:id");
    expect(normalizeRecipePath("/p/AbCdEf0123456789xyz")).toBe("/p/:id");
    expect(normalizeRecipePath("/settings/profile")).toBe("/settings/profile");
    expect(normalizeRecipePath("/deadbeef")).toBe("/deadbeef");
  });

  test("parseControls reads label, role, type and the secure flag, never the value", () => {
    const c = parseControls(SNAP);
    expect(c).toHaveLength(8);
    expect(c[1]).toEqual({ label: "Email address", role: "textbox", ref: "e2", secure: false });
    expect(c[2]!.secure).toBe(true);
    expect(c[3]!.type).toBe("date");
    expect(c[6]!.label).toBe("");
  });

  test("fingerprint ignores order and refs but sees label, role, type and count", () => {
    const a = parseControls(SNAP);
    expect(fingerprintOf([...a].reverse())).toBe(fingerprintOf(a));
    expect(fingerprintOf(a.map((x, i) => ({ ...x, ref: `e${i + 50}` })))).toBe(fingerprintOf(a));
    expect(fingerprintOf(a.slice(1))).not.toBe(fingerprintOf(a));
    expect(fingerprintOf([...a, a[0]!])).not.toBe(fingerprintOf(a));
    expect(fingerprintOf(a.map((x) => (x.label === "Start date" ? { ...x, type: "time" } : x)))).not.toBe(fingerprintOf(a));
  });

  test("match: exact, usable, and mismatch for missing, duplicate and path", () => {
    const r = buildRecipe("signup", page(), [{ type: ["Full name", "Ada"] }, { click: "Accept terms" }]);
    expect(matchRecipe(r, page())).toEqual({ exact: true, usable: true, diffs: [] });
    const extra = matchRecipe(r, page(`${SNAP}\n- link "Help" [e9]`));
    expect(extra.exact).toBe(false);
    expect(extra.usable).toBe(true);
    expect(extra.diffs.join()).toContain("other controls changed (9 on the page, 8 when saved)");
    const missing = matchRecipe(r, page(SNAP.replace('"Accept terms"', '"Agree"')));
    expect(missing).toMatchObject({ exact: false, usable: false });
    expect(missing.diffs).toContain('missing: checkbox "Accept terms"');
    const dup = matchRecipe(r, page(`${SNAP}\n- textbox "Full name" [e9]`));
    expect(dup.usable).toBe(false);
    expect(dup.diffs).toContain('duplicate (2): textbox "Full name"');
    const moved = matchRecipe(r, page(SNAP, "/other"));
    expect(moved.usable).toBe(false);
    expect(moved.diffs[0]).toContain("path is /other");
  });

  test("save resolves refs to labels and refuses ambiguous, unlabelled and frame targets", () => {
    const r = buildRecipe("x", page(), [{ type: ["e1", "Ada"] }, { click: "@e6" }]);
    expect(r.steps).toEqual([{ type: ["Full name", "Ada"] }, { click: "Accept terms" }]);
    expect(r.controls).toEqual([{ label: "Full name", role: "textbox" }, { label: "Accept terms", role: "checkbox" }]);
    expect(() => buildRecipe("x", page(), [{ click: "e7" }])).toThrow(/has no label/);
    expect(() => buildRecipe("x", page(), [{ click: "f2:e5" }])).toThrow(/iframe or accessibility ref/);
    expect(() => buildRecipe("x", page(), [{ click: "Nope" }])).toThrow(/matches 0 controls/);
    expect(buildRecipe("x", page(), [{ click: "accept" }]).controls).toEqual([{ label: "Accept terms", role: "checkbox" }]);
    expect(() => buildRecipe("x", page(`${SNAP}\n- link "Full name" [e9]\n- textbox "Full name" [e10]`), [{ type: ["Full name", "a"] }])).toThrow(
      /matches 2 controls/,
    );
  });

  test("secrets are refused unless the value is a {{param}}, and then no example is kept", () => {
    expect(() => buildRecipe("x", page(), [{ type: ["Password", "hunter2"] }])).toThrow(/^REFUSED: step 1/);
    expect(() => buildRecipe("x", page(), [{ type: ["Full name", "my token"] }])).toThrow(/REFUSED/);
    expect(() => buildRecipe("x", page(), [{ type: ["Shipping notes", "leave at door"] }])).toThrow(/REFUSED/);
    const r = buildRecipe("x", page(), [{ type: ["Password", "hunter2"] }, { type: ["Full name", "Ada"] }], { pw: "hunter2", who: "Ada" });
    expect(r.steps).toEqual([{ type: ["Password", "{{pw}}"] }, { type: ["Full name", "{{who}}"] }]);
    expect(r.params).toEqual([{ name: "pw" }, { name: "who", example: "Ada" }]);
    expect(JSON.stringify(r)).not.toContain("hunter2");
  });

  test("params: substitution, unused, missing and unknown", () => {
    const r = buildRecipe("x", page(), [{ type: ["Full name", "Ada Lovelace"] }, { select: ["Country", "Canada"] }, { wait: "Hi Ada" }], { first: "Ada" });
    expect(r.steps).toEqual([{ type: ["Full name", "{{first}} Lovelace"] }, { select: ["Country", "Canada"] }, { wait: "Hi {{first}}" }]);
    expect(fillRecipeSteps(r, { first: "Grace" })).toEqual([{ type: ["Full name", "Grace Lovelace"] }, { select: ["Country", "Canada"] }, { wait: "Hi Grace" }]);
    expect(() => fillRecipeSteps(r, {})).toThrow(/^INPUT_INVALID: missing recipe param "first"/);
    expect(() => fillRecipeSteps(r, { first: "a", other: "b" })).toThrow(/unknown recipe param "other"/);
    expect(() => buildRecipe("x", page(), [{ click: "Accept terms" }], { q: "zzz" })).toThrow(/not in any step/);
    expect(recipeOfferLine(r)).toBe("# recipe: x (exact match) — run: recipe run x --param first=<first>");
  });

  test("name validation", () => {
    expect(safeRecipeName("sign-up-2")).toBe("sign-up-2");
    for (const bad of ["", "Sign", "a_b", "../x", "a".repeat(41)]) expect(() => safeRecipeName(bad)).toThrow(/INPUT_INVALID/);
  });
});

describe("recipes: storage", () => {
  test("save, load, list, private modes, and remove in a temp dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bc-recipes-"));
    try {
      expect(await recipesForSite("127.0.0.1:5000", dir)).toEqual([]);
      const r = buildRecipe("signup", page(), [{ type: ["Full name", "Ada"] }], { who: "Ada" });
      const file = await saveRecipeFile(r, dir);
      expect(file).toBe(join(dir, "127.0.0.1_5000", "signup.json"));
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(join(dir, "127.0.0.1_5000"))).mode & 0o777).toBe(0o700);
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ version: 1, name: "signup", path: "/form", runs: 0 });
      expect((await loadRecipeFile("signup", "127.0.0.1:5000", dir)).steps).toEqual([{ type: ["Full name", "{{who}}"] }]);
      expect(await listRecipes(undefined, dir)).toContain("- 127.0.0.1:5000/form :: signup(who) 1 step(s), 0 run(s)");
      expect(await recipesForSite("127.0.0.1:5000", dir)).toHaveLength(1);
      await expect(loadRecipeFile("nope", "127.0.0.1:5000", dir)).rejects.toThrow(/NO_MATCH/);
      expect(await removeRecipeFile("signup", "127.0.0.1:5000", dir)).toBe("removed recipe signup (127.0.0.1:5000)");
      expect(await listRecipes("127.0.0.1:5000", dir)).toBe("# no saved recipes");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("recipes: page handler", () => {
  test("save on the page, snap offers it, a changed page refuses to run with nothing dispatched", async () => {
    const { createPageHelperHandler } = await import("../src/page-runner");
    const dir = await mkdtemp(join(tmpdir(), "bc-recipes-h-"));
    let body = SNAP.split("\n").slice(1).join("\n");
    const exprs: string[] = [];
    const invoke = async (op: string, input?: Record<string, unknown>) => {
      const expr = String(input?.["expression"] ?? "");
      if (op !== "evaluate") return { ok: true, data: {} };
      exprs.push(expr);
      if (expr.includes('"within":"body"')) return { ok: true, data: { value: `http://127.0.0.1:5000/form\n# E2E Form | x\n${body}` } };
      if (expr.includes("__bc.snapshot")) return { ok: true, data: { value: `# E2E Form | http://127.0.0.1:5000/form\n${body}` } };
      return { ok: true, data: { value: "" } };
    };
    const handle = createPageHelperHandler(invoke as never, undefined, async () => [], { notesDir: dir, flowsDir: dir, recipesDir: dir });
    const valueOf = (r: { ok: boolean; data?: unknown; error?: { message: string } }) =>
      r.ok ? String((r.data as { value: string }).value) : r.error!.message;
    try {
      const saved = await handle("recipe", { sub: "save", name: "signup", steps: [{ type: ["e1", "Ada"] }, { click: "Accept terms" }], params: { who: "Ada" } });
      expect(valueOf(saved)).toContain("saved recipe signup (127.0.0.1:5000/form): 2 step(s), 2 control(s)");
      expect(valueOf(await handle("snap", {}))).toContain("# recipe: signup (exact match) — run: recipe run signup --param who=<who>");
      const missing = await handle("recipe", { sub: "run", name: "signup", params: {} });
      expect(missing.ok).toBe(false);
      expect(valueOf(missing)).toContain('INPUT_INVALID: missing recipe param "who"');
      body = body.replace('"Accept terms"', '"Agree"');
      expect(valueOf(await handle("snap", {}))).not.toContain("# recipe:");
      exprs.length = 0;
      const refused = await handle("recipe", { sub: "run", name: "signup", params: { who: "Grace" } });
      expect(refused.ok).toBe(false);
      expect(valueOf(refused)).toMatch(/^RECIPE_MISMATCH: .*missing: checkbox "Accept terms".*Nothing was run/);
      expect(exprs.some((e) => e.includes("__bc.baseline"))).toBe(false);
      const pw = await handle("recipe", { sub: "save", name: "pw", steps: [{ type: ["Password", "hunter2"] }] });
      expect(valueOf(pw)).toMatch(/^REFUSED: step 1/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
