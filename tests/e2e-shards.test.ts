import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SECTIONS, SHARDS, selectSections } from "./e2e/shards";

const ci = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows/ci.yml"), "utf8")) as any;
const shardJob = ci.jobs["e2e-shard"];

describe("e2e shards", () => {
  test("every section is in exactly one shard", () => {
    const owners = new Map<string, string[]>();
    for (const [shard, sections] of Object.entries(SHARDS)) {
      for (const s of sections) owners.set(s, [...(owners.get(s) ?? []), shard]);
    }
    for (const s of SECTIONS) expect({ section: s, shards: owners.get(s) ?? [] }).toEqual({ section: s, shards: [expect.any(String)] });
    expect([...owners.keys()].filter((s) => !(SECTIONS as readonly string[]).includes(s))).toEqual([]);
  });

  test("the shards together select the full run, each in full-run order", () => {
    const union = Object.keys(SHARDS).flatMap((name) => {
      const picked = selectSections(name);
      if ("error" in picked) throw new Error(picked.error);
      expect(picked).toEqual(SECTIONS.filter((s) => picked.includes(s)));
      return picked;
    });
    expect([...union].sort()).toEqual([...SECTIONS].sort());
  });

  test("no shard runs everything in order; an unknown shard is an error", () => {
    expect(selectSections(undefined)).toEqual([...SECTIONS]);
    expect(selectSections("")).toEqual([...SECTIONS]);
    expect(selectSections("nope")).toEqual({ error: expect.stringContaining("unknown BC_E2E_SHARD=nope") });
  });

  test("the CI matrix lists exactly the shard names", () => {
    expect([...shardJob.strategy.matrix.shard].sort()).toEqual(Object.keys(SHARDS).sort());
    expect(shardJob.strategy["fail-fast"]).toBe(false);
    const e2eStep = shardJob.steps.find((s: any) => s.name === "E2E");
    expect(e2eStep.env.BC_E2E_SHARD).toBe("${{ matrix.shard }}");
  });

  test("full history is fetched for the shard that runs stale-extension", () => {
    const owner = Object.entries(SHARDS).find(([, s]) => s.includes("stale-extension"))![0];
    const checkout = shardJob.steps.find((s: any) => s.name === "Check out browser-control");
    expect(checkout.with["fetch-depth"]).toBe(`\${{ matrix.shard == '${owner}' && '0' || '1' }}`);
  });

  test("the final e2e job waits on the gate and every shard", () => {
    expect(ci.jobs.e2e.needs).toEqual(["gate", "e2e-shard"]);
    expect(ci.jobs.e2e.if).toBe("always()");
  });
});
