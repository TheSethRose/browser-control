import { spawnSync } from "bun";

/**
 * Stop a timed-out wrapper call: the wrapper and any curl under it. Nothing else is signalled, because
 * the wrapper may be starting the daemon that the rest of the run uses.
 */
export function killCall(wrapper: number): void {
  const ps = spawnSync(["ps", "-axo", "pid=,ppid=,comm="]);
  const children = new Map<number, { pid: number; curl: boolean }[]>();
  for (const line of ps.stdout.toString().split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const ppid = Number(m[2]);
    // macOS prints the full path, Linux only the name.
    const child = { pid: Number(m[1]), curl: /(^|\/)curl$/.test(m[3]!.trim()) };
    children.set(ppid, [...(children.get(ppid) ?? []), child]);
  }
  const tree = [{ pid: wrapper, curl: false }];
  for (const { pid } of tree) tree.push(...(children.get(pid) ?? []));
  for (const { pid, curl } of tree) {
    if (pid !== wrapper && !curl) continue;
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
}
