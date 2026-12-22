import type { QualityGateValidationResult } from "@allurereport/plugin-api";
import fg from "fast-glob";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { type Mock, beforeEach, describe, expect, test, vi } from "vitest";
import type { CompatiblePluginSummary, GateResults } from "../../src/types.js";
import {
  buildGateComment,
  gateResultsList,
  gateResultsText,
  isGateFailed,
} from "../../src/utils.js";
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

const mkViolation = (rule: string, message: string): QualityGateValidationResult =>
  ({ rule, message }) as QualityGateValidationResult;

const mkPassedViolation = (rule: string): QualityGateValidationResult =>
  ({ success: true, rule, message: "Passed" }) as QualityGateValidationResult;

const mkGateContext = () => ({
  eventName: "pull_request",
  repo: { owner: "owner", repo: "repo" },
  payload: { pull_request: { number: 1, head: { sha: "abc123" } } },
});

/* ========================================
   isGateFailed — unit
   ======================================== */

describe("gate failure detection", () => {
  test("undefined input is treated as passing", () => {
    expect(isGateFailed(undefined)).toBe(false);
  });

  test("empty array is treated as passing", () => {
    expect(isGateFailed([])).toBe(false);
  });

  test("empty object is treated as passing", () => {
    expect(isGateFailed({})).toBe(false);
  });

  test("record with all-empty env arrays is treated as passing", () => {
    const env: GateResults = { chrome: [], firefox: [] };
    expect(isGateFailed(env)).toBe(false);
  });

  test("array of fully successful results is treated as passing", () => {
    expect(isGateFailed([mkPassedViolation("Failed tests threshold")])).toBe(false);
  });

  test("non-empty array is treated as failed", () => {
    expect(isGateFailed([mkViolation("Failed tests threshold", "Failed tests: 2 exceeds threshold of 0")])).toBe(true);
  });

  test("record where one env has violations is treated as failed", () => {
    const mixed: GateResults = {
      chrome: [mkViolation("Failed tests threshold", "Failed tests: 2 exceeds threshold of 0")],
      firefox: [],
    };
    expect(isGateFailed(mixed)).toBe(true);
  });

  test("record where every env has violations is treated as failed", () => {
    const all: GateResults = {
      chrome: [mkViolation("Failed tests threshold", "Failed")],
      firefox: [mkViolation("Broken tests threshold", "Broken")],
    };
    expect(isGateFailed(all)).toBe(true);
  });
});

/* ========================================
   gateResultsList — unit
   ======================================== */

describe("gate violation list formatting", () => {
  test("produces empty string for empty input", () => {
    expect(gateResultsList([])).toBe("");
  });

  test("single violation renders as one markdown list item", () => {
    const out = gateResultsList([mkViolation("Failed tests threshold", "Failed tests: 2 exceeds threshold of 0")]);
    expect(out).toBe("- **Failed tests threshold**: Failed tests: 2 exceeds threshold of 0 (no related tests)");
  });

  test("multiple violations render as separate list items", () => {
    const out = gateResultsList([
      mkViolation("Failed tests threshold", "Failed tests: 2 exceeds threshold of 0"),
      mkViolation("Broken tests threshold", "Broken tests: 1 exceeds threshold of 0"),
    ]);
    expect(out).toBe(
      [
        "- **Failed tests threshold**: Failed tests: 2 exceeds threshold of 0 (no related tests)",
        "- **Broken tests threshold**: Broken tests: 1 exceeds threshold of 0 (no related tests)",
      ].join("\n"),
    );
  });

  test("escape codes embedded in messages are stripped", () => {
    const ESC = "\x1b";
    const out = gateResultsList([mkViolation("Failed tests threshold", `${ESC}[31mFailed tests: 2 exceeds threshold of 0${ESC}[0m`)]);
    expect(out).not.toContain(`${ESC}[31m`);
    expect(out).not.toContain(`${ESC}[0m`);
    expect(out).toContain("Failed tests: 2 exceeds threshold of 0");
  });
});

/* ========================================
   gateResultsText — unit
   ======================================== */

describe("gate results text formatting", () => {
  test("legacy array format gets a rule-count header", () => {
    const violations: GateResults = [mkViolation("Failed tests threshold", "Failed tests: 2 exceeds threshold of 0")];
    const out = gateResultsText(violations);
    expect(out).toBe(
      [
        "Quality gate failed with 1 rule.",
        "",
        "- **Failed tests threshold**: Failed tests: 2 exceeds threshold of 0 (no related tests)",
      ].join("\n"),
    );
  });

  test("per-environment record with one env shows environment label", () => {
    const violations: GateResults = {
      chrome: [mkViolation("Failed tests threshold", "Failed tests: 2 exceeds threshold of 0")],
    };
    const out = gateResultsText(violations);
    expect(out).toContain("environment: chrome");
    expect(out).toContain("Failed tests threshold");
    expect(out).toContain("Quality gate failed with 1 rule.");
  });

  test("per-environment record with multiple envs labels each one separately", () => {
    const violations: GateResults = {
      chrome: [mkViolation("Failed tests threshold", "Failed tests: 2 exceeds threshold of 0")],
      firefox: [mkViolation("Broken tests threshold", "Broken tests: 1 exceeds threshold of 0")],
    };
    const out = gateResultsText(violations);
    expect(out).toContain("environment: chrome");
    expect(out).toContain("environment: firefox");
    expect(out).toBe(
      [
        "Quality gate failed with 2 rules.",
        "",
        "- **Failed tests threshold**, environment: chrome: Failed tests: 2 exceeds threshold of 0 (no related tests)",
        "- **Broken tests threshold**, environment: firefox: Broken tests: 1 exceeds threshold of 0 (no related tests)",
      ].join("\n"),
    );
  });

  test("each violation in a single env counts separately", () => {
    const violations: GateResults = {
      chrome: [
        mkViolation("Failed tests threshold", "Failed tests: 5 exceeds threshold of 0"),
        mkViolation("Broken tests threshold", "Broken tests: 2 exceeds threshold of 0"),
      ],
    };
    const out = gateResultsText(violations);
    expect(out).toContain("Failed tests threshold");
    expect(out).toContain("Broken tests threshold");
    expect(out).toBe(
      [
        "Quality gate failed with 2 rules.",
        "",
        "- **Failed tests threshold**, environment: chrome: Failed tests: 5 exceeds threshold of 0 (no related tests)",
        "- **Broken tests threshold**, environment: chrome: Broken tests: 2 exceeds threshold of 0 (no related tests)",
      ].join("\n"),
    );
  });
});

/* ========================================
   buildGateComment — unit
   ======================================== */

describe("gate comment construction", () => {
  test("resolved related tests appear as links in the gate comment body", async () => {
    const comment = await buildGateComment(
      [
        {
          success: false,
          expected: 0,
          actual: 1,
          rule: "maxFailures",
          message: "The number of failed tests 1 exceeds the allowed threshold value 0",
          environment: "Chrome",
          testResults: ["test-1"],
        } as QualityGateValidationResult,
      ],
      {
        reportDir: "test/fixtures/quality-gate",
        summaries: [
          {
            remoteHref: "https://example.com/report",
            meta: { withTestResultsLinks: true },
          } as CompatiblePluginSummary,
        ],
        testResultRegistry: {
          byId: {
            "test-1": {
              id: "test-1",
              name: "confirms a card payment",
              status: "failed",
              duration: 1790,
              environment: "Chrome",
            },
          },
        },
      },
    );

    expect(comment).toContain("# Allure Quality Gate");
    expect(comment).toContain("<summary><strong>maxFailures</strong> failed, 1 related test</summary>");
    expect(comment).toContain("**Environment**: Chrome");
    expect(comment).toContain("**Expected**: 0");
    expect(comment).toContain("**Actual**: 1");
    expect(comment).toContain(
      '<a href="https://example.com/report#test-1" target="_blank" rel="noopener noreferrer">confirms a card payment</a>',
    );
    expect(comment).toContain("environment: Chrome");
  });
});

/* ========================================
   quality gate — integration
   ======================================== */

describe("quality gate integration", () => {
  beforeEach(() => {
    (ghInput as unknown as Mock).mockImplementation((input: string) => {
      switch (input) {
        case "report-directory":
          return "test/fixtures/quality-gate";
        case "github-token":
          return "token";
        default:
          return "";
      }
    });
    (ghContext as unknown as Mock).mockReturnValue(mkGateContext());
  });

  test("passes gate: GitHub check is created with success conclusion", async () => {
    (fg as unknown as Mock).mockResolvedValue(["test/fixtures/quality-gate/summary.json"]);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify({ name: "Test Suite", stats: { passed: 10, failed: 0, broken: 0, skipped: 0, unknown: 0 }, duration: 5000, newTests: [], flakyTests: [], retryTests: [] }))
      .mockResolvedValueOnce(JSON.stringify([]));
    (existsSync as unknown as Mock).mockReturnValue(true);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure Quality Gate",
      head_sha: "abc123",
      status: "completed",
      conclusion: "success",
      output: undefined,
    });
  });

  test("failed gate: GitHub check is created with failure conclusion and rule summary", async () => {
    (fg as unknown as Mock).mockResolvedValue(["test/fixtures/quality-gate/summary.json"]);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify({ name: "Test Suite", stats: { passed: 8, failed: 2, broken: 0, skipped: 0, unknown: 0 }, duration: 5000, newTests: [], flakyTests: [], retryTests: [] }))
      .mockResolvedValueOnce(JSON.stringify([mkViolation("Failed tests threshold", "\x1b[31mFailed tests: 2 exceeds threshold of 0\x1b[0m")]));
    (existsSync as unknown as Mock).mockReturnValue(true);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure Quality Gate",
      head_sha: "abc123",
      status: "completed",
      conclusion: "failure",
      output: {
        title: "Quality Gate",
        summary: expect.stringContaining("Failed tests threshold"),
      },
    });
  });

  test("escape codes in violation messages are stripped before posting the check", async () => {
    (fg as unknown as Mock).mockResolvedValue(["test/fixtures/quality-gate/summary.json"]);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify({ name: "Test Suite", stats: { passed: 8, failed: 2, broken: 0, skipped: 0, unknown: 0 }, duration: 5000, newTests: [], flakyTests: [], retryTests: [] }))
      .mockResolvedValueOnce(JSON.stringify([mkViolation("Failed tests threshold", "\x1b[31mFailed tests: 2 exceeds threshold of 0\x1b[0m")]));
    (existsSync as unknown as Mock).mockReturnValue(true);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    const checkSummary = testUtils.gh.rest.checks.create.mock.calls[0][0].output?.summary;
    expect(checkSummary).not.toContain("\x1b[31m");
    expect(checkSummary).not.toContain("\x1b[0m");
    expect(checkSummary).toContain("Failed tests: 2 exceeds threshold of 0");
  });

  test("multiple violations in the gate file all appear in the check output", async () => {
    (fg as unknown as Mock).mockResolvedValue(["test/fixtures/quality-gate/summary.json"]);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify({ name: "Test Suite", stats: { passed: 5, failed: 5, broken: 2, skipped: 0, unknown: 0 }, duration: 5000, newTests: [], flakyTests: [], retryTests: [] }))
      .mockResolvedValueOnce(
        JSON.stringify([
          mkViolation("Failed tests threshold", "Failed tests: 5 exceeds threshold of 0"),
          mkViolation("Broken tests threshold", "Broken tests: 2 exceeds threshold of 0"),
        ]),
      );
    (existsSync as unknown as Mock).mockReturnValue(true);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    const checkSummary = testUtils.gh.rest.checks.create.mock.calls[0][0].output?.summary;
    expect(checkSummary).toContain("Failed tests threshold");
    expect(checkSummary).toContain("Broken tests threshold");
  });

  test("per-environment gate format with one env creates a failed check", async () => {
    (fg as unknown as Mock).mockResolvedValue(["test/fixtures/quality-gate/summary.json"]);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify({ name: "Test Suite", stats: { passed: 8, failed: 2, broken: 0, skipped: 0, unknown: 0 }, duration: 5000, newTests: [], flakyTests: [], retryTests: [] }))
      .mockResolvedValueOnce(JSON.stringify({ chrome: [mkViolation("Failed tests threshold", "Failed tests: 2 exceeds threshold of 0")] }));
    (existsSync as unknown as Mock).mockReturnValue(true);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure Quality Gate",
      head_sha: "abc123",
      status: "completed",
      conclusion: "failure",
      output: { title: "Quality Gate", summary: expect.stringContaining("Failed tests threshold") },
    });

    const checkSummary = testUtils.gh.rest.checks.create.mock.calls[0][0].output?.summary;
    expect(checkSummary).toContain("environment: chrome");
    expect(checkSummary).toContain("Failed tests: 2 exceeds threshold of 0");
  });

  test("per-environment gate format with multiple envs labels each environment", async () => {
    (fg as unknown as Mock).mockResolvedValue(["test/fixtures/quality-gate/summary.json"]);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify({ name: "Test Suite", stats: { passed: 5, failed: 3, broken: 1, skipped: 0, unknown: 0 }, duration: 5000, newTests: [], flakyTests: [], retryTests: [] }))
      .mockResolvedValueOnce(
        JSON.stringify({
          chrome: [mkViolation("Failed tests threshold", "Failed tests: 3 exceeds threshold of 0")],
          firefox: [mkViolation("Broken tests threshold", "Broken tests: 1 exceeds threshold of 0")],
        }),
      );
    (existsSync as unknown as Mock).mockReturnValue(true);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledTimes(1);
    const checkSummary = testUtils.gh.rest.checks.create.mock.calls[0][0].output?.summary;
    expect(checkSummary).toContain("environment: chrome");
    expect(checkSummary).toContain("environment: firefox");
    expect(checkSummary).toContain("Failed tests threshold");
    expect(checkSummary).toContain("Broken tests threshold");
  });

  test("per-environment record with all-empty env arrays creates a success check", async () => {
    (fg as unknown as Mock).mockResolvedValue(["test/fixtures/quality-gate/summary.json"]);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify({ name: "Test Suite", stats: { passed: 10, failed: 0, broken: 0, skipped: 0, unknown: 0 }, duration: 5000, newTests: [], flakyTests: [], retryTests: [] }))
      .mockResolvedValueOnce(JSON.stringify({ chrome: [], firefox: [] }));
    (existsSync as unknown as Mock).mockReturnValue(true);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledTimes(1);
    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure Quality Gate",
      head_sha: "abc123",
      status: "completed",
      conclusion: "success",
      output: undefined,
    });
  });

  test("summary-level checks: one GitHub check per unique check item", async () => {
    (fg as unknown as Mock).mockResolvedValue(["test/fixtures/quality-gate/summary.json"]);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(
        JSON.stringify({
          name: "Test Suite",
          stats: { passed: 10, failed: 0, broken: 0, skipped: 0, unknown: 0 },
          duration: 5000,
          checks: [
            { id: "lint", name: "Lint", status: "passed" },
            { id: "security", name: "Security", status: "failed" },
          ],
          newTests: [],
          flakyTests: [],
          retryTests: [],
        }),
      )
      .mockResolvedValueOnce(JSON.stringify([]));
    (existsSync as unknown as Mock).mockReturnValue(true);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure external check: Lint",
      head_sha: "abc123",
      status: "completed",
      conclusion: "success",
    });
    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure external check: Security",
      head_sha: "abc123",
      status: "completed",
      conclusion: "failure",
    });
    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledTimes(3);
  });

  test("checks deduplicated across summaries: most severe conclusion wins", async () => {
    const summaryA = {
      name: "Test Suite 1",
      stats: { passed: 10, failed: 0, broken: 0, skipped: 0, unknown: 0 },
      duration: 5000,
      checks: [
        { id: "lint-1", name: "Lint", status: "passed" },
        { id: "security-1", name: "Security", status: "passed" },
      ],
      newTests: [],
      flakyTests: [],
      retryTests: [],
    };
    const summaryB = {
      name: "Test Suite 2",
      stats: { passed: 10, failed: 0, broken: 0, skipped: 0, unknown: 0 },
      duration: 5000,
      checks: [
        { id: "lint-1", name: "Lint", status: "failed" },
        { id: "security-2", name: "Security", status: "passed" },
      ],
      newTests: [],
      flakyTests: [],
      retryTests: [],
    };

    (fg as unknown as Mock).mockResolvedValue([
      "test/fixtures/quality-gate/awesome1/summary.json",
      "test/fixtures/quality-gate/awesome2/summary.json",
    ]);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify(summaryA))
      .mockResolvedValueOnce(JSON.stringify(summaryB));
    (existsSync as unknown as Mock).mockReturnValue(false);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledTimes(3);
    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure external check: Lint",
      head_sha: "abc123",
      status: "completed",
      conclusion: "failure",
    });
    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      name: "Allure external check: Security",
      head_sha: "abc123",
      status: "completed",
      conclusion: "success",
    });
  });

  test("stale gate comment is left untouched when gate payload is malformed JSON", async () => {
    (fg as unknown as Mock).mockResolvedValue([]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce("{not-valid-json");
    (existsSync as unknown as Mock).mockImplementation((p: string) => p.endsWith("/quality-gate.json"));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({
      data: [{ id: 10, body: "<!-- allure-quality-gate -->\n# Old Allure Quality Gate" }],
    });

    await run();

    expect(testUtils.gh.rest.checks.create).not.toHaveBeenCalledWith(expect.objectContaining({ name: "Allure Quality Gate" }));
    expect(testUtils.gh.rest.issues.updateComment).not.toHaveBeenCalled();
    expect(testUtils.gh.rest.issues.deleteComment).not.toHaveBeenCalled();
  });

  test("stale gate comment is left untouched when gate result has an unknown status", async () => {
    (fg as unknown as Mock).mockResolvedValue([]);
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(JSON.stringify([{ key: "lint", status: "unknown" }]));
    (existsSync as unknown as Mock).mockImplementation((p: string) => p.endsWith("/quality-gate.json"));
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({
      data: [{ id: 10, body: "<!-- allure-quality-gate -->\n# Old Allure Quality Gate" }],
    });

    await run();

    expect(testUtils.gh.rest.checks.create).not.toHaveBeenCalledWith(expect.objectContaining({ name: "Allure Quality Gate" }));
    expect(testUtils.gh.rest.issues.updateComment).not.toHaveBeenCalled();
    expect(testUtils.gh.rest.issues.deleteComment).not.toHaveBeenCalled();
  });

  test.each([
    ["legacy", { success: false, expected: 0, actual: 1, rule: "maxFailures", message: "The number of failed tests 1 exceeds the allowed threshold value 0", environment: "Chrome", testResults: ["test-1"] }],
    ["current", { status: "failed", key: "maxFailures", source: { type: "rule" }, environment: "Chrome", details: { expected: 0, actual: 1, message: "The number of failed tests 1 exceeds the allowed threshold value 0", testResults: ["test-1"] } }],
  ])("related tests linked in gate PR comment for %s result format", async (_format, gateResult) => {
    const registryContent = JSON.stringify({
      byId: {
        "test-1": { id: "test-1", name: "confirms a card payment", status: "failed", duration: 1790, environment: "Chrome" },
      },
    });
    const qualityGateFile = "test/fixtures/quality-gate/quality-gate.json";
    const testResultsFile = "test/fixtures/quality-gate/test-results.json";

    (fg as unknown as Mock).mockResolvedValue(["test/fixtures/quality-gate/summary.json"]);
    (fs.readFile as unknown as Mock)
      .mockResolvedValueOnce(JSON.stringify({ name: "Test Suite", stats: { passed: 8, failed: 2, broken: 0, skipped: 0, unknown: 0 }, duration: 5000, remoteHref: "https://example.com/report", meta: { withTestResultsLinks: true }, newTests: [], flakyTests: [], retryTests: [] }))
      .mockResolvedValueOnce(JSON.stringify([gateResult]))
      .mockResolvedValueOnce(registryContent);
    (existsSync as unknown as Mock).mockImplementation((p: string) => p === qualityGateFile || p === testResultsFile);
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Allure Quality Gate",
        conclusion: "failure",
        output: {
          title: "Quality Gate",
          summary: expect.stringContaining(
            "**maxFailures**, environment: Chrome: The number of failed tests 1 exceeds the allowed threshold value 0",
          ),
        },
      }),
    );
    expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledTimes(2);

    const gateCommentBody = testUtils.gh.rest.issues.createComment.mock.calls[0][0].body;
    expect(gateCommentBody).toContain("<!-- allure-quality-gate -->");
    expect(gateCommentBody).toContain("# Allure Quality Gate");
    expect(gateCommentBody).toContain("<summary><strong>maxFailures</strong> failed, 1 related test</summary>");
    expect(gateCommentBody).toContain(
      '<a href="https://example.com/report#test-1" target="_blank" rel="noopener noreferrer">confirms a card payment</a>',
    );
    expect(gateCommentBody).toContain("environment: Chrome");
  });

  test.each([
    ["passed", "success", undefined],
    ["failed", "failure", { title: "Quality Gate", summary: expect.stringContaining("**lint** (no related tests)") }],
  ])("gate result with no detail fields: status=%s publishes %s conclusion", async (status, conclusion, output) => {
    (fg as unknown as Mock).mockResolvedValue([]);
    (existsSync as unknown as Mock).mockImplementation((p: string) => p.endsWith("/quality-gate.json"));
    (fs.readFile as unknown as Mock).mockResolvedValueOnce(
      JSON.stringify([{ status, key: "lint", source: { type: "manual" } }]),
    );
    (testUtils.gh.rest.issues.listComments as unknown as Mock).mockResolvedValue({ data: [] });

    await run();

    expect(testUtils.gh.rest.checks.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Allure Quality Gate", conclusion, output }),
    );
    if (status === "failed") {
      expect(testUtils.gh.rest.issues.createComment).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.stringContaining("<strong>lint</strong> failed") }),
      );
    } else {
      expect(testUtils.gh.rest.issues.createComment).not.toHaveBeenCalled();
    }
  });
});
