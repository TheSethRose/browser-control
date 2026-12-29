import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * The wrapper is the daemon's shell client: it turns argv into a route plus a JSON body.
 * These tests stand a fake daemon on a Unix socket, run the real script, and assert the
 * request it made, so the v2 page commands keep sending what src/page-runner.ts reads.
 */

const WRAPPER = resolve(import.meta.dir, "../.agents/skills/browser-control/scripts/browser-control-daemon");

type Recorded = { method: string; path: string; query: string; body: string; backends: string | null };
const seen: Recorded[] = [];
let dir = "";
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "bc-wrapper-"));
  server = Bun.serve({
    unix: join(dir, "sock"),
    fetch(req) {
      const url = new URL(req.url);
      return (async () => {
        const body = req.method === "GET" ? "" : await req.text();
        seen.push({
          method: req.method,
          path: url.pathname,
          query: url.search,
          body,
          backends: req.headers.get("x-bc-backends"),
        });
        return Response.json({ ok: true, data: { value: "ok" } });
      })();
    },
  });
});

afterAll(async () => {
  server.stop(true);
  await rm(dir, { recursive: true, force: true });
});

async function bcEnv(envExtra: Record<string, string | undefined>, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), BROWSER_CONTROL_DAEMON_DIR: dir };
  delete env["BROWSER_CONTROL_BACKENDS"];
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const proc = Bun.spawn(["bash", WRAPPER, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  return { code: await proc.exited, stdout, stderr };
}

async function bc(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return bcEnv({}, ...args);
}

/** Run a command and return only the page request it produced (status probes excluded). */
async function call(...args: string[]): Promise<Recorded> {
  const before = seen.length;
  await bc(...args);
  const made = seen.slice(before).filter((r) => r.path !== "/status");
  expect(made.length).toBe(1);
  return made[0]!;
}

describe("wrapper v2 page commands", () => {
  test("hover sends the ref", async () => {
    const req = await call("hover", "Hover menu");
    expect(req.method).toBe("POST");
    expect(req.path).toBe("/page/hover");
    expect(JSON.parse(req.body)).toEqual({ ref: "Hover menu" });
  });

  test("hover --xy sends a point", async () => {
    const req = await call("hover", "--xy", "120,240");
    expect(req.path).toBe("/page/hover");
    expect(JSON.parse(req.body)).toEqual({ xy: [120, 240] });
  });

  test("hover --xy rejects a malformed point", async () => {
    const res = await bc("hover", "--xy", "120");
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("INPUT_INVALID");
  });

  test("dialog accept sends sub and prompt text", async () => {
    const req = await call("dialog", "accept", "Ada");
    expect(req.path).toBe("/page/dialog");
    expect(JSON.parse(req.body)).toEqual({ sub: "accept", text: "Ada" });
    expect(req.query).toBe("");
  });

  test("dialog accept sends prompt text and a trailing targetId", async () => {
    const req = await call("dialog", "accept", "Ada", "extension:42");
    expect(req.path).toBe("/page/dialog");
    expect(JSON.parse(req.body)).toEqual({ sub: "accept", text: "Ada" });
    expect(new URLSearchParams(req.query).get("t")).toBe("extension:42");
  });

  test("dialog accept treats a lone targetId as the target, never prompt text", async () => {
    for (const target of ["extension:528879684", "A".repeat(32), "extension:chrome-1a2b3c:42", "extension:42@3"]) {
      const req = await call("dialog", "accept", target);
      expect(req.path).toBe("/page/dialog");
      expect(JSON.parse(req.body)).toEqual({ sub: "accept" });
      expect(new URLSearchParams(req.query).get("t")).toBe(target);
    }
  });

  test("dialog accept sends text that looks like a targetId when a real target follows", async () => {
    const req = await call("dialog", "accept", "extension:42", "extension:43");
    expect(JSON.parse(req.body)).toEqual({ sub: "accept", text: "extension:42" });
    expect(new URLSearchParams(req.query).get("t")).toBe("extension:43");
  });

  test("dialog accept keeps text that only looks similar to a targetId", async () => {
    for (const text of ["extension:", "extension:4x", "browse:7", "example.com"]) {
      const req = await call("dialog", "accept", text);
      expect(JSON.parse(req.body)).toEqual({ sub: "accept", text });
      expect(req.query).toBe("");
    }
  });

  test("dialog accept reads --match for tab matching", async () => {
    const req = await call("dialog", "accept", "--match", "example.com");
    expect(JSON.parse(req.body)).toEqual({ sub: "accept" });
    expect(new URLSearchParams(req.query).get("m")).toBe("example.com");
  });

  test("dialog dismiss sends only sub", async () => {
    const req = await call("dialog", "dismiss");
    expect(JSON.parse(req.body)).toEqual({ sub: "dismiss" });
    expect(req.query).toBe("");
  });

  test("dialog dismiss with a target or --match", async () => {
    const targeted = await call("dialog", "dismiss", "extension:42");
    expect(JSON.parse(targeted.body)).toEqual({ sub: "dismiss" });
    expect(new URLSearchParams(targeted.query).get("t")).toBe("extension:42");
    const matched = await call("dialog", "dismiss", "--match", "example.com");
    expect(new URLSearchParams(matched.query).get("m")).toBe("example.com");
  });

  test("dialog rejects an unknown subcommand", async () => {
    const res = await bc("dialog", "open");
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("INPUT_INVALID");
  });

  test("emulate sends every option under the keys the runner reads", async () => {
    const req = await call(
      "emulate",
      "--viewport", "390x844@3",
      "--mobile",
      "--color-scheme", "dark",
      "--reduced-motion",
      "--offline",
      "--ua", "test-agent",
    );
    expect(req.path).toBe("/page/emulate");
    expect(JSON.parse(req.body)).toEqual({
      viewport: "390x844@3",
      colorScheme: "dark",
      ua: "test-agent",
      mobile: true,
      reducedMotion: true,
      offline: true,
    });
  });

  test("emulate --reset sends only reset", async () => {
    const req = await call("emulate", "--reset");
    expect(JSON.parse(req.body)).toEqual({ reset: true });
  });

  test("emulate without options is rejected before the request", async () => {
    const res = await bc("emulate");
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("INPUT_INVALID");
  });

  test("solve_captcha sends an empty body with no target", async () => {
    const req = await call("solve_captcha");
    expect(req.path).toBe("/page/solve_captcha");
    expect(JSON.parse(req.body)).toEqual({});
  });

  test("solve_captcha --verify sends verify and a trailing targetId", async () => {
    const req = await call("solve_captcha", "--verify", "extension:42");
    expect(req.path).toBe("/page/solve_captcha");
    expect(JSON.parse(req.body)).toEqual({ verify: true });
    expect(new URLSearchParams(req.query).get("t")).toBe("extension:42");
  });

  test("handoff sends the message and the timeout in seconds", async () => {
    const req = await call("handoff", "Finish the captcha", "--timeout", "2");
    expect(req.path).toBe("/page/handoff");
    expect(JSON.parse(req.body)).toEqual({ message: "Finish the captcha", timeout: 2 });
  });

  test("nav --browser scopes the request to that browser", async () => {
    const req = await call("nav", "https://example.test/", "--browser", "brave");
    expect(req.path).toBe("/nav");
    expect(new URLSearchParams(req.query).get("browser")).toBe("brave");
  });

  test("nav --new-window and --keep-open reach the daemon", async () => {
    const req = await call("nav", "https://example.test/", "--new-window", "--keep-open");
    expect(req.path).toBe("/nav");
    const q = new URLSearchParams(req.query);
    expect(q.get("new_window")).toBe("1");
    expect(q.get("keep_open")).toBe("1");
    const plain = new URLSearchParams((await call("nav", "https://example.test/")).query);
    expect(plain.get("new_window")).toBeNull();
    expect(plain.get("keep_open")).toBeNull();
  });

  test("dialog dismiss takes a target, not prompt text", async () => {
    const r = await call("dialog", "dismiss", "extension:42");
    expect(JSON.parse(r.body)).toEqual({ sub: "dismiss" });
    expect(r.query).toContain("extension%3A42");
  });

  test("dialog accept sends a literal dash as prompt text", async () => {
    const r = await call("dialog", "accept", "-");
    expect(JSON.parse(r.body)).toEqual({ sub: "accept", text: "-" });
  });

  test("dialog accept keeps trailing newlines in prompt text", async () => {
    const r = await call("dialog", "accept", "line\n\n");
    expect(JSON.parse(r.body)).toEqual({ sub: "accept", text: "line\n\n" });
  });

  test("hover --xy rejects a coordinate without a leading digit", async () => {
    const before = seen.length;
    for (const bad of [".5,20", "08,20"]) {
      const r = await bc("hover", "--xy", bad);
      expect(r.code).not.toBe(0);
    }
    const res = await bc("hover", "--xy", ".5,20");
    expect(res.code).not.toBe(0);
    expect(seen.slice(before).filter((r) => r.path !== "/status")).toHaveLength(0);
  });

  test("handoff rejects --timeout 0 and reads 08 as 8 seconds", async () => {
    const res = await bc("handoff", "x", "--timeout", "0");
    expect(res.code).not.toBe(0);
    const r = await call("handoff", "x", "--timeout", "08");
    expect(JSON.parse(r.body)).toEqual({ message: "x", timeout: 8 });
  });

  test("--new-window and --keep-open are rejected outside nav", async () => {
    for (const flag of ["--new-window", "--keep-open"]) {
      for (const cmd of [["click", "e1"], ["snap"], ["eval", "1"]]) {
        const before = seen.length;
        const res = await bc(...cmd, flag);
        expect(res.code).not.toBe(0);
        expect(res.stdout).toContain("INPUT_INVALID");
        expect(res.stdout).toContain(`unknown flag: ${flag}`);
        expect(seen.slice(before).filter((r) => r.path !== "/status")).toHaveLength(0);
      }
    }
  });

  test("close posts to /close with optional targetId or --match", async () => {
    const bare = await call("close");
    expect(bare.method).toBe("POST");
    expect(bare.path).toBe("/close");
    expect(bare.query).toBe("");

    const targeted = await call("close", "extension:42");
    expect(targeted.method).toBe("POST");
    expect(targeted.path).toBe("/close");
    expect(new URLSearchParams(targeted.query).get("t")).toBe("extension:42");

    const matched = await call("close", "--match", "example.com");
    expect(matched.method).toBe("POST");
    expect(matched.path).toBe("/close");
    expect(new URLSearchParams(matched.query).get("m")).toBe("example.com");
  });

  test("help lists the new commands", async () => {
    const res = await bc("help");
    expect(res.code).toBe(0);
    for (const line of [
      "close [targetId]",
      "hover <ref|label>",
      "dialog accept",
      "emulate [--viewport",
      "handoff <message>",
      "solve_captcha [--verify]",
      "--browser <slug>",
      "extension setup [extensionDir]",
      "extension status",
      "extension browsers",
      "extension diagnostics",
      "extension enable | disable",
      "extension pair | revoke",
    ]) {
      expect(res.stdout).toContain(line);
    }
  });
});

describe("wrapper timing and paste flags", () => {
  test("timing reads the log with --last, --site and --json", async () => {
    const plain = await call("timing");
    expect(plain.method).toBe("GET");
    expect(plain.path).toBe("/timing");
    expect(plain.query).toBe("");
    const req = await call("timing", "--last", "50", "--site", "a.test:8080", "--json");
    expect(req.query).toBe("?last=50&site=a.test%3A8080&json=1");
  });

  test("pace sends its subcommand, site, hours and reason to the daemon", async () => {
    const status = await call("pace");
    expect(status.path).toBe("/page/pace");
    expect(JSON.parse(status.body)).toEqual({ sub: "status" });
    expect(JSON.parse((await call("pace", "careful", "a.test", "6")).body)).toEqual({ sub: "careful", site: "a.test", hours: "6" });
    expect(JSON.parse((await call("pace", "request-fast", "a.test", "bulk", "export")).body)).toEqual({
      sub: "request-fast",
      site: "a.test",
      reason: "bulk export",
    });
  });

  test("timing rejects a bad --last, and --json stays timing-only", async () => {
    expect((await bc("timing", "--last", "x")).stdout).toContain("INPUT_INVALID");
    expect((await bc("snap", "--json")).stdout).toContain("INPUT_INVALID");
  });

  test("--no-paste rides on type, fill and do only", async () => {
    expect(JSON.parse((await call("type", "--no-paste", "e2", "hi")).body)).toEqual({ ref: "e2", text: "hi", fast: false, keys: false, noPaste: true });
    expect(JSON.parse((await call("type", "e2", "hi")).body)).toEqual({ ref: "e2", text: "hi", fast: false, keys: false });
    expect(JSON.parse((await call("fill", "--no-paste", '{"A":"b"}')).body)).toEqual({ fill: { A: "b" }, fast: false, noPaste: true });
    expect(JSON.parse((await call("do", "--no-paste", "[]")).body)).toEqual({ steps: [], noPaste: true });
    expect((await bc("click", "--no-paste", "e1")).stdout).toContain("INPUT_INVALID");
  });
});

describe("wrapper swapped targetId arguments", () => {
  // Seam: the fake daemon on the Unix socket records every request the wrapper makes.
  // Zero recorded requests means run()/req() was never called, so the daemon was never
  // asked to select a backend: neither the extension backend nor CDP (port 9222) was tried.
  async function expectSwapped(...args: string[]): Promise<void> {
    const before = seen.length;
    const res = await bc(...args);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("INPUT_INVALID");
    expect(res.stdout).toContain("[targetId] goes last");
    expect(seen.slice(before)).toHaveLength(0);
  }

  test("click with the targetId first fails before any daemon request", async () => {
    await expectSwapped("click", "extension:528885715", "e14");
  });

  test("hover with the targetId first fails before any daemon request", async () => {
    await expectSwapped("hover", "extension:42", "a41");
  });

  test("type with the targetId first fails before any daemon request", async () => {
    await expectSwapped("type", "extension:42", "e14", "hello");
    await expectSwapped("type", "extension:42", "hello", "e14");
  });

  test("select with the targetId first fails before any daemon request", async () => {
    await expectSwapped("select", "extension:42", "e14", "Option");
  });

  test("upload with the targetId first fails before any daemon request", async () => {
    await expectSwapped("upload", "extension:42", "e14", "/tmp/file.pdf");
  });

  test("value with the targetId first fails before any daemon request", async () => {
    await expectSwapped("value", "extension:42", "f2:e5");
  });

  test("drag with the targetId first fails before any daemon request", async () => {
    await expectSwapped("drag", "extension:42", "e1", "e2");
    await expectSwapped("drag", "e1", "extension:42", "e2");
  });

  test("fill with the targetId first fails before any daemon request", async () => {
    await expectSwapped("fill", "extension:42", '{"e14":"hi"}');
  });

  test("do with the targetId first fails before any daemon request", async () => {
    await expectSwapped("do", "extension:42", '[{"ref":"e14"}]');
  });

  test("other targetId-last commands fail on a swapped targetId", async () => {
    await expectSwapped("eval", "extension:42", "1+1");
    await expectSwapped("nav", "extension:42", "https://example.test/");
    await expectSwapped("key", "extension:42", "Enter");
    await expectSwapped("script", "extension:42", "return 1");
    await expectSwapped("query", "extension:42", "#box");
    await expectSwapped("snap", "e14");
    await expectSwapped("click", "e14", "e15");
    await expectSwapped("type", "--focused", "extension:42", "e14");
    await expectSwapped("dialog", "dismiss", "e14");
    await expectSwapped("recipe", "save", "extension:42", "name", "[]");
  });

  test("click with the targetId last is still routed as before", async () => {
    const req = await call("click", "e14", "extension:528885715");
    expect(req.path).toBe("/page/click");
    expect(JSON.parse(req.body)).toEqual({ ref: "e14" });
    expect(new URLSearchParams(req.query).get("t")).toBe("extension:528885715");
  });

  test("type and drag with the targetId last are still routed as before", async () => {
    const typed = await call("type", "e14", "hello", "extension:42");
    expect(typed.path).toBe("/page/type");
    expect(JSON.parse(typed.body)).toEqual({ ref: "e14", text: "hello", fast: false, keys: false });
    expect(new URLSearchParams(typed.query).get("t")).toBe("extension:42");

    const dragged = await call("drag", "e1", "e2", "extension:42");
    expect(dragged.path).toBe("/page/drag");
    expect(JSON.parse(dragged.body)).toEqual({ from: "e1", to: "e2" });
    expect(new URLSearchParams(dragged.query).get("t")).toBe("extension:42");
  });

  test("free text that looks like a targetId or a ref is not flagged", async () => {
    const typed = await call("type", "e14", "extension:123");
    expect(JSON.parse(typed.body)).toEqual({ ref: "e14", text: "extension:123", fast: false, keys: false });
    expect(new URLSearchParams(typed.query).get("t")).toBeNull();

    const handed = await call("handoff", "see extension:123 in e14");
    expect(handed.path).toBe("/page/handoff");
    expect(JSON.parse(handed.body)).toEqual({ message: "see extension:123 in e14" });
  });

  test("forwards BROWSER_CONTROL_BACKENDS as x-bc-backends when set and omits it when unset", async () => {
    const before1 = seen.length;
    await bcEnv({}, "tabs");
    const unsetReq = seen.slice(before1).find((r) => r.path === "/tabs");
    expect(unsetReq?.backends).toBeNull();

    const before2 = seen.length;
    await bcEnv({ BROWSER_CONTROL_BACKENDS: "extension" }, "tabs");
    const setReq = seen.slice(before2).find((r) => r.path === "/tabs");
    expect(setReq?.backends).toBe("extension");
  });
});
