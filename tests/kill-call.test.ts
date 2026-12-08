import { expect, test } from "bun:test";
import { spawn, spawnSync } from "bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killCall } from "./e2e/kill-call";

// A killed process can linger as a zombie on Linux, where `kill(pid, 0)` still succeeds.
const running = (pid: number) => /^[^Z]/.test(spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim());

test("killCall stops a wrapper's nested curl but not the daemon it started", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bc-kill-call-"));
  const wrapper = join(dir, "wrapper.sh");
  // Like the wrapper: a background daemon, then curl inside a command substitution.
  writeFileSync(wrapper, 'sleep 30 >/dev/null 2>&1 &\necho $!\nout="$(printf x | curl -sS --data-binary @- "$1")"\necho "$out"\n');
  const connected = Promise.withResolvers<void>();
  const dropped = Promise.withResolvers<string>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch(req) {
      req.signal.addEventListener("abort", () => dropped.resolve("dropped"));
      connected.resolve();
      return new Promise<Response>(() => {});
    },
  });
  // `--serve` in an argument must not protect the call.
  const proc = spawn(["bash", wrapper, `http://127.0.0.1:${server.port}/`, "x --serve y"], { stdout: "pipe", stderr: "ignore" });
  let daemon = 0;
  try {
    const { value } = await proc.stdout.getReader().read();
    daemon = Number(new TextDecoder().decode(value).trim());
    await connected.promise;
    expect(running(daemon)).toBe(true);

    killCall(proc.pid);
    await proc.exited;
    expect(await Promise.race([dropped.promise, Bun.sleep(3_000).then(() => "still connected")])).toBe("dropped");
    expect(running(daemon)).toBe(true);
  } finally {
    proc.kill("SIGKILL");
    if (daemon > 0 && running(daemon)) process.kill(daemon, "SIGKILL");
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
