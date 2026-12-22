import * as core from "@actions/core";
import * as github from "@actions/github";
import { formatDuration } from "@allurereport/core-api";
import type { QualityGateValidationResult } from "@allurereport/plugin-api";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as nodePath from "node:path";
import type {
  ActionSummary,
  CompatiblePluginSummary,
  GateCommentOpts,
  GateResults,
  LinkedTestResult,
  ReportArtifact,
  GateTestResult,
  SummarySection,
  TestRef,
  TestRegistry,
} from "./types.js";

// ─── constants ───────────────────────────────────────────────────────────────

export const QUALITY_GATE_COMMENT_MARKER = "<!-- allure-quality-gate -->";
export const SUMMARY_SECTION_MARKER_PREFIX = "<!-- allure-report-section:";

const CHART_BASE = "https://allurecharts.qameta.workers.dev";
const BODY_LIMIT = 60_000;
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");
const STAT_KEYS = ["passed", "failed", "broken", "skipped", "unknown"] as const;
const FILTER_PARAMS: Record<SummarySection, string> = {
  new: "transition=new",
  flaky: "flaky=true",
  retry: "retry=true",
};
const SECTION_META: Record<SummarySection, { heading: string; field: "newTests" | "flakyTests" | "retryTests" }> = {
  new: { heading: "New Tests", field: "newTests" },
  flaky: { heading: "Flaky Tests", field: "flakyTests" },
  retry: { heading: "Retry Tests", field: "retryTests" },
};
const SECTION_ALIASES: Record<string, SummarySection> = {
  "new": "new",
  "new-tests": "new",
  "flaky": "flaky",
  "flaky-tests": "flaky",
  "retry": "retry",
  "retry-tests": "retry",
};
const STAT_LABELS: Record<(typeof STAT_KEYS)[number], string> = {
  passed: "Passed tests",
  failed: "Failed tests",
  broken: "Broken tests",
  skipped: "Skipped tests",
  unknown: "Unknown tests",
};

// ─── types ───────────────────────────────────────────────────────────────────

export type ExistingComment = { id: number; body?: string | null };

type Obj = Record<string, unknown>;
type ErrSink = { onError?: (msg: string) => void };

type GateEntry = { environment?: string; result: QualityGateValidationResult };
type GateCommentEntry = GateEntry & { relatedTestCount: number; tests: GateTestResult[] };

// ─── helpers ─────────────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const asText = (v: unknown): string => {
  if (typeof v === "string") return v;
  try { return JSON.stringify(v); } catch { return String(v); }
};

const esc = (s: string): string =>
  [["&", "&amp;"], ["<", "&lt;"], [">", "&gt;"], ['"', "&quot;"], ["'", "&#39;"]]
    .reduce<string>((acc, [f, t]) => acc.split(f).join(t), s);

const pipeSafe = (s: string): string => s.split("|").join("\\|");
const tblCell = (s: string): string => pipeSafe(esc(s));

// ─── github ──────────────────────────────────────────────────────────────────

export const ghInput = (name: string): string => core.getInput(name, { required: false });
export const ghContext = () => github.context;
export const mkOctokit = (token: string) => github.getOctokit(token);
export const toUrlPath = (v: string): string => v.split(nodePath.sep).join("/");

const markerOf = (body?: string | null): string | undefined => body?.split("\n", 1)[0];
const locateByMarker = (list: ExistingComment[], marker: string): ExistingComment | undefined =>
  list.find((c) => c.body?.includes(marker));

export const upsertComment = async (p: {
  octokit: ReturnType<typeof mkOctokit>;
  owner: string;
  repo: string;
  issue_number: number;
  marker: string;
  body: string;
  existingComments?: ExistingComment[];
}): Promise<void> => {
  const { octokit, owner, repo, issue_number, marker, body, existingComments } = p;
  const full = `${marker}\n${body}`;
  const pool = existingComments ?? (await octokit.rest.issues.listComments({ owner, repo, issue_number })).data;
  const hit = locateByMarker(pool, marker);

  if (hit) {
    await octokit.rest.issues.updateComment({ owner, repo, comment_id: hit.id, body: full });
    return;
  }
  await octokit.rest.issues.createComment({ owner, repo, issue_number, body: full });
};

export const pruneComments = async (p: {
  octokit: ReturnType<typeof mkOctokit>;
  owner: string;
  repo: string;
  existingComments: ExistingComment[];
  prefix: string;
  keepMarkers?: Set<string>;
}): Promise<void> => {
  const { octokit, owner, repo, existingComments, prefix, keepMarkers = new Set() } = p;
  const stale = existingComments.filter((c) => {
    const m = markerOf(c.body);
    return Boolean(m?.startsWith(prefix) && !keepMarkers.has(m));
  });
  await Promise.all(stale.map((c) => octokit.rest.issues.deleteComment({ owner, repo, comment_id: c.id })));
};

// ─── data readers ────────────────────────────────────────────────────────────

export const resolveTests = (
  refs: TestRef[] | undefined,
  registry?: TestRegistry,
): LinkedTestResult[] =>
  (refs ?? []).flatMap((ref) => {
    if (typeof ref === "object" && ref !== null) return [ref];
    const hit = registry?.byId?.[ref];
    return hit ? [hit] : [];
  });

export const loadRegistry = async (
  file: string,
  opts: ErrSink = {},
): Promise<TestRegistry | undefined> => {
  if (!existsSync(file)) return undefined;
  try {
    const reg = JSON.parse(await readFile(file, "utf-8")) as Partial<TestRegistry>;
    if (!reg.byId || typeof reg.byId !== "object" || Array.isArray(reg.byId)) {
      opts.onError?.(`Test result registry has unsupported shape: ${file}`);
      return undefined;
    }
    return reg as TestRegistry;
  } catch (e) {
    opts.onError?.(`Test result registry parse error: ${String(e)}`);
    return undefined;
  }
};

const sortArtifacts = (a: ReportArtifact, b: ReportArtifact): number =>
  a.path.localeCompare(b.path) || a.name.localeCompare(b.name);

export const loadArtifacts = async (file: string, opts: ErrSink = {}): Promise<ReportArtifact[]> => {
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(await readFile(file, "utf-8")) as unknown;
    if (!Array.isArray(raw)) {
      opts.onError?.(`Artifacts manifest has unsupported shape: ${file}`);
      return [];
    }
    const seen = new Map<string, ReportArtifact>();
    for (const item of raw) {
      if (!isObj(item) || typeof item.name !== "string" || typeof item.path !== "string") continue;
      if (!seen.has(item.path)) seen.set(item.path, { name: item.name, path: item.path });
    }
    return [...seen.values()].toSorted(sortArtifacts);
  } catch (e) {
    opts.onError?.(`Artifacts manifest parse error: ${String(e)}`);
    return [];
  }
};

// ─── quality gate ─────────────────────────────────────────────────────────────

export const stripAnsiCodes = (s: string, rep?: string): string => s.replace(ANSI_RE, rep ?? "");

const coerceResult = (raw: unknown): QualityGateValidationResult => {
  if (!isObj(raw)) throw new TypeError("Invalid Allure quality gate result");
  const modern = typeof raw.key === "string" && (raw.status === "passed" || raw.status === "failed");
  const rule = modern ? raw.key : raw.rule;
  const bag = modern ? (isObj(raw.details) ? raw.details : {}) : raw;
  if (typeof rule !== "string" || (!modern && typeof bag.message !== "string"))
    throw new TypeError("Invalid Allure quality gate result");
  return {
    rule,
    success: modern ? raw.status === "passed" : raw.success === true,
    environment: typeof raw.environment === "string" ? raw.environment : undefined,
    message: typeof bag.message === "string" ? bag.message : "",
    expected: bag.expected,
    actual: bag.actual,
    testResults: Array.isArray(bag.testResults)
      ? bag.testResults.filter((id): id is string => typeof id === "string")
      : [],
  };
};

export const parseGate = (content: string): GateResults => {
  const parsed: unknown = JSON.parse(content);
  if (Array.isArray(parsed)) return parsed.map(coerceResult);
  if (!isObj(parsed)) throw new TypeError("Invalid Allure quality gate results");
  return Object.fromEntries(
    Object.entries(parsed).map(([env, results]) => {
      if (!Array.isArray(results))
        throw new TypeError(`Invalid Allure quality gate results for environment ${env}`);
      return [env, results.map(coerceResult)];
    }),
  );
};

const expand = (content: GateResults): GateEntry[] =>
  Array.isArray(content)
    ? content.map((result) => ({ environment: result.environment, result }))
    : Object.entries(content).flatMap(([env, results]) =>
        results.map((result) => ({ environment: result.environment ?? env, result })),
      );

const failures = (content: GateResults): GateEntry[] =>
  expand(content).filter(({ result }) => !result.success);

export const isGateFailed = (content?: GateResults): boolean =>
  Boolean(content && failures(content).length > 0);

const countPhrase = (n: number): string =>
  n === 0 ? "no related tests" : `${n} related ${n === 1 ? "test" : "tests"}`;

const ruleText = ({ environment, result }: GateEntry): string => {
  const n = result.testResults?.length ?? 0;
  const env = environment ? `, environment: ${environment}` : "";
  const msg = result.message ? `: ${stripAnsiCodes(result.message)}` : "";
  const actual = result.actual === undefined ? "" : `, actual: ${asText(result.actual)}`;
  const expected = result.expected === undefined ? "" : `, expected: ${asText(result.expected)}`;
  return `- **${result.rule}**${env}${msg} (${countPhrase(n)}${actual}${expected})`;
};

export const gateResultsList = (results: QualityGateValidationResult[]): string =>
  results
    .filter((r) => !r.success)
    .map((r) => ruleText({ environment: r.environment, result: r }))
    .join("\n");

export const gateResultsText = (content: GateResults): string => {
  const failed = failures(content);
  if (!failed.length) return "Quality gate passed.";
  const headline = `Quality gate failed with ${failed.length} ${failed.length === 1 ? "rule" : "rules"}.`;
  return [headline, "", ...failed.map(ruleText)].join("\n");
};

const elapsedMs = (r: Obj): number => {
  if (typeof r.duration === "number") return r.duration;
  if (typeof r.start === "number" && typeof r.stop === "number") return Math.max(r.stop - r.start, 0);
  return 0;
};

const withLinksEnabled = (s: CompatiblePluginSummary): boolean =>
  Boolean((s as CompatiblePluginSummary & { meta?: { withTestResultsLinks?: boolean } }).meta?.withTestResultsLinks);

const preferredHref = (opts: Pick<GateCommentOpts, "remoteHref" | "summaries">): string | undefined => {
  const list = opts.summaries ?? [];
  return (
    list.find((s) => s.remoteHref && withLinksEnabled(s))?.remoteHref ??
    list.find((s) => s.remoteHref)?.remoteHref ??
    opts.remoteHref
  );
};

const testHref = (id: string, opts: Pick<GateCommentOpts, "remoteHref" | "summaries">): string | undefined => {
  const base = preferredHref(opts);
  return base ? `${base}#${id}` : undefined;
};

const loadTestJson = async (
  id: string,
  dir: string,
): Promise<Partial<GateTestResult> | undefined> => {
  const file = nodePath.posix.join(dir, "data", "test-results", `${id}.json`);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(await readFile(file, "utf-8")) as unknown;
    if (!isObj(raw)) return undefined;
    return {
      duration: elapsedMs(raw),
      environment: typeof raw.environment === "string" ? raw.environment : undefined,
      id: typeof raw.id === "string" ? raw.id : id,
      name: typeof raw.name === "string" ? raw.name : id,
      status: typeof raw.status === "string" ? (raw.status as GateTestResult["status"]) : "unknown",
    };
  } catch {
    return undefined;
  }
};

const fetchGateTests = async (
  ids: string[],
  opts: GateCommentOpts,
): Promise<GateTestResult[]> => {
  const unique = [...new Set(ids)];
  const rows = await Promise.all(
    unique.map(async (id) => {
      const reg = opts.testResultRegistry?.byId?.[id];
      const file = reg ? undefined : await loadTestJson(id, opts.reportDir);
      if (!reg && !file) return undefined;
      const merged = { id, name: id, status: "unknown" as GateTestResult["status"], duration: 0, ...reg, ...file };
      return { ...merged, remoteHref: testHref(merged.id, opts) };
    }),
  );
  return rows.filter((r) => r !== undefined);
};

const testRow = (t: GateTestResult): string => {
  const icon = `<img src="${CHART_BASE}/dot?type=${t.status}&size=8" />`;
  const name = t.remoteHref ? createExternalLink(t.remoteHref, t.name) : t.name;
  const parts = [`(${formatDuration(t.duration)})`];
  if (t.environment) parts.push(`environment: ${t.environment}`);
  return `- ${icon} ${t.status} ${name} ${parts.join(" - ")}`;
};

const entryHtml = ({ environment, result, relatedTestCount, tests }: GateCommentEntry): string[] => {
  const lines = [
    "<details>",
    `<summary><strong>${result.rule}</strong> failed, ${countPhrase(relatedTestCount)}</summary>`,
    "",
  ];
  if (environment) lines.push(`**Environment**: ${environment}`);
  if (result.expected !== undefined) lines.push(`**Expected**: ${asText(result.expected)}`);
  if (result.actual !== undefined) lines.push(`**Actual**: ${asText(result.actual)}`);
  if (result.message) lines.push("", "```text", stripAnsiCodes(result.message), "```");
  lines.push("");
  if (!relatedTestCount) {
    lines.push("_No related test results were reported for this rule._");
  } else {
    lines.push("Related test results:", ...tests.map(testRow));
  }
  lines.push("</details>", "");
  return lines;
};

const gateBody = (
  entries: GateCommentEntry[],
  opts: Pick<GateCommentOpts, "remoteHref" | "summaries"> & { truncated?: boolean } = {},
): string => {
  const headline = `Quality gate failed with ${entries.length} ${entries.length === 1 ? "rule" : "rules"}.`;
  const lines = ["# Allure Quality Gate", "", headline, "", ...entries.flatMap(entryHtml)];
  if (opts.truncated) {
    const more = preferredHref(opts);
    lines.push(more ? createExternalLink(more, "More") : "_List truncated due to comment size limit._");
  }
  return lines.join("\n");
};

export const buildGateComment = async (
  content: GateResults | undefined,
  opts: GateCommentOpts,
): Promise<string | undefined> => {
  if (!content || !isGateFailed(content)) return undefined;
  const limit = opts.maxCommentBodyLength ?? BODY_LIMIT;
  const entries: GateCommentEntry[] = await Promise.all(
    failures(content).map(async (entry) => {
      const tests = await fetchGateTests(entry.result.testResults ?? [], opts);
      return { ...entry, relatedTestCount: tests.length, tests };
    }),
  );
  const full = gateBody(entries, opts);
  if (full.length <= limit) return full;

  const slim: GateCommentEntry[] = entries.map((e) => ({ ...e, tests: [] }));
  entries.forEach((entry, i) => {
    entry.tests.forEach((t) => {
      const candidate = gateBody(
        slim.map((e, j) => (j === i ? { ...e, tests: [...e.tests, t] } : e)),
        { ...opts, truncated: true },
      );
      if (candidate.length <= limit) slim[i].tests.push(t);
    });
  });

  const cut = gateBody(slim, { ...opts, truncated: true });
  return cut.length <= limit ? cut : cut.slice(0, Math.max(limit - 1, 0));
};

// ─── markdown rendering ───────────────────────────────────────────────────────

export const createExternalLink = (href: string, label: string): string =>
  `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;

export const createReportFilterHref = (href: string, section: SummarySection): string => {
  const cut = href.indexOf("#");
  const base = cut === -1 ? href : href.slice(0, cut);
  const frag = cut === -1 ? "" : href.slice(cut);
  return `${base}${base.includes("?") ? "&" : "?"}${FILTER_PARAMS[section]}${frag}`;
};

const dot = (status: string, size = 8, w?: number, h?: number, alt?: string): string => {
  const a = alt === undefined ? "" : `alt="${alt}" `;
  const d = w === undefined ? "" : ` width="${w}" height="${h}"`;
  return `<img ${a}src="${CHART_BASE}/dot?type=${status}&size=${size}"${d} />`;
};

export const formatSummaryTest = (t: LinkedTestResult): string => {
  const name = t.remoteHref ? createExternalLink(t.remoteHref, t.name) : t.name;
  return `- ${dot(t.status)} ${t.status} ${name} (${formatDuration(t.duration)})`;
};

export const summaryTestLines = (tests: LinkedTestResult[]): string =>
  tests.map(formatSummaryTest).join("\n");

const statsOf = (s: CompatiblePluginSummary) => ({
  passed: 0, failed: 0, broken: 0, skipped: 0, unknown: 0, ...s.stats,
});

const widestCount = (summaries: CompatiblePluginSummary[]): string => {
  let max = 0;
  for (const s of summaries) {
    const st = statsOf(s);
    for (const k of STAT_KEYS) if (st[k] > 0) max = Math.max(max, st[k].toString().length);
  }
  return `Stats${"&nbsp;".repeat(Math.max(0, max + 2))}`;
};

const badge = (k: (typeof STAT_KEYS)[number], n: number): string =>
  `${dot(k, 8, 8, 8, STAT_LABELS[k])}&#8288;&nbsp;${n}`;

const resolutionOf = (s: CompatiblePluginSummary): Record<string, number> | undefined => {
  const r = s.stats?.resolutions;
  return r && typeof r === "object" && !Array.isArray(r) ? (r as Record<string, number>) : undefined;
};

const resText = (s: CompatiblePluginSummary): string => {
  const r = resolutionOf(s);
  if (!r) return "";
  return (
    [["Issues", r.issues], ["Muted", r.muted], ["Accepted", r.accepted]] as [string, unknown][]
  )
    .flatMap(([lbl, n]) => (typeof n === "number" && n > 0 ? [`${lbl}: ${n}`] : []))
    .join("<br/>");
};

const artifactRows = (items: ReportArtifact[], omitted = 0): string => {
  const rows = items.map((a) => `| ${tblCell(a.name)} | ${tblCell(a.path)} |`);
  const tail = omitted > 0 ? ["", `_${omitted} artifacts omitted due to comment size limit._`] : [];
  return [
    "", "<details>", `<summary>Artifacts used (${items.length + omitted})</summary>`,
    "", "| Name | Path |", "|-|-|", ...rows, ...tail, "</details>",
  ].join("\n");
};

const fitArtifacts = (body: string, items: ReportArtifact[], limit: number): string => {
  if (!items.length) return body;
  const full = `${body}\n${artifactRows(items)}`;
  if (full.length <= limit) return full;
  const kept: ReportArtifact[] = [];
  items.forEach((item, i) => {
    const c = `${body}\n${artifactRows([...kept, item], items.length - i - 1)}`;
    if (c.length <= limit) kept.push(item);
  });
  const cut = `${body}\n${artifactRows(kept, items.length - kept.length)}`;
  return cut.length <= limit ? cut : body.slice(0, Math.max(limit - 1, 0));
};

export const buildSummaryTable = (
  summaries: CompatiblePluginSummary[],
  opts: { artifacts?: ReportArtifact[]; environments?: string[]; maxCommentBodyLength?: number; remoteHref?: string } = {},
): string => {
  const { artifacts = [], environments = [], maxCommentBodyLength = BODY_LIMIT, remoteHref: inputHref } = opts;
  const hasRes = summaries.some(resolutionOf);
  const cols = [
    "&nbsp;&nbsp;&nbsp;&nbsp;", "Name", "Duration", widestCount(summaries),
    ...(hasRes ? ["Resolutions"] : []), "New", "Flaky", "Retry", "Report",
  ];
  const rows = summaries.map((s) => {
    const st = statsOf(s);
    const pie = `<img src="${CHART_BASE}/pie?passed=${st.passed}&failed=${st.failed}&broken=${st.broken}&skipped=${st.skipped}&unknown=${st.unknown}&size=32" width="28px" height="28px" />&nbsp;&nbsp;&nbsp;&nbsp;`;
    const badges = STAT_KEYS.flatMap((k) => (st[k] > 0 ? [badge(k, st[k])] : []));
    const cells = [pie, tblCell(s?.name ?? "Allure Report"), formatDuration(s?.duration ?? 0), badges.join("<br/>")];
    if (hasRes) cells.push(resText(s));
    const href = inputHref ?? s.remoteHref;
    const linked = (sec: SummarySection, n: number) =>
      href && n > 0 ? createExternalLink(createReportFilterHref(href, sec), `${n}`) : `${n}`;
    cells.push(linked("new", s?.newTests?.length ?? 0));
    cells.push(linked("flaky", s?.flakyTests?.length ?? 0));
    cells.push(linked("retry", s?.retryTests?.length ?? 0));
    cells.push(href ? createExternalLink(href, "View") : "");
    return `| ${cells.join(" | ")} |`;
  });
  const envLine =
    environments.length > 0
      ? [`**Environments:** ${environments.map((e) => `<code>${esc(e)}</code>`).join(", ")}`, ""]
      : [];
  const header = `| ${cols.join(" | ")} |`;
  const sep = `|${cols.map(() => "-").join("|")}|`;
  return fitArtifacts(["# Allure Report Summary", ...envLine, header, sep, ...rows].join("\n"), artifacts, maxCommentBodyLength);
};

// ─── section comments ─────────────────────────────────────────────────────────

const sanitizeToken = (s: string): string =>
  s.trim().toLowerCase().replace(/^[\s[\]"']+|[\s\]"']+$/g, "");

export const parseSections = (raw: string): SummarySection[] => {
  const tokens = raw.split(/[\n,]/).map(sanitizeToken).filter(Boolean);
  if (tokens.includes("all")) return [...(["new", "flaky", "retry"] as SummarySection[])];
  const want = new Set(
    tokens.map((t) => SECTION_ALIASES[t]).filter((s): s is SummarySection => Boolean(s)),
  );
  return (["new", "flaky", "retry"] as SummarySection[]).filter((s) => want.has(s));
};

export const sectionMarker = (summaryId: string, section: SummarySection): string =>
  `${SUMMARY_SECTION_MARKER_PREFIX}${section}:${summaryId} -->`;

const perTestHref = (s: CompatiblePluginSummary, id: string): string | undefined =>
  s.remoteHref && withLinksEnabled(s) ? `${s.remoteHref}#${id}` : undefined;

const testsForSection = (
  s: CompatiblePluginSummary,
  section: SummarySection,
  reg?: TestRegistry,
): LinkedTestResult[] =>
  resolveTests(s[SECTION_META[section].field], reg).map((t) => ({
    ...t,
    remoteHref: perTestHref(s, t.id),
  }));

const filterUrl = (s: CompatiblePluginSummary, section: SummarySection): string | undefined =>
  s.remoteHref ? createReportFilterHref(s.remoteHref, section) : undefined;

const showLabel = (section: SummarySection, n: number): string =>
  `Show ${n} ${section} ${n === 1 ? "test" : "tests"}`;

const collapse = (title: string, toggle: string, lines: string[]): string =>
  [title, "", "<details>", `<summary>${toggle}</summary>`, "", ...lines, "</details>"].join("\n");

const truncTail = (s: CompatiblePluginSummary, section: SummarySection): string[] => {
  const more = filterUrl(s, section);
  return more ? ["", createExternalLink(more, "More"), ""] : ["", "_List truncated due to comment size limit._", ""];
};

const sectionComment = (
  s: CompatiblePluginSummary,
  section: SummarySection,
  opts: { maxCommentBodyLength?: number; testResultRegistry?: TestRegistry } = {},
): string | undefined => {
  const limit = opts.maxCommentBodyLength ?? BODY_LIMIT;
  const tests = testsForSection(s, section, opts.testResultRegistry);
  if (!tests.length) return undefined;
  const title = `### ${SECTION_META[section].heading} in ${s?.name ?? "Allure Report"}`;
  const toggle = showLabel(section, tests.length);
  const testLines = tests.map(formatSummaryTest);
  const full = collapse(title, toggle, [...testLines, ""]);
  if (full.length <= limit) return full;
  const tail = truncTail(s, section);
  const kept: string[] = [];
  for (const line of testLines) {
    if (collapse(title, toggle, [...kept, line, ...tail]).length <= limit) kept.push(line);
  }
  return collapse(title, toggle, [...kept, ...tail]);
};

export const buildSectionComments = (
  summaries: ActionSummary[],
  sections: SummarySection[],
  opts: { maxCommentBodyLength?: number; testResultRegistry?: TestRegistry } = {},
): { body: string; marker: string }[] =>
  sections.flatMap((section) =>
    summaries.flatMap((s) => {
      const body = sectionComment(s, section, opts);
      return body ? [{ marker: sectionMarker(s.summaryId, section), body }] : [];
    }),
  );
