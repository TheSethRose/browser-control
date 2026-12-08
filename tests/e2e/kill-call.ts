import { spawnSync } from "bun";

const signal = (pid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(pid, sig);
  } catch {}
};

/**
 * Stop a timed-out wrapper call: the wrapper and any curl under it. Nothing else is signalled, because
 * the wrapper may be starting the daemon that the rest of the run uses. A subshell can outlive the
 * wrapper and launch curl late, so this keeps looking until the returned function is called.
 */
export function killCall(wrapper: number): () => void {
  const tree = new Set([wrapper]);
  const sweep = () => {
    const children = new Map<number, number[]>();
    const curls = new Set<number>();
    for (const line of spawnSync(["ps", "-axo", "pid=,ppid=,comm="]).stdout.toString().split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      children.set(ppid, [...(children.get(ppid) ?? []), pid]);
      // macOS prints the full path, Linux only the name.
      if (/(^|\/)curl$/.test(m[3]!.trim())) curls.add(pid);
    }
    // A Set visits entries added while it is being walked, so this reaches every descendant.
    for (const pid of tree) for (const child of children.get(pid) ?? []) tree.add(child);
    for (const pid of tree) if (curls.has(pid)) signal(pid, "SIGTERM");
  };
  // Frozen, the wrapper can't start a subshell between the first look and its own kill.
  signal(wrapper, "SIGSTOP");
  sweep();
  signal(wrapper, "SIGKILL");
  const timer = setInterval(sweep, 200);
  return () => clearInterval(timer);
}
