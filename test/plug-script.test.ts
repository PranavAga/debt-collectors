import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = resolve(import.meta.dirname, "../scripts/plug-test.ps1");

/**
 * Windows PowerShell 5.1 refuses a script with `"$name: text"` in a double-quoted string (it reads
 * `$name:` as a drive-qualified variable), so the plug test must parse there. The parser reports every
 * such error without running a line of the script.
 */
describe.skipIf(process.platform !== "win32")("scripts/plug-test.ps1", () => {
  it("parses on Windows PowerShell with no errors", () => {
    const command = [
      "$tokens = $null; $errors = $null;",
      `[void][System.Management.Automation.Language.Parser]::ParseFile('${SCRIPT}', [ref]$tokens, [ref]$errors);`,
      "if ($errors.Count -gt 0) { $errors | ForEach-Object { $_.Message }; exit 1 }",
    ].join(" ");
    let output = "";
    try {
      output = execFileSync("powershell", ["-NoProfile", "-Command", command], { encoding: "utf8" });
    } catch (error) {
      output = error instanceof Error ? error.message : String(error);
    }
    expect(output.trim()).toBe("");
  });
});
