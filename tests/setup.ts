import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests must not depend on the machine's backend or natural-browsing config or drive a real browser extension.
process.env["BROWSER_CONTROL_BACKENDS"] = "cdp";
process.env["BROWSER_CONTROL_NATURAL"] = "off";
// Never read or write the user's real ~/.config/browser-control (pacing, recipes, notes) from a test.
if (!process.env["XDG_CONFIG_HOME"]) process.env["XDG_CONFIG_HOME"] = mkdtempSync(join(tmpdir(), "bc-test-config-"));
