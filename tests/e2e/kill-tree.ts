import { spawnSync } from "bun";

/**
 * Kill `root` and everything it started, except a daemon (`--serve`). The wrapper may have just
 * started the daemon that later calls in the run share, so killing the process group is not an option.
 */
export function killTree(root: number): void {
  const ps = spawnSync(["ps", "-axo", "pid=,ppid=,command="]);
  const children = new Map<number, number[]>();
  for (const line of ps.stdout.toString().split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || / --serve /.test(m[3]!)) continue;
    const ppid = Number(m[2]);
    children.set(ppid, [...(children.get(ppid) ?? []), Number(m[1])]);
  }
  const pids = [root];
  for (const pid of pids) pids.push(...(children.get(pid) ?? []));
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
}
