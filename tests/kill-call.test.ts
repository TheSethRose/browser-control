import { expect, test } from "bun:test";
import { spawn, spawnSync } from "bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killCall } from "./e2e/kill-call";

// A killed process can linger as a zombie on Linux, where `kill(pid, 0)` still succeeds.
const running = (pid: number) => /^[^Z]/.test(spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim());

for (const [name, delay] of [
  ["a connected curl", 0],
  ["a curl launched after the kill", 1],
] as const) {
  test(`killCall stops ${name} but not the daemon the wrapper started`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "bc-kill-call-"));
    const wrapper = join(dir, "wrapper.sh");
    // Like the wrapper: a background daemon, then curl inside a command substitution.
    writeFileSync(
      wrapper,
      'sleep 30 >/dev/null 2>&1 &\necho $!\nout="$(sleep "$2"; printf x | curl -sS --data-binary @- "$1"; :)"\necho "$out"\n',
    );
    const connected = Promise.withResolvers<void>();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 60,
      fetch() {
        connected.resolve();
        return new Promise<Response>(() => {});
      },
    });
    const proc = spawn(["bash", wrapper, `http://127.0.0.1:${server.port}/`, String(delay)], { stdout: "pipe", stderr: "pipe" });
    // The subshell and curl hold stderr, so it closes only once both are gone, as `bc` needs.
    const closed = new Response(proc.stderr).text().then(() => "closed");
    let daemon = 0;
    let stop: (() => void) | undefined;
    try {
      const { value } = await proc.stdout.getReader().read();
      daemon = Number(new TextDecoder().decode(value).trim());
      if (delay === 0) await connected.promise;
      else await Bun.sleep(200); // in the subshell, before curl
      expect(running(daemon)).toBe(true);

      stop = killCall(proc.pid);
      expect(await Promise.race([closed, Bun.sleep(4_000).then(() => "still open")])).toBe("closed");
      expect(running(daemon)).toBe(true);
    } finally {
      stop?.();
      proc.kill("SIGKILL");
      if (daemon > 0 && running(daemon)) process.kill(daemon, "SIGKILL");
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);
}
