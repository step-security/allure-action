import * as core from "@actions/core";
import fg from "fast-glob";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { type Mock, beforeEach, describe, expect, test, vi } from "vitest";
import { run } from "../../src/index.js";
import { ghContext, ghInput, mkOctokit, sectionMarker } from "../../src/utils.js";
import * as testUtils from "../setup.js";

vi.mock("fast-glob", () => ({ default: vi.fn() }));
vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));
vi.mock("node:fs", () => ({ existsSync: vi.fn() }));
vi.mock("@actions/core", async (importOriginal) => ({
  ...(await importOriginal()),
  error: vi.fn(),
  info: vi.fn(),
}));
vi.mock("../../src/utils.js", async (importOriginal) => {
  const setup = await import("../setup.js");

  return {
    ...(await importOriginal()),
    mkOctokit: vi.fn().mockReturnValue(setup.gh),
    ghContext: vi.fn().mockReturnValue({ repo: { owner: "owner", repo: "repo" } }),
    ghInput: vi.fn(),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  (fg as unknown as Mock).mockReset();
  (existsSync as unknown as Mock).mockReset();
  (fs.readFile as unknown as Mock).mockReset();
});

/* ---------- shared factories ---------- */

const mkPrContext = () => ({
  eventName: "pull_request",
  repo: { owner: "owner", repo: "repo" },
  payload: { pull_request: { number: 1, head: { sha: "abc123" } } },
});

const mkSuitePayload = (overrides: Record<string, unknown> = {}) => ({
  stats: { passed: 10, failed: 0, broken: 0, skipped: 0, unknown: 0 },
  duration: 5000,
  newTests: [],
  flakyTests: [],
  retryTests: [],
  ...overrides,
});

const stdInputs = (overrides: Record<string, string> = {}) => ({
  "report-directory": "test/fixtures/action",
  "github-token": "token",
  ...overrides,
});

/* ========================================
   early-exit conditions
   ======================================== */

describe("early-exit conditions", () => {
  test("aborts immediately when no GitHub token is configured", async () => {
    (ghInput as unknown as Mock).mockReturnValue(undefined);
    (ghContext as unknown as Mock).mockReturnValue({});

    await run();

    expect(core.error).toHaveBeenCalledWith("github-token input is empty — aborting");
    expect(fg).not.toHaveBeenCalled();
  });

  test("skips PR comment posting when the event carries no pull request", async () => {
    (ghInput as unknown as Mock).mockReturnValue("foo");
    (ghContext as unknown as Mock).mockReturnValue({ eventName: "" });
    (fg as unknown as Mock).mockResolvedValue([]);

    await run();

    expect(testUtils.gh.rest.issues.createComment).not.toHaveBeenCalled();
  });

  test("skips PR comment posting when pull request payload is missing", async () => {
    (ghInput as unknown as Mock).mockReturnValue("foo");
    (ghContext as unknown as Mock).mockReturnValue({ eventName: "pull_request", payload: {} });
    (fg as unknown as Mock).mockResolvedValue([]);

    await run();

    expect(testUtils.gh.rest.issues.createComment).not.toHaveBeenCalled();
  });
});

/* ========================================
   report processing
   ======================================== */

describe("report processing", () => {
  beforeEach(() => {
    (ghInput as unknown as Mock).mockImplementation((input: string) => stdInputs()[input as keyof ReturnType<typeof stdInputs>] ?? "");
    (ghContext as unknown as Mock).mockReturnValue(mkPrContext());
  });

  test("logs notification and skips posting when no summary files are found", async () => {
    (fg as unknown as Mock).mockResolvedValue([]);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(fs.readFile).not.toHaveBeenCalled();
    expect(mkOctokit).toHaveBeenCalledWith("token");
    expect(core.info).toHaveBeenCalledWith("No Allure summaries available to publish");
    expect(testUtils.gh.rest.issues.createComment).not.toHaveBeenCalled();
  });

  test("generates and posts a markdown summary table from summary files", async () => {
    const path = "report1/summary.json";
    const payload = mkSuitePayload({ name: "Test Suite 1", stats: { passed: 10, failed: 2, broken: 1 } });

    (fg as unknown as Mock).mockResolvedValue([path]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(payload));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(fs.readFile).toHaveBeenCalledTimes(1);
    expect(fs.readFile).toHaveBeenCalledWith(path, "utf-8");
    expect(mkOctokit).toHaveBeenCalledTimes(1);
    expect(mkOctokit).toHaveBeenCalledWith("token");
    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0]).toMatchObject({
      owner: "owner",
      repo: "repo",
      issue_number: 1,
    });
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).toContain("<!-- allure-report-summary -->");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).toMatchSnapshot();
  });

  test.each([false, true])(
    "generation-time CI context preserved in comment body (different-runs=%s)",
    async (differentRuns) => {
      const suites = ["Awesome", "Classic"].map((plugin, idx) => ({
        name: plugin,
        plugin,
        stats: { passed: 1 },
        remoteHref: `https://reports.example.com/${plugin}`,
        commitSha: "1234567890abcdef",
        commitHref: "https://github.com/source/project/commit/1234567890abcdef",
        ciRunName: "Generate report",
        ciRunHref: `https://github.com/source/project/actions/runs/${differentRuns ? idx + 1 : 1}`,
      }));

      (fg as unknown as Mock).mockResolvedValue(suites.map(({ plugin }) => `${plugin}/summary.json`));
      suites.forEach((s) => (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(s)));
      (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

      await run();

      const { body } = testUtils.gh.rest.issues.createComment.mock.calls[0][0];
      expect(body).toContain('<a href="https://github.com/source/project/commit/1234567890abcdef">12345678</a>');
      expect(body).toContain('<a href="https://github.com/source/project/actions/runs/1">Generate report</a>');
      expect(body).not.toContain("abc123");
      if (differentRuns) {
        expect(body).toContain('<a href="https://github.com/source/project/actions/runs/2">Generate report</a>');
        expect(body).not.toContain("**Context:**");
      } else {
        expect(body).toContain("**Context:**");
        expect(body.match(/>12345678<\/a>/g)).toHaveLength(1);
      }
    },
  );

  test.each([false, true, undefined])(
    "published flag (%s) reflected as publication warning",
    async (published) => {
      (ghInput as unknown as Mock).mockImplementation(
        (input: string) =>
          ({
            "report-directory": "test/fixtures/action",
            "github-token": "token",
            "remote-href": "https://reports.example.com",
          })[input] ?? "",
      );
      (fg as unknown as Mock).mockResolvedValue(["awesome/summary.json"]);
      (fs.readFile as unknown as Mock).mockResolvedValueOnce(
        JSON.stringify({ name: "Awesome", stats: { passed: 1 }, published }),
      );
      (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({
        data: [{ id: 42, body: "<!-- allure-report-summary -->\nOld publication warning" }],
      });

      await run();

      expect(testUtils.gh.rest.issues.createComment).not.toHaveBeenCalled();
      const { body, comment_id } = testUtils.gh.rest.issues.updateComment.mock.calls[0][0];
      expect(comment_id).toBe(42);
      expect(body).toContain("<!-- allure-report-summary -->");
      expect(body).toContain("| All tests |");
      expect(body).toContain('<a href="https://reports.example.com">Awesome</a>');
      expect(body.includes("Expected reports were not published")).toBe(published === false);
      if (published === false) {
        expect(body).toContain("- <code>Awesome</code>");
      }
      expect(testUtils.gh.rest.checks.create).not.toHaveBeenCalled();
    },
  );

  test("aggregates mixed legacy and ID-based test flags across reports by test ID", async () => {
    const sharedTest = { id: "test-1", name: "Shared test", status: "passed", duration: 100, environment: "chrome" };
    const registryPath = "test/fixtures/action/test-results.json";
    const summaries = [sharedTest, sharedTest.id].map((ref, idx) => ({
      name: `Report ${idx}`,
      stats: { passed: 1 },
      newTests: [ref],
      flakyTests: [ref],
      retryTests: [ref],
    }));

    (fg as unknown as Mock).mockResolvedValue(["report1/summary.json", "report2/summary.json"]);
    (existsSync as unknown as Mock).mockImplementation((f: string) => f === registryPath);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify(summaries[0]))
      .mockResolvedValueOnce(JSON.stringify(summaries[1]))
      .mockResolvedValueOnce(JSON.stringify({ byId: { [sharedTest.id]: sharedTest } }));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    const { body } = testUtils.gh.rest.issues.createComment.mock.calls[0][0];
    const rows = body.split("\n");
    expect(rows.find((r: string) => r.includes("| All tests |"))).toMatch(/\| 1 \| 1 \| 1 \|$/);
    expect(rows.find((r: string) => r.includes("| chrome |"))).toMatch(/\| 1 \| 1 \| 1 \|$/);
  });

  test("placeholder report name used when summary file omits the name field", async () => {
    (fg as unknown as Mock).mockResolvedValue(["report1/summary.json"]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(
      JSON.stringify({
        stats: { passed: 10, failed: 2, broken: 1, skipped: 0, unknown: 0 },
        duration: 5000,
        remoteHref: "https://example.com/report/",
        newTests: [],
        flakyTests: [],
        retryTests: [],
      }),
    );
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
    const { body } = testUtils.gh.rest.issues.createComment.mock.calls[0][0];
    expect(body).toContain("All tests");
    expect(body).toContain('<a href="https://example.com/report/">Allure Report</a>');
  });

  test("report row rendered even when summary file has no stats block", async () => {
    (fg as unknown as Mock).mockResolvedValue(["report1/summary.json"]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(
      JSON.stringify({
        name: "Nameless stats report",
        duration: 5000,
        remoteHref: "https://example.com/report/",
        newTests: [],
        flakyTests: [],
        retryTests: [],
      }),
    );
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
    const { body } = testUtils.gh.rest.issues.createComment.mock.calls[0][0];
    expect(body).toContain("All tests");
    expect(body).toContain('<a href="https://example.com/report/">Nameless stats report</a>');
  });

  test("comment enriched with environments, resolutions, and artifact details from sidecar files", async () => {
    const summaryPath = "test/fixtures/action/report1/summary.json";
    const registryPath = "test/fixtures/action/test-results.json";
    const artifactsPath = "test/fixtures/action/artifacts.json";

    const contents: Record<string, string> = {
      [summaryPath]: JSON.stringify({ name: "Test Suite 1", stats: { passed: 10, failed: 2, broken: 1, skipped: 0, unknown: 0, resolutions: { issues: 2, muted: 1, accepted: 0 } }, duration: 5000, newTests: [], flakyTests: [], retryTests: [] }),
      [registryPath]: JSON.stringify({ byId: { "test-1": { id: "test-1", name: "Chrome test", status: "passed", duration: 100, environment: "chrome" }, "test-2": { id: "test-2", name: "Firefox test", status: "failed", duration: 200, environment: "firefox" } } }),
      [artifactsPath]: JSON.stringify([{ name: "dump.zip", path: "../dump.zip" }, { name: "stage.log", path: "artifacts/stage.log" }]),
    };

    (fg as unknown as Mock).mockResolvedValue([summaryPath]);
    (existsSync as unknown as Mock).mockImplementation((p: string) => p === registryPath || p === artifactsPath);
    (fs.readFile as unknown as Mock).mockImplementation(async (p: string) => contents[p]);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(fs.readFile).toHaveBeenCalledWith(summaryPath, "utf-8");
    expect(fs.readFile).toHaveBeenCalledWith(registryPath, "utf-8");
    expect(fs.readFile).toHaveBeenCalledWith(artifactsPath, "utf-8");

    const { body } = testUtils.gh.rest.issues.createComment.mock.calls[0][0];
    expect(body).toContain(
      "| &nbsp;&nbsp;&nbsp;&nbsp; | Environment | Duration | Stats | Resolutions | New | Flaky | Retry |",
    );
    expect(body).toContain("| All tests |");
    expect(body).toContain("| chrome |");
    expect(body).toContain("| firefox |");
    expect(body).toContain("Issues: 2<br>Muted: 1");
    expect(body).toContain("<summary>Artifacts used (2)</summary>");
    expect(body).toContain("- <code>../dump.zip</code>");
    expect(body).toContain("- <code>artifacts/stage.log</code>");
  });

  test("malformed optional sidecar files logged in debug mode; processing continues", async () => {
    const summaryPath = "test/fixtures/action/report1/summary.json";
    const registryPath = "test/fixtures/action/test-results.json";
    const artifactsPath = "test/fixtures/action/artifacts.json";

    (ghInput as unknown as Mock).mockImplementation((input: string) => ({ debug: "true", "report-directory": "test/fixtures/action", "github-token": "token" })[input] ?? "");
    (fg as unknown as Mock).mockResolvedValue([summaryPath]);
    (existsSync as unknown as Mock).mockImplementation((p: string) => p === registryPath || p === artifactsPath);
    (fs.readFile as unknown as Mock).mockImplementation(async (p: string) => {
      if (p === registryPath) return JSON.stringify({ byId: [] });
      if (p === artifactsPath) return "{";
      return JSON.stringify(mkSuitePayload({ name: "Test Suite 1" }));
    });
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    const { body } = testUtils.gh.rest.issues.createComment.mock.calls[0][0];
    expect(body).not.toContain("Environments");
    expect(body).not.toContain("Artifacts used");
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining("[debug] Allure registry JSON has an unexpected shape"));
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining("[debug] Could not parse Allure artifact manifest"));
  });

  test("debug mode prints structured diagnostics", async () => {
    const path = "report1/summary.json";
    const suite = mkSuitePayload({
      name: "Test Suite 1",
      stats: { passed: 10, failed: 0, broken: 0 },
      remoteHref: "https://example.com/report/",
      checks: [
        { id: "lint", name: "Lint", status: "passed" },
        { id: "security", name: "Security", status: "failed" },
      ],
    });

    (ghInput as unknown as Mock).mockImplementation((input: string) => ({ debug: "true", "report-directory": "test/fixtures/action", "github-token": "token" })[input] ?? "");
    (fg as unknown as Mock).mockResolvedValue([path]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (existsSync as unknown as Mock).mockReturnValue(false);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(core.info).toHaveBeenCalledWith("[debug] --- action runtime diagnostics ---");
    expect(core.info).toHaveBeenCalledWith("[debug] summary files discovered: 1");
    expect(core.info).toHaveBeenCalledWith("[debug] parsed summary entries: 1");
    expect(core.info).toHaveBeenCalledWith("[debug] summaries carrying checks: 1");
    expect(core.info).toHaveBeenCalledWith("[debug] total checks across summaries: 2");
    expect(core.info).toHaveBeenCalledWith("[debug] deduped check items: 2");
    expect(core.info).toHaveBeenCalledWith("[debug] deduped check names: Lint, Security");
    expect(core.info).toHaveBeenCalledWith("[debug] quality-gate file present: false");
    expect(core.info).toHaveBeenCalledWith(
      '[debug] Summary "report1/summary.json": name="Test Suite 1", checks=2, checkNames=Lint, Security, remoteHref=https://example.com/report/',
    );
    expect(core.info).toHaveBeenCalledWith('[debug] queueing check for: "Lint" with conclusion "success" from 1 source(s)');
    expect(core.info).toHaveBeenCalledWith('[debug] queueing check for: "Security" with conclusion "failure" from 1 source(s)');
  });

  test("posts a section comment listing new tests when present", async () => {
    const path = "report1/summary.json";
    const suite = mkSuitePayload({
      name: "Test Suite 1",
      stats: { passed: 10, failed: 1, broken: 0, skipped: 0, unknown: 0 },
      remoteHref: "https://example.com/report/",
      meta: { withTestResultsLinks: true },
      newTests: [{ id: "test-1", name: "should be a new test", status: "passed", duration: 100 }],
    });

    (fg as unknown as Mock).mockResolvedValue([path]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).toContain("<!-- allure-report-summary -->");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).toMatchSnapshot();
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).not.toContain("## New Tests");
  });

  test("posts a section comment listing flaky tests when present", async () => {
    const path = "report1/summary.json";
    const suite = mkSuitePayload({
      name: "Test Suite 2",
      stats: { passed: 10, failed: 1, broken: 0, skipped: 0, unknown: 0 },
      remoteHref: "https://example.com/report/",
      meta: { withTestResultsLinks: true },
      flakyTests: [{ id: "test-2", name: "should be a flaky test", status: "passed", duration: 100 }],
    });

    (fg as unknown as Mock).mockResolvedValue([path]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).toContain("<!-- allure-report-summary -->");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).toMatchSnapshot();
  });

  test("posts a section comment listing retry tests when present", async () => {
    const path = "report1/summary.json";
    const suite = mkSuitePayload({
      name: "Test Suite 1",
      stats: { passed: 10, failed: 1, broken: 0, skipped: 0, unknown: 0 },
      remoteHref: "https://example.com/report/",
      meta: { withTestResultsLinks: true },
      retryTests: [{ id: "test-1", name: "should be a retry test", status: "passed", duration: 100 }],
    });

    (fg as unknown as Mock).mockResolvedValue([path]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).toContain("<!-- allure-report-summary -->");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).toMatchSnapshot();
  });

  test("snapshot when new, flaky, and retry tests are all present", async () => {
    const path = "report1/summary.json";
    const suite = mkSuitePayload({
      name: "Test Suite 1",
      stats: { passed: 10, failed: 1, broken: 0, skipped: 0, unknown: 0 },
      remoteHref: "https://example.com/report/",
      meta: { withTestResultsLinks: true },
      newTests: [{ id: "test-1", name: "should be a new test", status: "passed", duration: 100 }],
      flakyTests: [{ id: "test-2", name: "should be a flaky test", status: "passed", duration: 100 }],
      retryTests: [{ id: "test-3", name: "should be a retry test", status: "passed", duration: 100 }],
    });

    (fg as unknown as Mock).mockResolvedValue([path]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).toMatchSnapshot();
  });

  test("enabled sections posted as separate collapsible PR comments", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token", sections: "new,retry" })[input] ?? "",
    );
    const path = "report1/summary.json";
    const suite = mkSuitePayload({
      name: "Test Suite 1",
      stats: { passed: 10, failed: 1, broken: 0, skipped: 0, unknown: 0 },
      remoteHref: "https://example.com/report/",
      meta: { withTestResultsLinks: true },
      newTests: [{ id: "test-1", name: "should be a new test", status: "passed", duration: 100 }],
      flakyTests: [{ id: "test-2", name: "should be a flaky test", status: "passed", duration: 100 }],
      retryTests: [{ id: "test-3", name: "should be a retry test", status: "passed", duration: 100 }],
    });

    (fg as unknown as Mock).mockResolvedValue([path]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(3);
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).toContain("<!-- allure-report-summary -->");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).not.toContain("<details>");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[1][0].body).toContain(sectionMarker(path, "new"));
    expect(testUtils.gh.rest.issues.createComment.mock.calls[1][0].body).toContain("### New Tests in Test Suite 1");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[1][0].body).toContain("<details>");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[1][0].body).toContain("<summary>Show 1 new test</summary>");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[1][0].body).toContain(
      '<a href="https://example.com/report/#test-1" target="_blank" rel="noopener noreferrer">should be a new test</a>',
    );
    expect(testUtils.gh.rest.issues.createComment.mock.calls[2][0].body).toContain(sectionMarker(path, "retry"));
    expect(testUtils.gh.rest.issues.createComment.mock.calls[2][0].body).toContain("### Retry Tests in Test Suite 1");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[2][0].body).toContain("<summary>Show 1 retry test</summary>");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[2][0].body).toContain(
      '<a href="https://example.com/report/#test-3" target="_blank" rel="noopener noreferrer">should be a retry test</a>',
    );
  });

  test("ID-based section tests resolved from one shared root registry across plugins", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token", sections: "new" })[input] ?? "",
    );
    const registryPath = "test/fixtures/action/test-results.json";
    const summaryPaths = [
      "test/fixtures/action/awesome/summary.json",
      "test/fixtures/action/classic/summary.json",
    ];
    const summaryByPath: Record<string, string> = {
      [summaryPaths[0]]: JSON.stringify({ name: "Awesome", stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 }, duration: 100, newTests: ["awesome-test"], flakyTests: [], retryTests: [] }),
      [summaryPaths[1]]: JSON.stringify({ name: "Classic", stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 }, duration: 200, newTests: ["classic-test"], flakyTests: [], retryTests: [] }),
    };
    const registryContent = JSON.stringify({ byId: { "awesome-test": { id: "awesome-test", name: "Awesome registry test", status: "passed", duration: 100 }, "classic-test": { id: "classic-test", name: "Classic registry test", status: "passed", duration: 200 } } });

    (fg as unknown as Mock).mockResolvedValue(summaryPaths);
    (existsSync as unknown as Mock).mockImplementation((p: string) => p === registryPath);
    (fs.readFile as unknown as Mock).mockImplementation(async (p: string) => {
      if (p === registryPath) return registryContent;
      return summaryByPath[p];
    });
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(fs.readFile).toHaveBeenCalledWith(registryPath, "utf-8");
    expect(fs.readFile).toHaveBeenCalledTimes(3);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(3);
    expect(testUtils.gh.rest.issues.createComment.mock.calls[1][0].body).toContain("Awesome registry test");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[2][0].body).toContain("Classic registry test");
  });

  test("generates a single summary comment from multiple summary files", async () => {
    const paths = ["report1/summary.json", "report2/summary.json"];

    (fg as unknown as Mock).mockResolvedValue(paths);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify(mkSuitePayload({ name: "Test Suite 1", stats: { passed: 10, failed: 2, broken: 1, skipped: 0, unknown: 0 } })))
      .mockResolvedValueOnce(JSON.stringify(mkSuitePayload({ name: "Test Suite 2", stats: { passed: 5, failed: 0, broken: 0, skipped: 1, unknown: 0 }, remoteHref: "https://example.com/report/" })));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(fs.readFile).toHaveBeenCalledTimes(paths.length);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).toMatchSnapshot();
  });

  test("only the main summary comment is posted when no test-category lists are populated", async () => {
    (fg as unknown as Mock).mockResolvedValue(["report1/summary.json"]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(mkSuitePayload({ name: "Test Suite 1" })));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
  });

  test("section comment skips hyperlinks when withTestResultsLinks is not set", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token", sections: "new" })[input] ?? "",
    );
    const path = "report1/summary.json";
    const suite = mkSuitePayload({
      name: "Test Suite 1",
      stats: { passed: 10, failed: 1, broken: 0, skipped: 0, unknown: 0 },
      remoteHref: "https://example.com/report/",
      newTests: [{ id: "test-1", name: "should be a new test", status: "passed", duration: 100 }],
    });

    (fg as unknown as Mock).mockResolvedValue([path]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(2);
    expect(testUtils.gh.rest.issues.createComment.mock.calls[1][0].body).toContain(sectionMarker(path, "new"));
    expect(testUtils.gh.rest.issues.createComment.mock.calls[1][0].body).toContain("should be a new test");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[1][0].body).not.toContain(
      '<a href="https://example.com/report/#test-1" target="_blank" rel="noopener noreferrer">should be a new test</a>',
    );
  });

  test("one section comment posted per suite when withTestResultsLinks is enabled", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token", sections: "new" })[input] ?? "",
    );
    const paths = ["report1/summary.json", "report2/summary.json"];

    (fg as unknown as Mock).mockResolvedValue(paths);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify(mkSuitePayload({ name: "Suite A", stats: { passed: 10, failed: 1, broken: 0, skipped: 0, unknown: 0 }, remoteHref: "https://example.com/suite-a/", meta: { withTestResultsLinks: true }, newTests: [{ id: "suite-a-test-1", name: "Suite A new test", status: "passed", duration: 100 }] })))
      .mockResolvedValueOnce(JSON.stringify(mkSuitePayload({ name: "Suite B", stats: { passed: 5, failed: 0, broken: 0, skipped: 1, unknown: 0 }, duration: 3000, remoteHref: "https://example.com/suite-b/", meta: { withTestResultsLinks: true }, newTests: [{ id: "suite-b-test-1", name: "Suite B new test", status: "passed", duration: 150 }] })));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(3);
    expect(testUtils.gh.rest.issues.createComment.mock.calls[1][0].body).toContain(sectionMarker(paths[0], "new"));
    expect(testUtils.gh.rest.issues.createComment.mock.calls[1][0].body).toContain(
      '<a href="https://example.com/suite-a/#suite-a-test-1" target="_blank" rel="noopener noreferrer">Suite A new test</a>',
    );
    expect(testUtils.gh.rest.issues.createComment.mock.calls[2][0].body).toContain(sectionMarker(paths[1], "new"));
    expect(testUtils.gh.rest.issues.createComment.mock.calls[2][0].body).toContain(
      '<a href="https://example.com/suite-b/#suite-b-test-1" target="_blank" rel="noopener noreferrer">Suite B new test</a>',
    );
  });

  test("linked sections for suites with withTestResultsLinks, plain for suites without", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token", sections: "new" })[input] ?? "",
    );
    const paths = ["report1/summary.json", "report2/summary.json"];

    (fg as unknown as Mock).mockResolvedValue(paths);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify(mkSuitePayload({ name: "Suite With Links", stats: { passed: 10, failed: 1, broken: 0, skipped: 0, unknown: 0 }, remoteHref: "https://example.com/mixed-a/", meta: { withTestResultsLinks: true }, newTests: [{ id: "test-1", name: "should post comment", status: "passed", duration: 100 }] })))
      .mockResolvedValueOnce(JSON.stringify(mkSuitePayload({ name: "Suite Without Links", stats: { passed: 5, failed: 0, broken: 0, skipped: 1, unknown: 0 }, duration: 3000, remoteHref: "https://example.com/without-links/", newTests: [{ id: "test-2", name: "should NOT post comment", status: "passed", duration: 150 }] })));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(3);
    expect(testUtils.gh.rest.issues.createComment.mock.calls[1][0].body).toContain(
      '<a href="https://example.com/mixed-a/#test-1" target="_blank" rel="noopener noreferrer">should post comment</a>',
    );
    expect(testUtils.gh.rest.issues.createComment.mock.calls[2][0].body).toContain("should NOT post comment");
    expect(testUtils.gh.rest.issues.createComment.mock.calls[2][0].body).not.toContain(
      '<a href="https://example.com/without-links/#test-2" target="_blank" rel="noopener noreferrer">should NOT post comment</a>',
    );
  });

  test("stale section comment is deleted when no matching sections should be posted", async () => {
    const staleId = 333;

    (fg as unknown as Mock).mockResolvedValue(["report1/summary.json"]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(
      JSON.stringify(mkSuitePayload({ name: "Test Suite 1", stats: { passed: 10, failed: 0, broken: 0, skipped: 0, unknown: 0 } })),
    );
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({
      data: [{ id: staleId, body: `${sectionMarker("report1/summary.json", "new")}\n<details>\n<summary>Old</summary>\n</details>` }],
    });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.deleteComment).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.deleteComment).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      comment_id: staleId,
    });
  });

  test("existing summary comment is updated in-place when marker already exists", async () => {
    const priorId = 123456;

    (fg as unknown as Mock).mockResolvedValue(["report1/summary.json"]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(
      JSON.stringify(mkSuitePayload({ name: "Test Suite 1", stats: { passed: 10, failed: 2, broken: 1, skipped: 0, unknown: 0 } })),
    );
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({
      data: [{ id: priorId, body: "<!-- allure-report-summary -->\n# Old Allure Report Summary" }],
    });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).not.toHaveBeenCalled();
    expect(testUtils.gh.rest.issues.updateComment).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.updateComment).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      comment_id: priorId,
      body: expect.stringContaining("<!-- allure-report-summary -->"),
    });
    expect(testUtils.gh.rest.issues.updateComment.mock.calls[0][0].body).toContain("All tests");
  });

  test("both summary and section comments updated when both markers are present", async () => {
    const priorSectionId = 222;
    const priorSummaryId = 111;

    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token", sections: "new" })[input] ?? "",
    );
    const path = "report1/summary.json";
    const suite = mkSuitePayload({
      name: "Test Suite 1",
      stats: { passed: 10, failed: 0, broken: 0, skipped: 0, unknown: 0 },
      remoteHref: "https://example.com/report/",
      meta: { withTestResultsLinks: true },
      newTests: [{ id: "test-1", name: "should be a new test", status: "passed", duration: 100 }],
    });

    (fg as unknown as Mock).mockResolvedValue([path]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({
      data: [
        { id: priorSummaryId, body: "<!-- allure-report-summary -->\n# Old Summary" },
        { id: priorSectionId, body: `${sectionMarker(path, "new")}\n<details>\n<summary>Old</summary>\n</details>` },
      ],
    });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).not.toHaveBeenCalled();
    expect(testUtils.gh.rest.issues.updateComment).toHaveBeenCalledTimes(2);
    expect(testUtils.gh.rest.issues.updateComment).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      comment_id: priorSummaryId,
      body: expect.stringContaining("<!-- allure-report-summary -->"),
    });
    expect(testUtils.gh.rest.issues.updateComment).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      comment_id: priorSectionId,
      body: expect.stringContaining(sectionMarker(path, "new")),
    });
  });

  test("snapshot for a report without a remote link", async () => {
    const path = "report1/summary.json";
    const suite = mkSuitePayload({
      name: "Test Suite 1",
      stats: { passed: 10, failed: 1, broken: 0, skipped: 0, unknown: 0 },
      meta: { withTestResultsLinks: true },
      newTests: [{ id: "test-1", name: "should be a new test", status: "passed", duration: 100 }],
    });

    (fg as unknown as Mock).mockResolvedValue([path]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment.mock.calls[0][0].body).toMatchSnapshot();
  });

  test.each([undefined, "", "https://reports.example.com/published/"])(
    "uses only the published remoteHref (%s) for all report links",
    async (remoteHref) => {
      (fg as unknown as Mock).mockResolvedValue(["test/fixtures/action/awesome/summary.json"]);
      (fs.readFile as unknown as Mock).mockResolvedValueOnce(
        JSON.stringify({
          name: "Awesome",
          pluginId: "awesome",
          href: "awesome/",
          remoteHref,
          stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 },
          duration: 100,
          meta: { withTestResultsLinks: true },
          newTests: [{ id: "test-1", name: "New test", status: "passed", duration: 100 }],
          flakyTests: [{ id: "test-1", name: "New test", status: "passed", duration: 100 }],
          retryTests: [{ id: "test-1", name: "New test", status: "passed", duration: 100 }],
        }),
      );
      (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

      await run();

      const { body } = testUtils.gh.rest.issues.createComment.mock.calls[0][0];
      expect(body).toContain("All tests");
      expect(body).not.toContain('href="awesome/');
      if (remoteHref) {
        expect(body).toContain(`<a href="${remoteHref}">Awesome</a>`);
      } else {
        expect(body).not.toContain("<a ");
      }
    },
  );

  test("single summary comment even when the new-tests list is very large", async () => {
    const bulkTests = Array.from({ length: 250 }, (_, i) => ({ id: `test-${i}`, name: `test ${i}`, status: "passed" as const, duration: 100 }));
    const path = "report1/summary.json";
    const suite = mkSuitePayload({ name: "Test Suite 1", stats: { passed: 10, failed: 1, broken: 0, skipped: 0, unknown: 0 }, remoteHref: "https://example.com/report/", meta: { withTestResultsLinks: true }, newTests: bulkTests });

    (fg as unknown as Mock).mockResolvedValue([path]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
  });

  test("custom report directory is passed through to the glob search", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "custom/report/path", "github-token": "token" })[input] ?? "",
    );
    (fg as unknown as Mock).mockResolvedValue([]);

    await run();

    expect(fg).toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining("custom/report/path")]),
      expect.any(Object),
    );
  });

  test("summary subdirectory appended to remote-href when index.html exists there", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token", "remote-href": "https://pages.example.com/report" })[input] ?? "",
    );
    const paths = [
      "test/fixtures/action/smoke/summary.json",
      "test/fixtures/action/e2e/chrome/summary.json",
    ];

    (fg as unknown as Mock).mockResolvedValue(paths);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify({ name: "Smoke", href: "smoke/", remoteHref: "https://service.example.com/old-smoke/", stats: { passed: 4, failed: 0, broken: 0, skipped: 0, unknown: 0 }, duration: 1000, newTests: [], flakyTests: [], retryTests: [] }))
      .mockResolvedValueOnce(JSON.stringify({ name: "E2E Chrome", href: "e2e/chrome/", stats: { passed: 3, failed: 1, broken: 0, skipped: 0, unknown: 0 }, duration: 2000, newTests: [], flakyTests: [], retryTests: [] }));
    (existsSync as unknown as Mock).mockImplementation((p: string) =>
      p === "test/fixtures/action/smoke/index.html" || p === "test/fixtures/action/e2e/chrome/index.html",
    );
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    const { body } = testUtils.gh.rest.issues.createComment.mock.calls[0][0];
    expect(body).toContain('href="https://pages.example.com/report/smoke"');
    expect(body).toContain('href="https://pages.example.com/report/e2e/chrome"');
  });

  test("base remote-href used without subdirectory suffix when no index.html exists", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token", "remote-href": "https://pages.example.com/report" })[input] ?? "",
    );

    (fg as unknown as Mock).mockResolvedValue(["test/fixtures/action/report1/summary.json"]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(
      JSON.stringify({ name: "Test Suite 1", stats: { passed: 4, failed: 0, broken: 0, skipped: 0, unknown: 0 }, duration: 1000, newTests: [], flakyTests: [], retryTests: [] }),
    );
    (existsSync as unknown as Mock).mockReturnValue(false);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    const { body } = testUtils.gh.rest.issues.createComment.mock.calls[0][0];
    expect(body).toContain('href="https://pages.example.com/report"');
    expect(body).not.toContain('href="https://pages.example.com/report/report1"');
  });

  test("single summary comment from two suites with mixed test types", async () => {
    const paths = ["report1/summary.json", "report2/summary.json"];

    (fg as unknown as Mock).mockResolvedValue(paths);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify(mkSuitePayload({ name: "Unit Tests", stats: { passed: 10, failed: 1, broken: 0, skipped: 0, unknown: 0 }, remoteHref: "https://example.com/unit/", meta: { withTestResultsLinks: true }, newTests: [{ id: "unit-new-1", name: "new unit test", status: "passed", duration: 100 }] })))
      .mockResolvedValueOnce(JSON.stringify(mkSuitePayload({ name: "Integration Tests", stats: { passed: 5, failed: 0, broken: 0, skipped: 1, unknown: 0 }, duration: 3000, remoteHref: "https://example.com/integration/", meta: { withTestResultsLinks: true }, flakyTests: [{ id: "int-flaky-1", name: "flaky integration test", status: "failed", duration: 200 }] })));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(1);
  });

  test("checks created on push events without attempting any PR comment interactions", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token" })[input] ?? "",
    );
    (ghContext as unknown as Mock).mockReturnValue({
      eventName: "push",
      sha: "abc123",
      repo: { owner: "owner", repo: "repo" },
    });
    const suite = mkSuitePayload({ name: "Test Suite 1", stats: { passed: 10, failed: 0, broken: 0 }, checks: [{ id: "lint", name: "Lint", status: "passed" }] });

    (fg as unknown as Mock).mockResolvedValue(["report1/summary.json"]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure external check: Lint",
      head_sha: "abc123",
      status: "completed",
      conclusion: "success",
    });
    expect(testUtils.gh.rest.issues.listComments).not.toHaveBeenCalled();
    expect(testUtils.gh.rest.issues.createComment).not.toHaveBeenCalled();
    expect(fs.readFile).not.toHaveBeenCalledWith("test/fixtures/action/test-results.json", "utf-8");
    expect(fs.readFile).not.toHaveBeenCalledWith("test/fixtures/action/artifacts.json", "utf-8");
  });

  test("PR comments posted on issue_comment events when valid pr-number is provided", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token", "pr-number": "42", "head-sha": "pr-head-sha" })[input] ?? "",
    );
    (ghContext as unknown as Mock).mockReturnValue({
      eventName: "issue_comment",
      sha: "comment-event-sha",
      repo: { owner: "owner", repo: "repo" },
      payload: { issue: { number: 42, pull_request: {} } },
    });
    const suite = mkSuitePayload({ name: "Test Suite 1", stats: { passed: 10, failed: 0, broken: 0 }, checks: [{ id: "lint", name: "Lint", status: "passed" }] });

    (fg as unknown as Mock).mockResolvedValue(["report1/summary.json"]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (existsSync as unknown as Mock).mockReturnValue(false);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure external check: Lint",
      head_sha: "pr-head-sha",
      status: "completed",
      conclusion: "success",
    });
    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledWith({ owner: "owner", repo: "repo", issue_number: 42 });
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "owner", repo: "repo", issue_number: 42, body: expect.stringContaining("<!-- allure-report-summary -->") }),
    );
  });

  test("falls back to event sha when head-sha input absent for non-PR checks", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token", "pr-number": "42" })[input] ?? "",
    );
    (ghContext as unknown as Mock).mockReturnValue({
      eventName: "issue_comment",
      sha: "comment-event-sha",
      repo: { owner: "owner", repo: "repo" },
    });
    const suite = mkSuitePayload({ name: "Test Suite 1", stats: { passed: 10, failed: 0, broken: 0 }, checks: [{ id: "lint", name: "Lint", status: "passed" }] });

    (fg as unknown as Mock).mockResolvedValue(["report1/summary.json"]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (existsSync as unknown as Mock).mockReturnValue(false);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure external check: Lint",
      head_sha: "comment-event-sha",
      status: "completed",
      conclusion: "success",
    });
    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledWith({ owner: "owner", repo: "repo", issue_number: 42 });
  });

  test("non-numeric pr-number on non-PR events is silently ignored", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token", "pr-number": "not-a-number", "head-sha": "pr-head-sha" })[input] ?? "",
    );
    (ghContext as unknown as Mock).mockReturnValue({
      eventName: "issue_comment",
      sha: "comment-event-sha",
      repo: { owner: "owner", repo: "repo" },
    });
    const suite = mkSuitePayload({ name: "Test Suite 1", stats: { passed: 10, failed: 0, broken: 0 }, checks: [{ id: "lint", name: "Lint", status: "passed" }] });

    (fg as unknown as Mock).mockResolvedValue(["report1/summary.json"]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (existsSync as unknown as Mock).mockReturnValue(false);

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure external check: Lint",
      head_sha: "pr-head-sha",
      status: "completed",
      conclusion: "success",
    });
    expect(testUtils.gh.rest.issues.listComments).not.toHaveBeenCalled();
    expect(testUtils.gh.rest.issues.createComment).not.toHaveBeenCalled();
    expect(fs.readFile).not.toHaveBeenCalledWith("test/fixtures/action/test-results.json", "utf-8");
    expect(fs.readFile).not.toHaveBeenCalledWith("test/fixtures/action/artifacts.json", "utf-8");
  });

  test("pull_request_target event without pr-number does not use payload PR context", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token" })[input] ?? "",
    );
    (ghContext as unknown as Mock).mockReturnValue({
      eventName: "pull_request_target",
      sha: "target-event-sha",
      repo: { owner: "owner", repo: "repo" },
      payload: { pull_request: { number: 42, head: { sha: "payload-head-sha" } } },
    });
    const suite = mkSuitePayload({ name: "Test Suite 1", stats: { passed: 10, failed: 0, broken: 0 }, checks: [{ id: "lint", name: "Lint", status: "passed" }] });

    (fg as unknown as Mock).mockResolvedValue(["report1/summary.json"]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (existsSync as unknown as Mock).mockReturnValue(false);

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure external check: Lint",
      head_sha: "target-event-sha",
      status: "completed",
      conclusion: "success",
    });
    expect(testUtils.gh.rest.issues.listComments).not.toHaveBeenCalled();
    expect(testUtils.gh.rest.issues.createComment).not.toHaveBeenCalled();
  });

  test("pull_request payload context takes precedence over explicit pr-number and head-sha inputs", async () => {
    (ghInput as unknown as Mock).mockImplementation((input: string) =>
      ({ "report-directory": "test/fixtures/action", "github-token": "token", "pr-number": "42", "head-sha": "input-head-sha" })[input] ?? "",
    );
    (ghContext as unknown as Mock).mockReturnValue({
      eventName: "pull_request",
      sha: "event-sha",
      repo: { owner: "owner", repo: "repo" },
      payload: { pull_request: { number: 1, head: { sha: "payload-head-sha" } } },
    });
    const suite = mkSuitePayload({ name: "Test Suite 1", stats: { passed: 10, failed: 0, broken: 0 }, checks: [{ id: "lint", name: "Lint", status: "passed" }] });

    (fg as unknown as Mock).mockResolvedValue(["report1/summary.json"]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify(suite));
    (existsSync as unknown as Mock).mockReturnValue(false);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure external check: Lint",
      head_sha: "payload-head-sha",
      status: "completed",
      conclusion: "success",
    });
    expect(testUtils.gh.rest.issues.listComments).toHaveBeenCalledWith({ owner: "owner", repo: "repo", issue_number: 1 });
  });
});
