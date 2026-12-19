import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { describe, expect, it } from "vitest";
import { RULES_DIR, fillTemplate, retryPrompt, templateFor, templateName, writeJobPrompt } from "../src/prompt.ts";
import { tempDir } from "./helpers/project.ts";

const FIELDS = { file: "src/a.ts", line: 12, message: "Prefer Number.parseInt", snippet: "const b = parseInt(x);" };

describe("templateName", () => {
  it("maps each allowlisted rule to its template file", () => {
    expect(templateName("typescript:S7773")).toBe("S7773.md");
    expect(templateName("external_eslint_repo:prefer-template")).toBe("prefer-template.md");
    expect(templateName("external_eslint_repo:no-else-return")).toBe("no-else-return.md");
    expect(templateName("external_eslint_repo:@typescript-eslint/no-unnecessary-type-assertion")).toBe("no-unnecessary-type-assertion.md");
  });

  it("keeps a rule with no prefix as it is", () => {
    expect(templateName("S1234")).toBe("S1234.md");
  });
});

describe("templateFor", () => {
  it("reads the real templates, and each fills with the four fields", () => {
    for (const rule of [
      "typescript:S7773",
      "external_eslint_repo:prefer-template",
      "external_eslint_repo:no-else-return",
      "external_eslint_repo:@typescript-eslint/no-unnecessary-type-assertion",
    ]) {
      const filled = fillTemplate(templateFor(rule, RULES_DIR), FIELDS);
      expect(filled, rule).toContain("src/a.ts");
      expect(filled, rule).not.toContain("{{");
    }
  });

  it("throws for a rule with no template, naming the rule and the expected file", () => {
    expect(() => templateFor("typescript:S0000")).toThrow(/no prompt template for rule typescript:S0000 \(expected .*S0000\.md\)/);
  });

  it("looks in the folder it is given", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "S1.md"), "own {{file}}");
    expect(templateFor("typescript:S1", dir)).toBe("own {{file}}");
  });
});

describe("fillTemplate", () => {
  it("fills file, line, message and snippet, every occurrence", () => {
    const text = fillTemplate("{{file}}:{{line}} {{message}} / {{ snippet }} / {{file}}", FIELDS);
    expect(text).toBe("src/a.ts:12 Prefer Number.parseInt / const b = parseInt(x); / src/a.ts");
  });

  it("never reads a placeholder inside a value", () => {
    expect(fillTemplate("{{snippet}}", { ...FIELDS, snippet: "const t = `{{x}}`;" })).toBe("const t = `{{x}}`;");
  });

  it("throws on an unknown placeholder, and on one that never closes", () => {
    expect(() => fillTemplate("hello {{who}}", FIELDS)).toThrow("unfilled placeholder {{who}}");
    expect(() => fillTemplate("hello {{file", FIELDS)).toThrow("unclosed {{");
    expect(() => fillTemplate("{{constructor}}", FIELDS)).toThrow("unfilled placeholder {{constructor}}");
  });

  it("returns a template with no placeholders as it is", () => {
    expect(fillTemplate("plain", FIELDS)).toBe("plain");
  });
});

describe("retryPrompt", () => {
  const filled = "Fix it.\n";

  it("adds the rejection, the error lines in a fence, and the closing instruction, and nothing else", () => {
    const text = retryPrompt(filled, ["eslint failed", "  3:7  error  Replace `x`"], 12);
    expect(text).toBe(
      [
        "Fix it.",
        "",
        "Your previous attempt was rejected. The file is back to its original state. The checks reported:",
        "```",
        "eslint failed",
        "  3:7  error  Replace `x`",
        "```",
        "",
        "Fix line 12 again, following the instructions above.",
        "",
      ].join("\n"),
    );
    expect(text).not.toContain("diff --git");
  });

  it("uses a longer fence when the lines hold backticks", () => {
    const text = retryPrompt(filled, ["bad ``` fence"], 3);
    expect(text).toContain("````\nbad ``` fence\n````");
  });
});

describe("writeJobPrompt", () => {
  it("writes <nightDir>/prompts/<key>-a<N>.md and returns an absolute path", () => {
    const dir = tempDir();
    const path = writeJobPrompt(dir, "K1", 2, "first");
    expect(isAbsolute(path)).toBe(true);
    expect(path.replaceAll("\\", "/")).toMatch(/\/prompts\/K1-a2\.md$/);
    expect(readFileSync(path, "utf8")).toBe("first");
  });

  it("returns an existing prompt unchanged: a resumed attempt keeps the text it had", () => {
    const dir = tempDir();
    const path = writeJobPrompt(dir, "K1", 2, "first");
    expect(writeJobPrompt(dir, "K1", 2, "second")).toBe(path);
    expect(readFileSync(path, "utf8")).toBe("first");
  });

  it("works in a night folder that has no prompts folder yet", () => {
    const dir = join(tempDir(), "night");
    mkdirSync(dir);
    expect(existsSync(writeJobPrompt(dir, "K2", 1, "x"))).toBe(true);
  });
});
