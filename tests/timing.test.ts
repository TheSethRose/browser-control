import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendTiming,
  newTimingAcc,
  readTimingRows,
  runTimed,
  selectTimingRows,
  summarizeTiming,
  timed,
  TIMING_ROLL_BYTES,
  timingDir,
  timingEnabled,
  timingRow,
  type TimingRow,
} from "../src/timing";
import { PASTE_MIN_CHARS, shouldPaste } from "../src/typing";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
const tempDir = async () => {
  const d = await mkdtemp(join(tmpdir(), "bc-timing-"));
  dirs.push(d);
  return d;
};

describe("shouldPaste", () => {
  const base = { chars: PASTE_MIN_CHARS, natural: true, secure: false };
  test("pastes long natural text only", () => {
    expect(PASTE_MIN_CHARS).toBe(200);
    expect(shouldPaste(base)).toBe(true);
    expect(shouldPaste({ ...base, chars: PASTE_MIN_CHARS - 1 })).toBe(false);
    expect(shouldPaste({ ...base, natural: false })).toBe(false);
    expect(shouldPaste({ ...base, secure: true })).toBe(false);
    expect(shouldPaste({ ...base, keys: true })).toBe(false);
    expect(shouldPaste({ ...base, noPaste: true })).toBe(false);
  });
});

describe("timing accumulator", () => {
  test("only the outermost timed section counts", async () => {
    const acc = newTimingAcc();
    await runTimed(acc, async () => {
      await timed("type", async () => {
        await Bun.sleep(5);
        await timed("pause", () => Bun.sleep(5));
      });
      await timed("wait", () => Bun.sleep(5));
    });
    expect(acc.type).toBeGreaterThanOrEqual(9);
    expect(acc.pause).toBe(0);
    expect(acc.wait).toBeGreaterThanOrEqual(4);
  });

  test("outside a command nothing is collected", async () => {
    expect(await timed("pause", async () => 7)).toBe(7);
  });
});

describe("timing rows", () => {
  test("keep only a command name and a host", () => {
    const acc = { ...newTimingAcc(), site: "Example.com:8080", pause: 10.4, natural: true };
    const row = timingRow("type", true, 42.6, acc, new Date(0));
    expect(row).toEqual({
      t: "1970-01-01T00:00:00.000Z",
      cmd: "type",
      site: "example.com:8080",
      ok: true,
      totalMs: 43,
      pauseMs: 10,
      typeMs: 0,
      waitMs: 0,
      natural: true,
    });
    const bad = timingRow("type secret text", false, 1, { ...newTimingAcc(), site: "a.test/path?q=1" });
    expect(bad.cmd).toBe("other");
    expect(bad.site).toBe("");
  });

  test("dir honours XDG_CACHE_HOME and the off switch", () => {
    expect(timingDir({ XDG_CACHE_HOME: "/x" })).toBe("/x/browser-control");
    expect(timingEnabled({})).toBe(true);
    expect(timingEnabled({ BROWSER_CONTROL_TIMING: "off" })).toBe(false);
    expect(timingEnabled({ BROWSER_CONTROL_TIMING: "0" })).toBe(false);
  });
});

describe("timing log file", () => {
  const row = (cmd: string, totalMs: number, site = "a.test"): TimingRow => ({
    t: "2026-01-01T00:00:00.000Z", cmd, site, ok: true, totalMs, pauseMs: 100, typeMs: 50, waitMs: 25, natural: true,
  });

  test("appends JSON lines with mode 0600 and rolls past 2 MB", async () => {
    const dir = await tempDir();
    await appendTiming(row("snap", 10), dir);
    const file = join(dir, "timing.jsonl");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse((await readFile(file, "utf8")).trim()).cmd).toBe("snap");

    await writeFile(file, "x".repeat(TIMING_ROLL_BYTES + 1));
    await appendTiming(row("click", 20), dir);
    expect((await stat(join(dir, "timing.1.jsonl"))).size).toBe(TIMING_ROLL_BYTES + 1);
    expect((await readTimingRows(dir)).map((r) => r.cmd)).toEqual(["click"]);
  });

  test("a write that cannot land is swallowed", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "blocker"), "");
    await expect(appendTiming(row("snap", 1), join(dir, "blocker", "nested"))).resolves.toBeUndefined();
  });

  test("summary: split, slowest five, --last and --site", async () => {
    const rows = [row("nav", 1000), row("type", 4000, "b.test"), row("click", 300), row("snap", 50), row("do", 2000), row("key", 10)];
    const out = summarizeTiming(selectTimingRows(rows));
    expect(out).toContain("# timing: 6 commands, 7.4 s total");
    expect(out).toMatch(/pause\s+0\.6 s\s+8%/);
    expect(out).toMatch(/other\s+6\.6 s\s+90%/);
    expect(out.split("# slowest\n")[1]!.split("\n")).toHaveLength(5);
    expect(out).toContain("4000 ms  type  b.test");
    expect(selectTimingRows(rows, { last: 2 }).map((r) => r.cmd)).toEqual(["do", "key"]);
    expect(selectTimingRows(rows, { site: "B.test" }).map((r) => r.cmd)).toEqual(["type"]);
    expect(summarizeTiming([])).toBe("# timing: no commands logged");
  });
});
