import type { PluginSummary } from "@allurereport/plugin-api";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type {
  ActionSummary,
  CompatiblePluginSummary,
  LinkedTestResult,
} from "../../src/types.js";
import {
  buildSectionComments,
  buildSummaryTable,
  loadArtifacts,
  parseSections,
  resolveTests,
  sectionMarker,
  stripAnsiCodes,
  summaryTestLines,
} from "../../src/utils.js";

/* ---------- shared factories ---------- */

const mkEntry = (
  id: string,
  name: string,
  status: LinkedTestResult["status"] = "passed",
  duration = 100,
  remoteHref?: string,
): LinkedTestResult => ({ id, name, status, duration, ...(remoteHref ? { remoteHref } : {}) });

const mkSuite = (
  summaryId: string,
  name: string,
  overrides: Partial<ActionSummary> = {},
): ActionSummary =>
  ({
    summaryId,
    name,
    stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 },
    duration: 1000,
    newTests: [],
    flakyTests: [],
    retryTests: [],
    ...overrides,
  }) as ActionSummary;

const mkSuiteWithLink = (
  summaryId: string,
  name: string,
  remoteHref: string,
  overrides: Partial<ActionSummary> = {},
): ActionSummary =>
  mkSuite(summaryId, name, {
    remoteHref,
    meta: { withTestResultsLinks: true },
    ...overrides,
  });

/* ========================================
   stripAnsiCodes
   ======================================== */

const ESC = "\x1b";

describe("ANSI escape stripping", () => {
  test("plain text passes through without modification", () => {
    expect(stripAnsiCodes("This is a plain string")).toBe("This is a plain string");
  });

  test("empty string returns empty string", () => {
    expect(stripAnsiCodes("")).toBe("");
  });

  test("input that is nothing but escape codes yields empty output", () => {
    expect(stripAnsiCodes(`${ESC}[31m${ESC}[0m`)).toBe("");
  });

  test("single colour escape is removed from both ends", () => {
    expect(stripAnsiCodes(`${ESC}[31mRed text${ESC}[0m`)).toBe("Red text");
  });

  test("multiple colour escapes are stripped in one pass", () => {
    expect(stripAnsiCodes(`${ESC}[31mRed${ESC}[0m and ${ESC}[32mGreen${ESC}[0m text`)).toBe("Red and Green text");
  });

  test("formatting codes like bold, underline and reverse are removed", () => {
    expect(stripAnsiCodes(`${ESC}[1mBold${ESC}[0m ${ESC}[4mUnderline${ESC}[0m ${ESC}[7mReverse${ESC}[0m`)).toBe("Bold Underline Reverse");
  });

  test("custom replacement token is substituted for each escape sequence", () => {
    expect(stripAnsiCodes(`${ESC}[31mRed${ESC}[0m text`, " ")).toBe(" Red  text");
  });

  test("escape codes that span newlines are stripped correctly", () => {
    expect(stripAnsiCodes(`${ESC}[31mLine 1${ESC}[0m\n${ESC}[32mLine 2${ESC}[0m`)).toBe("Line 1\nLine 2");
  });

  test("extended 256-colour codes are removed", () => {
    expect(stripAnsiCodes(`${ESC}[38mCustom${ESC}[0m ${ESC}[91mBright Red${ESC}[0m ${ESC}[100mBackground${ESC}[0m`)).toBe(
      "Custom Bright Red Background",
    );
  });

  test("compound multi-attribute codes are stripped", () => {
    expect(stripAnsiCodes(`${ESC}[1;31mBold red${ESC}[0m ${ESC}[38;5;196mPalette red${ESC}[0m`)).toBe("Bold red Palette red");
  });
});

/* ========================================
   parseSections
   ======================================== */

describe("section name resolution", () => {
  test("'all' expands to all three known section names", () => {
    expect(parseSections("all")).toEqual(["new", "flaky", "retry"]);
  });

  test("legacy hyphenated aliases map to their canonical short names", () => {
    expect(parseSections("new-tests,flaky-tests,retry-tests")).toEqual(["new", "flaky", "retry"]);
  });

  test("comma- and newline-delimited values come back in canonical order", () => {
    expect(
      parseSections(`
        retry,
        "new"
      `),
    ).toEqual(["new", "retry"]);
  });
});

/* ========================================
   resolveTests
   ======================================== */

describe("test-ID registry resolution", () => {
  test("string IDs are looked up; missing IDs are silently dropped", () => {
    const rec = {
      id: "registry-test",
      name: "Registry test",
      status: "failed" as const,
      duration: 200,
    };

    const out = resolveTests(["registry-test", "missing-test"], { byId: { "registry-test": rec } });

    expect(out).toEqual([rec]);
  });

  test("inline legacy objects are kept as-is alongside resolved IDs", () => {
    const legacy = { id: "legacy-test", name: "Legacy test", status: "passed" as const, duration: 100 };
    const reg = { id: "registry-test", name: "Registry test", status: "failed" as const, duration: 200 };

    const out = resolveTests([legacy, "registry-test", "missing-test"], { byId: { "registry-test": reg } });

    expect(out).toEqual([legacy, reg]);
  });

  test("absent registry returns empty array", () => {
    expect(resolveTests(["missing-test"])).toEqual([]);
    expect(resolveTests(undefined)).toEqual([]);
  });
});

/* ========================================
   loadArtifacts
   ======================================== */

describe("artifact manifest loading", () => {
  test("reads, deduplicates by path, and sorts alphabetically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "allure-render-artifacts-"));
    const manifest = join(dir, "artifacts.json");

    await writeFile(
      manifest,
      JSON.stringify([
        { name: "stage.log", path: "artifacts/stage.log" },
        { name: "dump.zip", path: "../dump.zip" },
        { name: "ignored duplicate", path: "artifacts/stage.log" },
        { name: 1, path: "invalid.txt" },
      ]),
    );

    try {
      await expect(loadArtifacts(manifest)).resolves.toEqual([
        { name: "dump.zip", path: "../dump.zip" },
        { name: "stage.log", path: "artifacts/stage.log" },
      ]);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  test("missing file resolves to empty array; malformed content fires the error callback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "allure-render-artifacts-"));
    const manifest = join(dir, "artifacts.json");
    const captured: string[] = [];
    const onError = (msg: string) => captured.push(msg);

    try {
      await expect(loadArtifacts(manifest)).resolves.toEqual([]);

      await writeFile(manifest, "{");
      await expect(loadArtifacts(manifest, { onError })).resolves.toEqual([]);

      await writeFile(manifest, JSON.stringify({ artifacts: [] }));
      await expect(loadArtifacts(manifest, { onError })).resolves.toEqual([]);

      expect(captured).toHaveLength(2);
      expect(captured[0]).toContain("Artifacts manifest parse error");
      expect(captured[1]).toContain("Artifacts manifest has unsupported shape");
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});

/* ========================================
   summaryTestLines
   ======================================== */

describe("test-line rendering", () => {
  test("empty list produces a snapshot", () => {
    expect(summaryTestLines([])).toMatchSnapshot();
  });

  test("tests without remote links render as plain lines", () => {
    const batch: LinkedTestResult[] = [mkEntry("test-1", "should pass"), mkEntry("test-2", "should fail", "failed", 150)];

    expect(summaryTestLines(batch)).toMatchSnapshot();
  });

  test("tests with remote links render with anchor tags", () => {
    const batch: LinkedTestResult[] = [
      mkEntry("test-1", "should pass", "passed", 100, "https://example.com/report/#test-1"),
      mkEntry("test-2", "should fail", "failed", 150, "https://example.com/report/#test-2"),
    ];

    expect(summaryTestLines(batch)).toMatchSnapshot();
  });

  test("special characters in names and hrefs are HTML-encoded", () => {
    const batch: LinkedTestResult[] = [
      mkEntry(
        "test-1",
        'should "escape" & <render> > label',
        "passed",
        100,
        'https://example.com/report/#test-1?x="1"&y=<tag>',
      ),
    ];

    expect(summaryTestLines(batch)).toContain(
      '<a href="https://example.com/report/#test-1?x=&quot;1&quot;&amp;y=&lt;tag&gt;" target="_blank" rel="noopener noreferrer">should &quot;escape&quot; &amp; &lt;render&gt; &gt; label</a>',
    );
  });

  test("all five test statuses render with their icons", () => {
    const batch: LinkedTestResult[] = [
      mkEntry("t-1", "passed test", "passed", 100, "https://example.com/report/#t-1"),
      mkEntry("t-2", "failed test", "failed", 150, "https://example.com/report/#t-2"),
      mkEntry("t-3", "broken test", "broken", 120, "https://example.com/report/#t-3"),
      mkEntry("t-4", "skipped test", "skipped", 0, "https://example.com/report/#t-4"),
      mkEntry("t-5", "unknown test", "unknown", 80, "https://example.com/report/#t-5"),
    ];

    expect(summaryTestLines(batch)).toMatchSnapshot();
  });
});

/* ========================================
   buildSectionComments
   ======================================== */

describe("section comment construction", () => {
  test("empty test lists produce no comments", () => {
    const suite = mkSuite("suite-a/summary.json", "Suite A");

    expect(buildSectionComments([suite], ["new"])).toEqual([]);
  });

  test("produces one collapsible comment per suite per enabled section", () => {
    const suites = [
      mkSuiteWithLink("suite-a/summary.json", "Suite A", "https://example.com/suite-a/", {
        newTests: [mkEntry("suite-a-new-1", "Suite A new test") as unknown as string],
        flakyTests: [mkEntry("suite-a-flaky-1", "Suite A flaky test", "failed", 150) as unknown as string],
        retryTests: [],
      }),
      mkSuiteWithLink("suite-b/summary.json", "Suite B", "https://example.com/suite-b/", {
        stats: { passed: 5, failed: 0, broken: 0, skipped: 1, unknown: 0 },
        duration: 3000,
        newTests: [mkEntry("suite-b-new-1", "Suite B new test", "passed", 120) as unknown as string],
        flakyTests: [],
        retryTests: [mkEntry("suite-b-retry-1", "Suite B retry test", "passed", 130) as unknown as string],
      }),
    ] as unknown as ActionSummary[];

    const payload = buildSectionComments(suites, ["new", "flaky", "retry"]);

    expect(payload).toHaveLength(4);
    expect(payload[0]).toMatchObject({ marker: sectionMarker("suite-a/summary.json", "new") });
    expect(payload[0].body).toContain("### New Tests in Suite A");
    expect(payload[0].body).toContain("<details>");
    expect(payload[0].body).toContain("<summary>Show 1 new test</summary>");
    expect(payload[0].body).toContain(
      '<a href="https://example.com/suite-a/#suite-a-new-1" target="_blank" rel="noopener noreferrer">Suite A new test</a>',
    );
    expect(payload[1]).toMatchObject({ marker: sectionMarker("suite-b/summary.json", "new") });
    expect(payload[1].body).toContain("<summary>Show 1 new test</summary>");
    expect(payload[1].body).toContain(
      '<a href="https://example.com/suite-b/#suite-b-new-1" target="_blank" rel="noopener noreferrer">Suite B new test</a>',
    );
    expect(payload[2]).toMatchObject({ marker: sectionMarker("suite-a/summary.json", "flaky") });
    expect(payload[2].body).toContain("### Flaky Tests in Suite A");
    expect(payload[2].body).toContain("<summary>Show 1 flaky test</summary>");
    expect(payload[2].body).toContain(
      '<a href="https://example.com/suite-a/#suite-a-flaky-1" target="_blank" rel="noopener noreferrer">Suite A flaky test</a>',
    );
    expect(payload[3]).toMatchObject({ marker: sectionMarker("suite-b/summary.json", "retry") });
    expect(payload[3].body).toContain("### Retry Tests in Suite B");
    expect(payload[3].body).toContain("<summary>Show 1 retry test</summary>");
    expect(payload[3].body).toContain(
      '<a href="https://example.com/suite-b/#suite-b-retry-1" target="_blank" rel="noopener noreferrer">Suite B retry test</a>',
    );
  });

  test("resolves test IDs from a shared registry when building comment bodies", () => {
    const suite = mkSuiteWithLink("suite-a/summary.json", "Suite A", "https://example.com/suite-a/", {
      newTests: ["test-1" as unknown as never],
      flakyTests: ["test-2" as unknown as never],
      retryTests: ["test-3" as unknown as never],
    });

    const payload = buildSectionComments([suite], ["new", "flaky", "retry"], {
      testResultRegistry: {
        byId: {
          "test-1": { id: "test-1", name: "Registry-backed test", status: "passed", duration: 100 },
          "test-2": { id: "test-2", name: "Registry-backed flaky test", status: "failed", duration: 200 },
          "test-3": { id: "test-3", name: "Registry-backed retry test", status: "passed", duration: 300 },
        },
      },
    });

    expect(payload).toHaveLength(3);
    expect(payload[0].body).toContain("Registry-backed test");
    expect(payload[0].body).toContain("https://example.com/suite-a/#test-1");
    expect(payload[1].body).toContain("Registry-backed flaky test");
    expect(payload[1].body).toContain("https://example.com/suite-a/#test-2");
    expect(payload[2].body).toContain("Registry-backed retry test");
    expect(payload[2].body).toContain("https://example.com/suite-a/#test-3");
  });

  test("body is truncated and a More link appended when it exceeds the size cap", () => {
    const suite = mkSuiteWithLink("suite-a/summary.json", "Suite A", "https://example.com/suite-a/", {
      stats: { passed: 3, failed: 0, broken: 0, skipped: 0, unknown: 0 },
      newTests: [
        mkEntry("test-1", "Very long new test name 1") as unknown as never,
        mkEntry("test-2", "Very long new test name 2") as unknown as never,
        mkEntry("test-3", "Very long new test name 3") as unknown as never,
      ],
    });

    const [tpl] = buildSectionComments([suite], ["new"], { maxCommentBodyLength: 260 });

    expect(tpl.body.length).toBeLessThanOrEqual(260);
    expect(tpl.body).toContain(
      '<a href="https://example.com/suite-a/?transition=new" target="_blank" rel="noopener noreferrer">More</a>',
    );
    expect(tpl.body).not.toContain("Very long new test name 3");
  });

  test("plain truncation notice shown when no remote URL exists for the More link", () => {
    const suite = mkSuite("suite-a/summary.json", "Suite A", {
      stats: { passed: 3, failed: 0, broken: 0, skipped: 0, unknown: 0 },
      newTests: [
        mkEntry("test-1", "Very long new test name 1") as unknown as never,
        mkEntry("test-2", "Very long new test name 2") as unknown as never,
        mkEntry("test-3", "Very long new test name 3") as unknown as never,
      ],
    });

    const [tpl] = buildSectionComments([suite], ["new"], { maxCommentBodyLength: 220 });

    expect(tpl.body.length).toBeLessThanOrEqual(220);
    expect(tpl.body).toContain("_List truncated due to comment size limit._");
  });

  test("special characters in test anchor tags are HTML-encoded", () => {
    const suite = mkSuiteWithLink(
      "suite-a/summary.json",
      "Suite A",
      'https://example.com/suite?a=1&b=<tag>&c="quote"',
      {
        newTests: [
          { id: 'id-1"&<tag>', name: 'Spec "A" & <B> > C', status: "passed", duration: 100 } as unknown as never,
        ],
      },
    );

    const [item] = buildSectionComments([suite], ["new"]);

    expect(item.body).toContain(
      '<a href="https://example.com/suite?a=1&amp;b=&lt;tag&gt;&amp;c=&quot;quote&quot;#id-1&quot;&amp;&lt;tag&gt;" target="_blank" rel="noopener noreferrer">Spec &quot;A&quot; &amp; &lt;B&gt; &gt; C</a>',
    );
  });

  test("special characters in the More link URL are HTML-encoded", () => {
    const suite = mkSuiteWithLink(
      "suite-a/summary.json",
      "Suite A",
      'https://example.com/suite?a=1&b=<tag>&c="quote"',
      {
        stats: { passed: 3, failed: 0, broken: 0, skipped: 0, unknown: 0 },
        newTests: [
          mkEntry("test-1", "Very long new test name 1") as unknown as never,
          mkEntry("test-2", "Very long new test name 2") as unknown as never,
          mkEntry("test-3", "Very long new test name 3") as unknown as never,
        ],
      },
    );

    const [tpl] = buildSectionComments([suite], ["new"], { maxCommentBodyLength: 260 });

    expect(tpl.body).toContain(
      '<a href="https://example.com/suite?a=1&amp;b=&lt;tag&gt;&amp;c=&quot;quote&quot;&amp;transition=new" target="_blank" rel="noopener noreferrer">More</a>',
    );
  });
});

/* ========================================
   buildSummaryTable
   ======================================== */

describe("summary table rendering", () => {
  test("empty summaries array produces a header-only snapshot", () => {
    expect(buildSummaryTable([])).toMatchSnapshot();
  });

  test("ID-based test references are counted but not resolved", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 },
        duration: 1000,
        newTests: ["new-1", "new-2"],
        flakyTests: ["flaky-1"],
        retryTests: ["retry-1", "retry-2", "retry-3"],
      },
    ] as unknown as CompatiblePluginSummary[];

    expect(buildSummaryTable(suites)).toContain("| 2 | 1 | 3 |  |");
  });

  test("pipe characters in suite names are escaped for Markdown tables", () => {
    const suites = [
      {
        name: "A | B",
        stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 },
        duration: 1000,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toContain("| A \\| B |");
  });

  test("HTML-encodes angle brackets in environment names", () => {
    const tpl = buildSummaryTable([], {
      environments: ['Chrome | <script>alert("x")</script>'],
    });

    expect(tpl).toContain(
      "**Environments:** <code>Chrome | &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</code>",
    );
  });

  test("environments header appears exactly once above the table", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 0, unknown: 0, resolutions: { issues: 2, muted: 1, accepted: 0 } },
        duration: 5000,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
      {
        name: "Test Suite 2",
        stats: { passed: 5, failed: 0, broken: 0, skipped: 0, unknown: 0, resolutions: { issues: 0, muted: 0, accepted: 3 } },
        duration: 3000,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as CompatiblePluginSummary[];

    const out = buildSummaryTable(suites, { environments: ["chrome", "firefox"] });

    expect(out).toContain(
      "| &nbsp;&nbsp;&nbsp;&nbsp; | Name | Duration | Stats&nbsp;&nbsp;&nbsp;&nbsp; | Resolutions | New | Flaky | Retry | Report |",
    );
    expect(out).toContain("**Environments:** <code>chrome</code>, <code>firefox</code>");
    expect(out.match(/\*\*Environments:\*\*/g)).toHaveLength(1);
    expect(out).toContain(
      '<img alt="Passed tests" src="https://allurecharts.qameta.workers.dev/dot?type=passed&size=8" width="8" height="8" />&#8288;&nbsp;10',
    );
    expect(out).toContain("<br/>");
    expect(out).toContain("Issues: 2<br/>Muted: 1");
    expect(out).toContain("Accepted: 3");
  });

  test("resolutions cell is omitted when all counters are zero", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0, resolutions: { issues: 0, muted: 0, accepted: 0 } },
        duration: 1000,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as CompatiblePluginSummary[];

    const out = buildSummaryTable(suites);

    expect(out).toContain(
      "| &nbsp;&nbsp;&nbsp;&nbsp; | Name | Duration | Stats&nbsp;&nbsp;&nbsp; | Resolutions | New | Flaky | Retry | Report |",
    );
    expect(out).toContain(" |  | 0 | 0 | 0 |  |");
  });

  test("artifacts are wrapped in a collapsible section with escaped cell values", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 },
        duration: 1000,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as CompatiblePluginSummary[];

    const out = buildSummaryTable(suites, {
      artifacts: [{ name: 'dump | "linux"', path: '../dump-<linux>&"quotes".zip' }],
    });

    expect(out).toContain("<summary>Artifacts used (1)</summary>");
    expect(out).toContain("| Name | Path |");
    expect(out).toContain("dump \\| &quot;linux&quot;");
    expect(out).toContain("../dump-&lt;linux&gt;&amp;&quot;quotes&quot;.zip");
  });

  test("overflow artifact rows are omitted when comment would exceed size cap", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 },
        duration: 1000,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as CompatiblePluginSummary[];

    const longPathArtifacts = Array.from({ length: 8 }, (_, idx) => ({
      name: `artifact-${idx}`,
      path: `artifacts/${"very-long-path-".repeat(4)}${idx}.txt`,
    }));

    const out = buildSummaryTable(suites, { artifacts: longPathArtifacts, maxCommentBodyLength: 1000 });

    expect(out.length).toBeLessThanOrEqual(1000);
    expect(out).toContain("<summary>Artifacts used (8)</summary>");
    expect(out).toContain("artifacts omitted due to comment size limit");
    expect(out).not.toContain("artifact-7");
  });

  test("HTML-encodes angle brackets in report view links", () => {
    const suites = [
      {
        name: 'Suite "A"',
        stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 },
        duration: 1000,
        remoteHref: 'https://example.com/report?tab="overview"&q=<fast>&x=y',
        newTests: [{ id: "test-1", name: "new", status: "passed", duration: 10 }],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    const out = buildSummaryTable(suites);

    expect(out).toContain(
      '<a href="https://example.com/report?tab=&quot;overview&quot;&amp;q=&lt;fast&gt;&amp;x=y&amp;transition=new" target="_blank" rel="noopener noreferrer">1</a>',
    );
    expect(out).toContain(
      '<a href="https://example.com/report?tab=&quot;overview&quot;&amp;q=&lt;fast&gt;&amp;x=y" target="_blank" rel="noopener noreferrer">View</a>',
    );
  });

  test("Allure 3 canonical query parameters are used for section filter links", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 },
        duration: 1000,
        remoteHref: "https://example.com/report/#results",
        newTests: ["new-1"],
        flakyTests: ["flaky-1"],
        retryTests: ["retry-1"],
      },
    ] as unknown as CompatiblePluginSummary[];

    const out = buildSummaryTable(suites);

    expect(out).toContain('href="https://example.com/report/?transition=new#results"');
    expect(out).toContain('href="https://example.com/report/?flaky=true#results"');
    expect(out).toContain('href="https://example.com/report/?retry=true#results"');
    expect(out).not.toContain("?filter=");
  });

  test("single suite without remote link – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 5000,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("single suite with remote link – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 2",
        stats: { passed: 5, failed: 0, broken: 0, skipped: 1, unknown: 0 },
        duration: 3000,
        remoteHref: "https://example.com/report/",
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("two suites with differing stats – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 5000,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
      {
        name: "Test Suite 2",
        stats: { passed: 5, failed: 0, broken: 0, skipped: 1, unknown: 0 },
        duration: 3000,
        remoteHref: "https://example.com/report/",
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("passed=0 snapshot", () => {
    expect(
      buildSummaryTable([{ name: "Suite", stats: { passed: 0, failed: 1, broken: 1, skipped: 1, unknown: 1 } }] as unknown as PluginSummary[]),
    ).toMatchSnapshot();
  });

  test("failed=0 snapshot", () => {
    expect(
      buildSummaryTable([{ name: "Suite", stats: { passed: 1, failed: 0, broken: 1, skipped: 1, unknown: 1 } }] as unknown as PluginSummary[]),
    ).toMatchSnapshot();
  });

  test("broken=0 snapshot", () => {
    expect(
      buildSummaryTable([{ name: "Suite", stats: { passed: 1, failed: 1, broken: 0, skipped: 1, unknown: 1 } }] as unknown as PluginSummary[]),
    ).toMatchSnapshot();
  });

  test("skipped=0 snapshot", () => {
    expect(
      buildSummaryTable([{ name: "Suite", stats: { passed: 1, failed: 1, broken: 1, skipped: 0, unknown: 1 } }] as unknown as PluginSummary[]),
    ).toMatchSnapshot();
  });

  test("unknown=0 snapshot", () => {
    expect(
      buildSummaryTable([{ name: "Suite", stats: { passed: 1, failed: 1, broken: 1, skipped: 1, unknown: 0 } }] as unknown as PluginSummary[]),
    ).toMatchSnapshot();
  });

  test("duration spanning hours minutes seconds – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 4",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 3661001,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("zero or negative duration – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 5",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 0,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("custom stat property in stats object – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 6",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0, custom: 5 },
        duration: 1000,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("suite with new tests listed – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 5000,
        remoteHref: "https://example.com/report/",
        newTests: [
          { id: "test-1", name: "New test 1", status: "passed", duration: 100 },
          { id: "test-2", name: "New test 2", status: "failed", duration: 150 },
          { id: "test-3", name: "New test 3", status: "passed", duration: 120 },
        ],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("suite with flaky tests listed – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 5000,
        remoteHref: "https://example.com/report/",
        newTests: [],
        flakyTests: [
          { id: "test-1", name: "Flaky test 1", status: "passed", duration: 100 },
          { id: "test-2", name: "Flaky test 2", status: "failed", duration: 150 },
        ],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("suite with retry tests listed – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 5000,
        remoteHref: "https://example.com/report/",
        newTests: [],
        flakyTests: [],
        retryTests: [{ id: "test-1", name: "Retry test 1", status: "passed", duration: 100 }],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("suite with new, flaky, and retry tests all present – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 5000,
        remoteHref: "https://example.com/report/",
        newTests: [{ id: "test-1", name: "New test 1", status: "passed", duration: 100 }],
        flakyTests: [{ id: "test-2", name: "Flaky test 1", status: "failed", duration: 150 }],
        retryTests: [{ id: "test-3", name: "Retry test 1", status: "passed", duration: 120 }],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("new list empty – omits new link – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 5000,
        remoteHref: "https://example.com/report/",
        newTests: [],
        flakyTests: [{ id: "test-2", name: "Flaky test 1", status: "failed", duration: 150 }],
        retryTests: [{ id: "test-3", name: "Retry test 1", status: "passed", duration: 120 }],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("flaky list empty – omits flaky link – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 5000,
        remoteHref: "https://example.com/report/",
        newTests: [{ id: "test-1", name: "New test 1", status: "passed", duration: 100 }],
        flakyTests: [],
        retryTests: [{ id: "test-3", name: "Retry test 1", status: "passed", duration: 120 }],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("retry list empty – omits retry link – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 5000,
        remoteHref: "https://example.com/report/",
        newTests: [{ id: "test-1", name: "New test 1", status: "passed", duration: 100 }],
        flakyTests: [{ id: "test-2", name: "Flaky test 1", status: "failed", duration: 150 }],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("plain test names when no remote report link is configured – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 5000,
        newTests: [{ id: "test-1", name: "New test 1", status: "passed", duration: 100 }],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("View link sourced from global remoteHref option – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 5000,
        newTests: [{ id: "test-1", name: "New test 1", status: "passed", duration: 100 }],
        flakyTests: [],
        retryTests: [],
      },
      {
        name: "Test Suite 2",
        stats: { passed: 5, failed: 0, broken: 0, skipped: 1, unknown: 0 },
        duration: 3000,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites, { remoteHref: "https://pages.example.com/report" })).toMatchSnapshot();
  });

  test("pluginId ignored when global remoteHref is set – snapshot", () => {
    const suites = [
      { name: "Behaviors", pluginId: "behaviors", stats: { passed: 4, failed: 1, broken: 0, skipped: 0, unknown: 0 }, duration: 1500, newTests: [], flakyTests: [], retryTests: [] },
      { name: "Awesome", pluginId: "awesome", stats: { passed: 3, failed: 0, broken: 0, skipped: 0, unknown: 0 }, duration: 1000, newTests: [], flakyTests: [], retryTests: [] },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites, { remoteHref: "https://pages.example.com/report" })).toMatchSnapshot();
  });

  test("trailing slash in global remoteHref is preserved – snapshot", () => {
    const suites = [
      { name: "Behaviors", pluginId: "behaviors", stats: { passed: 4, failed: 1, broken: 0, skipped: 0, unknown: 0 }, duration: 1500, newTests: [], flakyTests: [], retryTests: [] },
      { name: "Awesome", pluginId: "awesome", stats: { passed: 3, failed: 0, broken: 0, skipped: 0, unknown: 0 }, duration: 1000, newTests: [], flakyTests: [], retryTests: [] },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites, { remoteHref: "https://pages.example.com/report/" })).toMatchSnapshot();
  });

  test("pluginId ignored when only one summary is present – snapshot", () => {
    const suites = [
      { name: "Behaviors", pluginId: "behaviors", stats: { passed: 4, failed: 1, broken: 0, skipped: 0, unknown: 0 }, duration: 1500, newTests: [], flakyTests: [], retryTests: [] },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites, { remoteHref: "https://pages.example.com/report" })).toMatchSnapshot();
  });

  test("global remoteHref takes priority over summary's own remoteHref – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 },
        duration: 1000,
        remoteHref: "https://example.com/report/",
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites, { remoteHref: "https://pages.example.com/report" })).toMatchSnapshot();
  });

  test("summary's own remoteHref used when no global option provided – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 },
        duration: 1000,
        remoteHref: "https://example.com/report/",
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("View link absent when neither option nor summary has a remote URL – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 },
        duration: 1000,
        newTests: [],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });

  test("all five statuses in the new tests column – snapshot", () => {
    const suites = [
      {
        name: "Test Suite 1",
        stats: { passed: 10, failed: 2, broken: 1, skipped: 3, unknown: 0 },
        duration: 5000,
        remoteHref: "https://example.com/report/",
        newTests: [
          { id: "test-1", name: "Passed test", status: "passed", duration: 100 },
          { id: "test-2", name: "Failed test", status: "failed", duration: 150 },
          { id: "test-3", name: "Broken test", status: "broken", duration: 120 },
          { id: "test-4", name: "Skipped test", status: "skipped", duration: 0 },
          { id: "test-5", name: "Unknown test", status: "unknown", duration: 80 },
        ],
        flakyTests: [],
        retryTests: [],
      },
    ] as unknown as PluginSummary[];

    expect(buildSummaryTable(suites)).toMatchSnapshot();
  });
});
