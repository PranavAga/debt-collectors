/**
 * A read-only look at the real SonarQube Cloud and GitHub, to see that the M3 clients agree with them.
 * It only calls reading methods: no create, merge, label or delete. Run: `node scripts/live-check.ts`.
 */
import { resolve } from "node:path";
import { systemClock } from "../src/clock.ts";
import { loadConfig } from "../src/config.ts";
import { createGitHub } from "../src/github.ts";
import { execRunner } from "../src/proc.ts";
import { createSonar } from "../src/sonar.ts";

const PR = 4;
const PR_BRANCH = "night/AaKJ6gCSxaliKM4HeQgY";
const PR_HEAD = "7a1b9db424a37f98b190eb09f1d41e55c153f7e7";

function show(title: string, value: unknown): void {
  console.log(`\n== ${title}\n${JSON.stringify(value, null, 2)}`);
}

async function main(): Promise<void> {
  const config = loadConfig(resolve(import.meta.dirname, "../config/night.config.json"));
  const token = process.env["SONAR_TOKEN"];
  const sonar = createSonar({ fetch, clock: systemClock, ...config.sonar, ...(token === undefined ? {} : { token }) });
  const github = createGitHub({ run: execRunner(), repo: config.repo, cwd: process.cwd(), baseBranch: config.baseBranch });

  const perRule: Record<string, number> = {};
  for (const rule of config.allowlist) perRule[rule] = (await sonar.openIssues([rule])).length;
  show("openIssues per allowlisted rule", perRule);

  show(`prGate(${PR}, head)`, await sonar.prGate(PR, PR_HEAD));
  show(`prGate(${PR}, wrong sha)`, await sonar.prGate(PR, "0".repeat(40)));
  show("prGate(999)", await sonar.prGate(999, PR_HEAD));

  show(`prChecks(${PR})`, await github.prChecks(PR));
  show(`prState(${PR})`, await github.prState(PR));
  show(`findPr(${PR_BRANCH})`, await github.findPr(PR_BRANCH));
  show("masterRuns(3)", await github.masterRuns(3));
  show("measures on master", await sonar.measures(["sqale_index", "code_smells", "coverage"], config.baseBranch));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
