import { describe, expect, it } from "vitest";
import type { Clock } from "../src/clock.ts";
import { SonarError, createSonar, isClosed } from "../src/sonar.ts";
import type { Sonar, SonarOptions } from "../src/sonar.ts";
import { createFakeFetch } from "./helpers/fakeFetch.ts";
import type { FetchReply } from "./helpers/fakeFetch.ts";

const PROJECT = "PranavAga_prl-citizen-frontend";
const HEAD = "7a1b9db424a37f98b190eb09f1d41e55c153f7e7";
const TOKEN = "fake-sonar-token-0123456789abcdef";
const ISSUES = "/api/issues/search";
const GATE = "/api/qualitygates/project_status";
const PRS = "/api/project_pull_requests/list";

/** Sleeps never wait; they are only recorded. */
function recordingClock(): Clock & { slept: number[] } {
  const slept: number[] = [];
  return {
    slept,
    now: () => 0,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
    every: () => () => undefined,
  };
}

function issue(n: number, extra: Record<string, unknown> = {}) {
  return { key: `AZ${n}`, rule: "typescript:S7773", component: `${PROJECT}:src/a${n}.ts`, message: "Prefer Number.", status: "OPEN", line: n, ...extra };
}

function page(issues: unknown[], total: number, pageIndex = 1): FetchReply {
  return { body: { total, issues, paging: { pageIndex, pageSize: 500, total } } };
}

function prList(sha: string | undefined, key = "4"): FetchReply {
  const commit = sha === undefined ? {} : { commit: { sha } };
  return { body: { pullRequests: [{ key, branch: "night/x", base: "master", status: { qualityGateStatus: "OK" }, ...commit }] } };
}

function setup(answer: (url: string) => FetchReply | undefined, extra: Partial<SonarOptions> = {}) {
  const fetch = createFakeFetch(answer);
  const clock = recordingClock();
  const sonar: Sonar = createSonar({ fetch, host: "https://sonarcloud.io/", organization: "pranavaga", project: PROJECT, clock, ...extra });
  return { fetch, clock, sonar };
}

async function failure(promise: Promise<unknown>): Promise<SonarError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SonarError) return error;
    throw error;
  }
  throw new Error("expected a SonarError");
}

describe("openIssues", () => {
  it("asks for open and confirmed issues of the given rules, with no facets", async () => {
    const { fetch, sonar } = setup(() => page([issue(1)], 1));
    const found = await sonar.openIssues(["typescript:S7773", "external_eslint_repo:prefer-template"]);
    expect(found.map((i) => i.key)).toEqual(["AZ1"]);
    expect(fetch.paths()).toEqual([
      `${ISSUES}?componentKeys=${PROJECT}&rules=typescript%3AS7773%2Cexternal_eslint_repo%3Aprefer-template&issueStatuses=OPEN%2CCONFIRMED&ps=500&p=1`,
    ]);
    expect(fetch.calls[0]?.url.startsWith("https://sonarcloud.io/api/")).toBe(true);
    expect(fetch.calls[0]?.url).not.toContain("facets");
  });

  it("reads every page", async () => {
    const all = Array.from({ length: 1200 }, (_, i) => issue(i));
    const { fetch, sonar } = setup((url) => {
      const p = Number(new URL(url).searchParams.get("p"));
      return page(all.slice((p - 1) * 500, p * 500), 1200, p);
    });
    const found = await sonar.openIssues(["typescript:S7773"]);
    expect(found).toHaveLength(1200);
    expect(fetch.paths().map((path) => /p=(\d+)$/.exec(path)?.[1])).toEqual(["1", "2", "3"]);
  });

  it("strips every trailing slash from the host", async () => {
    for (const host of ["https://sonarcloud.io", "https://sonarcloud.io/", "https://sonarcloud.io////"]) {
      const { fetch, sonar } = setup(() => page([], 0), { host });
      await sonar.openIssues(["typescript:S7773"]);
      expect(fetch.calls[0]?.url.startsWith("https://sonarcloud.io/api/issues/search?")).toBe(true);
    }
  });

  it("stops on an empty page even when the total says there is more", async () => {
    const { fetch, sonar } = setup(() => page([], 7));
    expect(await sonar.openIssues(["typescript:S7773"])).toEqual([]);
    expect(fetch.calls).toHaveLength(1);
  });

  it("makes no request without rules, instead of asking for every issue", async () => {
    const { fetch, sonar } = setup(() => page([issue(1)], 1));
    expect(await sonar.openIssues([])).toEqual([]);
    expect(fetch.calls).toHaveLength(0);
  });

  it("maps the optional fields and prefers issueStatus to status", async () => {
    const full = issue(1, { issueStatus: "CONFIRMED", status: "RESOLVED", severity: "MINOR", type: "CODE_SMELL", effort: "5min", creationDate: "2026-12-01T00:00:00+0000" });
    const { sonar } = setup(() => page([full, { key: "B", rule: "r", component: "c", message: "m", status: "OPEN" }], 2));
    const [first, second] = await sonar.openIssues(["r"]);
    expect(first).toEqual({
      key: "AZ1",
      rule: "typescript:S7773",
      component: `${PROJECT}:src/a1.ts`,
      message: "Prefer Number.",
      status: "CONFIRMED",
      line: 1,
      severity: "MINOR",
      type: "CODE_SMELL",
      effort: "5min",
      creationDate: "2026-12-01T00:00:00+0000",
    });
    expect(second).toEqual({ key: "B", rule: "r", component: "c", message: "m", status: "OPEN" });
  });

  it("refuses a result set it cannot page to the end", async () => {
    const { sonar } = setup(() => page([issue(1)], 10_001));
    const error = await failure(sonar.openIssues(["typescript:S7773"]));
    expect(error.kind).toBe("limit");
  });
});

describe("issue", () => {
  it("asks for one issue in any status and returns a closed one as closed", async () => {
    const closed = issue(5, { status: "CLOSED", issueStatus: "FIXED" });
    const { fetch, sonar } = setup(() => page([closed], 1));
    const found = await sonar.issue("AZ5");
    expect(found?.status).toBe("FIXED");
    expect(found !== undefined && isClosed(found)).toBe(true);
    expect(fetch.paths()).toEqual([`${ISSUES}?issues=AZ5&componentKeys=${PROJECT}&ps=1`]);
    expect(fetch.calls[0]?.url).not.toContain("issueStatuses");
  });

  it("answers undefined for an issue SonarQube does not know", async () => {
    const { sonar } = setup(() => page([], 0));
    expect(await sonar.issue("nope")).toBeUndefined();
  });

  it("counts OPEN, CONFIRMED and REOPENED as not closed", () => {
    const base = { key: "k", rule: "r", component: "c", message: "m" };
    expect(["OPEN", "CONFIRMED", "REOPENED"].map((status) => isClosed({ ...base, status }))).toEqual([false, false, false]);
    expect(["CLOSED", "FIXED", "FALSE_POSITIVE"].map((status) => isClosed({ ...base, status }))).toEqual([true, true, true]);
  });
});

describe("authorization", () => {
  it("sends a bearer token only when it has one", async () => {
    const withToken = setup(() => page([], 0), { token: TOKEN });
    await withToken.sonar.openIssues(["r"]);
    expect(withToken.fetch.calls[0]?.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);

    const without = setup(() => page([], 0));
    await without.sonar.openIssues(["r"]);
    expect(Object.keys(without.fetch.calls[0]?.headers ?? {})).not.toContain("Authorization");
    expect(without.fetch.calls[0]?.headers["Accept"]).toBe("application/json");
  });

  it("treats an empty token as no token", async () => {
    const { fetch, sonar } = setup(() => page([], 0), { token: "" });
    await sonar.openIssues(["r"]);
    expect(Object.keys(fetch.calls[0]?.headers ?? {})).not.toContain("Authorization");
  });

  it("keeps the token out of every error", async () => {
    const echo = `${TOKEN} was rejected`;
    const cases: FetchReply[] = [
      { status: 500, body: { errors: [{ msg: echo }] } },
      { status: 401, body: { errors: [{ msg: echo }] } },
      new Error(`connect failed for Bearer ${TOKEN}`),
      { body: `not json ${TOKEN}` },
      { body: { paging: { total: `${TOKEN}` } } },
    ];
    for (const reply of cases) {
      const { sonar } = setup(() => reply, { token: TOKEN });
      const error = await failure(sonar.openIssues(["r"]));
      expect(error.message).not.toContain(TOKEN);
    }
  });
});

describe("prGate", () => {
  const gateBody = {
    projectStatus: {
      status: "OK",
      conditions: [{ status: "OK", metricKey: "new_violations", comparator: "GT", errorThreshold: "0", actualValue: "0" }, { status: "OK", metricKey: "new_coverage" }],
    },
  };

  function route(url: string): FetchReply | undefined {
    if (url.includes(PRS)) return prList(HEAD);
    if (url.includes(GATE)) return { body: gateBody };
    return undefined;
  }

  it("is ok for the analysed head commit, with its conditions", async () => {
    const { fetch, sonar } = setup(route);
    const gate = await sonar.prGate(4, HEAD);
    expect(gate).toEqual({
      state: "ok",
      conditions: [
        { metric: "new_violations", status: "OK", comparator: "GT", threshold: "0", actual: "0" },
        { metric: "new_coverage", status: "OK" },
      ],
    });
    expect(fetch.paths()).toEqual([`${PRS}?project=${PROJECT}`, `${GATE}?projectKey=${PROJECT}&pullRequest=4`]);
  });

  it("is error when the gate says ERROR", async () => {
    const { sonar } = setup((url) => (url.includes(GATE) ? { body: { projectStatus: { status: "ERROR" } } } : route(url)));
    expect(await sonar.prGate("4", HEAD)).toEqual({ state: "error", conditions: [] });
  });

  it("is pending while the PR is not analysed (404), not an error", async () => {
    const notFound = { status: 404, body: { errors: [{ msg: "Component 'x' of pull request '999' not found" }] } };
    const { fetch, sonar } = setup((url) => (url.includes(GATE) ? notFound : prList(HEAD, "999")));
    expect(await sonar.prGate(999, HEAD)).toEqual({ state: "pending" });
    expect(fetch.paths()).toHaveLength(2);
    expect(fetch.paths()[1]).toContain("pullRequest=999");
  });

  it("is pending when the analysed commit is not the head commit, without asking for the gate", async () => {
    const { fetch, sonar } = setup(route);
    expect(await sonar.prGate(4, "0".repeat(40))).toEqual({ state: "pending" });
    expect(fetch.paths()).toEqual([`${PRS}?project=${PROJECT}`]);
  });

  it("is pending when the PR is missing from the list or has no commit yet", async () => {
    const missing = setup(() => prList(HEAD, "7"));
    expect(await missing.sonar.prGate(4, HEAD)).toEqual({ state: "pending" });
    const noCommit = setup(() => prList(undefined));
    expect(await noCommit.sonar.prGate(4, HEAD)).toEqual({ state: "pending" });
  });

  it("does not take a 404 for the PR list as pending", async () => {
    const { sonar } = setup(() => ({ status: 404, body: {} }));
    const error = await failure(sonar.prGate(4, HEAD));
    expect([error.kind, error.status]).toEqual(["http", 404]);
  });

  it("fails on a gate status it does not know", async () => {
    const { sonar } = setup((url) => (url.includes(GATE) ? { body: { projectStatus: { status: "NONE" } } } : route(url)));
    const error = await failure(sonar.prGate(4, HEAD));
    expect(error.kind).toBe("json");
  });
});

describe("prNewIssues and branchGate", () => {
  it("lists the open issues of a PR's analysis", async () => {
    const { fetch, sonar } = setup(() => page([issue(1), issue(2)], 2));
    expect(await sonar.prNewIssues(4)).toHaveLength(2);
    expect(fetch.paths()).toEqual([`${ISSUES}?componentKeys=${PROJECT}&pullRequest=4&issueStatuses=OPEN%2CCONFIRMED&ps=500&p=1`]);
  });

  it("reads the gate of a branch, and a missing branch is an error", async () => {
    const ok = setup(() => ({ body: { projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_reliability_rating", actualValue: "4" }] } } }));
    const gate = await ok.sonar.branchGate("master");
    expect(gate).toEqual({ state: "error", conditions: [{ metric: "new_reliability_rating", status: "ERROR", actual: "4" }] });
    expect(ok.fetch.paths()).toEqual([`${GATE}?projectKey=${PROJECT}&branch=master`]);

    const missing = setup(() => ({ status: 404, body: {} }));
    expect((await failure(missing.sonar.branchGate("nope"))).status).toBe(404);
  });
});

describe("analysisRevision", () => {
  const SEARCH = "/api/project_analyses/search";

  it("reads the revision of the newest analysis of a branch", async () => {
    const { fetch, sonar } = setup(() => ({ body: { analyses: [{ key: "a2", revision: HEAD }] } }));
    expect(await sonar.analysisRevision("master")).toBe(HEAD);
    expect(fetch.paths()).toEqual([`${SEARCH}?project=${PROJECT}&branch=master&ps=1`]);
  });

  it("is undefined when there is no analysis, or it has no revision", async () => {
    expect(await setup(() => ({ body: { analyses: [] } })).sonar.analysisRevision("master")).toBeUndefined();
    expect(await setup(() => ({ body: { analyses: [{ key: "a1" }] } })).sonar.analysisRevision("master")).toBeUndefined();
  });

  it("fails for an HTTP error or a malformed body", async () => {
    expect((await failure(setup(() => ({ status: 404, body: {} })).sonar.analysisRevision("nope"))).status).toBe(404);
    expect((await failure(setup(() => ({ body: {} })).sonar.analysisRevision("master"))).kind).toBe("json");
  });
});

describe("measures and ruleName", () => {
  it("reads numeric values, with or without a branch, and skips a metric without one", async () => {
    const body = { component: { measures: [{ metric: "sqale_index", value: "1234" }, { metric: "coverage", value: "81.5" }, { metric: "code_smells" }, { metric: "x", value: "n/a" }] } };
    const { fetch, sonar } = setup(() => ({ body }));
    expect(await sonar.measures(["sqale_index", "code_smells", "coverage"], "master")).toEqual({ sqale_index: 1234, coverage: 81.5 });
    await sonar.measures(["coverage"]);
    expect(fetch.paths()).toEqual([
      `/api/measures/component?component=${PROJECT}&metricKeys=sqale_index%2Ccode_smells%2Ccoverage&branch=master`,
      `/api/measures/component?component=${PROJECT}&metricKeys=coverage`,
    ]);
  });

  it("looks a rule name up once and keeps it", async () => {
    const { fetch, sonar } = setup(() => ({ body: { rule: { key: "r", name: "Prefer template literals" } } }));
    expect(await sonar.ruleName("external_eslint_repo:prefer-template")).toBe("Prefer template literals");
    expect(await sonar.ruleName("external_eslint_repo:prefer-template")).toBe("Prefer template literals");
    expect(fetch.paths()).toEqual(["/api/rules/show?key=external_eslint_repo%3Aprefer-template&organization=pranavaga"]);
  });
});

describe("errors and retries", () => {
  it("retries a 429 and then succeeds, backing off through the clock", async () => {
    let calls = 0;
    const { clock, sonar, fetch } = setup(() => {
      calls += 1;
      return calls === 1 ? { status: 429, body: "slow down" } : page([issue(1)], 1);
    });
    expect(await sonar.openIssues(["r"])).toHaveLength(1);
    expect(fetch.calls).toHaveLength(2);
    expect(clock.slept).toEqual([1000]);
  });

  it("gives up after three 500s with an http error", async () => {
    const { clock, sonar, fetch } = setup(() => ({ status: 500, body: { errors: [{ msg: "boom" }] } }));
    const error = await failure(sonar.openIssues(["r"]));
    expect([error.kind, error.status]).toEqual(["http", 500]);
    expect(error.message).toContain("boom");
    expect(fetch.calls).toHaveLength(3);
    expect(clock.slept).toEqual([1000, 2000]);
  });

  it("honours retry options", async () => {
    const { clock, fetch, sonar } = setup(() => ({ status: 503 }), { maxAttempts: 2, retryDelayMs: 50 });
    await failure(sonar.openIssues(["r"]));
    expect(fetch.calls).toHaveLength(2);
    expect(clock.slept).toEqual([50]);
  });

  it("does not retry a 4xx other than 429", async () => {
    for (const status of [400, 401, 403, 404]) {
      const { clock, fetch, sonar } = setup(() => ({ status, body: { errors: [{ msg: "no" }] } }));
      const error = await failure(sonar.openIssues(["r"]));
      expect(error.status).toBe(status);
      expect(fetch.calls).toHaveLength(1);
      expect(clock.slept).toEqual([]);
    }
  });

  it("reports a network failure as its own kind, after retrying", async () => {
    const { fetch, sonar } = setup(() => new Error("getaddrinfo ENOTFOUND sonarcloud.io"));
    const error = await failure(sonar.openIssues(["r"]));
    expect([error.kind, error.status]).toEqual(["network", undefined]);
    expect(error.message).toContain("ENOTFOUND");
    expect(fetch.calls).toHaveLength(3);
  });

  it("reports a body that is not JSON, or not the expected shape, as a json error", async () => {
    const garbage = setup(() => ({ body: "<html>oops</html>" }));
    expect((await failure(garbage.sonar.openIssues(["r"]))).kind).toBe("json");
    expect(garbage.fetch.calls).toHaveLength(1);

    const shapes: unknown[] = [[], { paging: { total: 1 } }, { issues: [], paging: {} }, { issues: [5], paging: { total: 1 } }, { issues: [{ key: 1 }], paging: { total: 1 } }];
    for (const body of shapes) {
      const odd = setup(() => ({ body }));
      expect((await failure(odd.sonar.openIssues(["r"]))).kind).toBe("json");
    }
  });

  it("reports an unreadable error body without losing the status", async () => {
    const { sonar } = setup(() => ({ status: 502, body: "<html>bad gateway</html>" }), { maxAttempts: 1 });
    const error = await failure(sonar.openIssues(["r"]));
    expect(error.message).toBe("sonarqube /api/issues/search: HTTP 502");
  });

  it("names the path in the message", async () => {
    const { sonar } = setup(() => ({ status: 403 }));
    expect((await failure(sonar.ruleName("r"))).message).toContain("/api/rules/show");
  });
});
