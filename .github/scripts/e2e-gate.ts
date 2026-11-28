// Decides whether CI's e2e shards run. Writes `run=true|false` and `reason=...` to $GITHUB_OUTPUT.
// Skips only for a docs-only change, or for a push to main whose tree a pull request's successful
// CI run already tested. Any error or missing fact means the shards run.
import { appendFileSync, readFileSync } from "node:fs";

const DOCS_ONLY = [/\.md$/, /^docs\//, /^LICENSE[^/]*$/];

/** True only when every path is documentation; an empty or unknown list is not docs-only. */
export function isDocsOnly(files: readonly string[]): boolean {
  return files.length > 0 && files.every((f) => DOCS_ONLY.some((re) => re.test(f)));
}

export type GateFacts = {
  event: string;
  ref?: string;
  /** Changed paths, or undefined when they could not be listed. */
  changedFiles?: readonly string[];
  /** Push to main only: the pushed tree equals the tree of a PR head whose CI run succeeded. */
  testedTree?: boolean;
};

export function decide(f: GateFacts): { run: boolean; reason: string } {
  if (f.event !== "pull_request" && f.event !== "push") return { run: true, reason: `event ${f.event}` };
  if (f.changedFiles === undefined) return { run: true, reason: "changed files unknown" };
  if (isDocsOnly(f.changedFiles)) return { run: false, reason: `docs-only change (${f.changedFiles.length} files)` };
  if (f.event === "push" && f.ref === "refs/heads/main" && f.testedTree === true) {
    return { run: false, reason: "tree already passed CI on its pull request" };
  }
  return { run: true, reason: "code changed" };
}

function sh(cmd: string[]): string | undefined {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) {
    console.log(`::notice::${cmd.slice(0, 3).join(" ")} failed: ${p.stderr.toString().trim().slice(0, 300)}`);
    return undefined;
  }
  return p.stdout.toString().trim();
}

const ZERO = /^0+$/;
const fetchCommit = (sha: string) => sh(["git", "fetch", "--no-tags", "--depth=1", "origin", sha]) !== undefined;
const treeOf = (sha: string) => sh(["git", "rev-parse", `${sha}^{tree}`]);

function changedFiles(event: string, payload: any, sha: string): string[] | undefined {
  // pull_request checks out the merge commit; its first parent is the base it merges into.
  let from: string | undefined;
  if (event === "pull_request") from = "HEAD^1";
  else if (event === "push") {
    const before = String(payload.before ?? "");
    if (!before || ZERO.test(before) || !fetchCommit(before)) return undefined;
    from = before;
  }
  if (!from) return undefined;
  const out = sh(["git", "diff", "--name-only", from, event === "pull_request" ? "HEAD" : sha]);
  return out === undefined ? undefined : out.split("\n").filter(Boolean);
}

function testedTree(repo: string, sha: string): boolean {
  const prs = sh(["gh", "api", `repos/${repo}/commits/${sha}/pulls`]);
  if (prs === undefined) return false;
  const pr = (JSON.parse(prs) as any[]).find((p) => p.merge_commit_sha === sha && p.base?.ref === "main");
  const head = pr?.head?.sha as string | undefined;
  if (!head) return false;
  const mine = treeOf(sha);
  if (!mine || !fetchCommit(head) || treeOf(head) !== mine) return false;
  const runs = sh([
    "gh", "api",
    `repos/${repo}/actions/runs?head_sha=${head}&event=pull_request&status=success&per_page=100`,
  ]);
  if (runs === undefined) return false;
  const ok = (JSON.parse(runs).workflow_runs as any[]).some(
    (r) => r.path === ".github/workflows/ci.yml" && r.conclusion === "success",
  );
  console.log(`PR #${pr.number} head ${head}: tree ${mine} matches; successful CI run ${ok ? "found" : "not found"}`);
  return ok;
}

if (import.meta.main) {
  let verdict = { run: true, reason: "gate error" };
  try {
    const event = process.env["GITHUB_EVENT_NAME"] ?? "";
    const ref = process.env["GITHUB_REF"];
    const sha = process.env["GITHUB_SHA"] ?? "HEAD";
    const repo = process.env["GITHUB_REPOSITORY"] ?? "";
    const path = process.env["GITHUB_EVENT_PATH"];
    const payload = path ? JSON.parse(readFileSync(path, "utf8")) : {};
    const files = changedFiles(event, payload, sha);
    if (files) console.log(`changed files:\n${files.join("\n")}`);
    const facts: GateFacts = { event, ref, changedFiles: files };
    if (event === "push" && ref === "refs/heads/main" && files && !isDocsOnly(files) && repo) {
      facts.testedTree = testedTree(repo, sha);
    }
    verdict = decide(facts);
  } catch (error) {
    console.log(`::warning::e2e gate failed, running the shards: ${error}`);
  }
  console.log(`e2e shards: ${verdict.run ? "run" : "skip"} (${verdict.reason})`);
  const out = process.env["GITHUB_OUTPUT"];
  if (out) appendFileSync(out, `run=${verdict.run}\nreason=${verdict.reason}\n`);
}
