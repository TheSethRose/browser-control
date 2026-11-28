import { describe, expect, test } from "bun:test";
import { decide, isDocsOnly } from "../.github/scripts/e2e-gate";

describe("e2e gate", () => {
  test("docs-only means every path is markdown, under docs/, or a root LICENSE file", () => {
    expect(isDocsOnly(["README.md", "docs/PLAN.md", "docs/img/a.png", "LICENSE", "tests/e2e/README.md"])).toBe(true);
    expect(isDocsOnly(["README.md", "src/index.ts"])).toBe(false);
    expect(isDocsOnly([".github/workflows/ci.yml"])).toBe(false);
    expect(isDocsOnly(["extension/LICENSE"])).toBe(false);
    expect(isDocsOnly([])).toBe(false);
  });

  test("runs unless a skip is proven", () => {
    const code = ["src/index.ts"];
    expect(decide({ event: "workflow_dispatch" }).run).toBe(true);
    expect(decide({ event: "pull_request" }).run).toBe(true);
    expect(decide({ event: "pull_request", changedFiles: code }).run).toBe(true);
    expect(decide({ event: "push", ref: "refs/heads/main", changedFiles: code }).run).toBe(true);
    expect(decide({ event: "push", ref: "refs/heads/main", changedFiles: code, testedTree: false }).run).toBe(true);
    expect(decide({ event: "pull_request", changedFiles: code, testedTree: true }).run).toBe(true);
    expect(decide({ event: "push", ref: "refs/heads/other", changedFiles: code, testedTree: true }).run).toBe(true);
  });

  test("skips docs-only changes and a main push whose tree passed on its PR", () => {
    expect(decide({ event: "pull_request", changedFiles: ["README.md"] }).run).toBe(false);
    expect(decide({ event: "push", ref: "refs/heads/main", changedFiles: ["docs/x.md"] }).run).toBe(false);
    expect(decide({ event: "push", ref: "refs/heads/main", changedFiles: ["src/index.ts"], testedTree: true }).run).toBe(false);
  });
});
