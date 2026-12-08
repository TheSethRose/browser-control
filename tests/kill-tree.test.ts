import { expect, test } from "bun:test";
import { spawn } from "bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTree } from "./e2e/kill-tree";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("killTree stops a wrapper's nested children but not the daemon it started", async () => {
  // Like the wrapper: a background daemon, then a blocking child inside a subshell.
  const dir = mkdtempSync(join(tmpdir(), "bc-kill-tree-"));
  const wrapper = join(dir, "wrapper.sh");
  const script = `
    bash -c 'while :; do sleep 0.1; done' daemon --serve /tmp/sock >/dev/null 2>&1 &
    echo $!
    ( sleep 30 & echo $!; wait )
    :`;
  // Run from a file, so `--serve` is in the daemon's command line and not the wrapper's.
  writeFileSync(wrapper, script);
  const proc = spawn(["bash", wrapper], { stdout: "pipe", stderr: "ignore" });
  let daemon = 0;
  let child = 0;
  try {
    const reader = proc.stdout.getReader();
    let out = "";
    while (out.split("\n").length < 3) {
      const { value, done } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    [daemon, child] = out.trim().split("\n").map(Number) as [number, number];
    expect(alive(daemon)).toBe(true);
    expect(alive(child)).toBe(true);

    killTree(proc.pid);
    await proc.exited;
    for (const end = Date.now() + 3_000; alive(child) && Date.now() < end; ) await Bun.sleep(20);
    expect(alive(child)).toBe(false);
    expect(alive(daemon)).toBe(true);
  } finally {
    proc.kill("SIGKILL");
    for (const pid of [daemon, child]) if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
