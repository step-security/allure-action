import * as core from "@actions/core";
import { createReportContextFromData } from "@allurereport/ci/report-context";
import { renderReportSummaryMarkdown } from "@allurereport/ci/report-markdown";
import type { PluginSummary } from "@allurereport/plugin-api";
import axios, { isAxiosError } from "axios";
import fg from "fast-glob";
import { existsSync, readFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as p from "node:path";
import type {
  ProcessedSummary,
  SummaryBlob as SummaryData,
  GateResults,
  Artifact as Artifact,
  TestRegistry,
} from "./types.js";
import {
  GATE_COMMENT_TAG as GATE_MARKER,
  SECTION_COMMENT_TAG as SECTION_PREFIX,
  pruneComments,
  upsertComment,
  gateResultsText,
  buildGateComment,
  buildSectionComments,
  ghContext,
  ghInput,
  mkOctokit,
  isGateFailed,
  toUrlPath,
  parseGate,
  parseSections,
  loadArtifacts,
  loadRegistry,
} from "./utils.js";

// ─── local types ─────────────────────────────────────────────────────────────

type Check = NonNullable<PluginSummary["checks"]>[number];
type Verdict = "success" | "failure";
type CheckRun = {
  name: string;
  verdict: Verdict;
  sources: { href?: string; status: Check["status"]; id: string; label?: string }[];
};

// ─── small helpers ────────────────────────────────────────────────────────────

const clampNum = (v: unknown, def = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : def;

const blankToUndef = (v: string | undefined): string | undefined => v?.trim() || undefined;

const parseUint = (v: string | undefined): number | undefined => {
  const s = blankToUndef(v);
  return s && /^\d+$/.test(s) ? Number(s) : undefined;
};

const isPlainObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isKnownStatus = (v: unknown): v is SummaryData["status"] =>
  typeof v === "string" && ["failed", "broken", "passed", "skipped", "unknown"].includes(v);

const debugEnabled = (flag: string): boolean =>
  ["1", "true", "yes", "on"].includes(flag.trim().toLowerCase());

const verdict = (status: Check["status"]): Verdict => (status === "passed" ? "success" : "failure");

// ─── subscription check ───────────────────────────────────────────────────────

async function validateSubscription(): Promise<void> {
  const eventPath = process.env.GITHUB_EVENT_PATH
  let repoPrivate: boolean | undefined

  if (eventPath && existsSync(eventPath)) {
    const eventData = JSON.parse(readFileSync(eventPath, 'utf8'))
    repoPrivate = eventData?.repository?.private
  }

  const upstream = 'allure-framework/allure-action'
  const action = process.env.GITHUB_ACTION_REPOSITORY
  const docsUrl =
    'https://docs.stepsecurity.io/actions/stepsecurity-maintained-actions'

  core.info('')
  core.info('\u001b[1;36mStepSecurity Maintained Action\u001b[0m')
  core.info(`Secure drop-in replacement for ${upstream}`)
  if (repoPrivate === false)
    core.info('\u001b[32m\u2713 Free for public repositories\u001b[0m')
  core.info(`\u001b[36mLearn more:\u001b[0m ${docsUrl}`)
  core.info('')

  if (repoPrivate === false) return

  const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com'
  const body: Record<string, string> = {action: action || ''}
  if (serverUrl !== 'https://github.com') body.ghes_server = serverUrl
  try {
    await axios.post(
      `https://agent.api.stepsecurity.io/v1/github/${process.env.GITHUB_REPOSITORY}/actions/maintained-actions-subscription`,
      body,
      {timeout: 3000}
    )
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 403) {
      core.error(
        `\u001b[1;31mThis action requires a StepSecurity subscription for private repositories.\u001b[0m`
      )
      core.error(
        `\u001b[31mLearn how to enable a subscription: ${docsUrl}\u001b[0m`
      )
      process.exit(1)
    }
    core.info('Timeout or API not reachable. Continuing to next step.')
  }
}

// ─── summary building ─────────────────────────────────────────────────────────

const pickName = (s: SummaryData): string => {
  const { name } = s as SummaryData & { name?: unknown };
  return typeof name === "string" && name.trim() ? name : "Allure Report";
};

const COUNTED = ["failed", "broken", "passed", "skipped", "unknown"] as const;

const clampStats = (s: SummaryData): SummaryData["stats"] => {
  const raw: Record<string, unknown> = isPlainObj(s.stats) ? s.stats : {};
  const counts: Record<string, number> = Object.fromEntries(COUNTED.map((k) => [k, clampNum(raw[k])]));
  const total = clampNum(raw.total, COUNTED.reduce((n, k) => n + counts[k], 0));
  return { ...raw, ...counts, total } as SummaryData["stats"];
};

const urlSuffix = (reportDir: string, summaryFile: string): string => {
  const dir = p.dirname(summaryFile);
  for (const [base, target] of [
    [p.normalize(reportDir), p.normalize(dir)],
    [p.resolve(reportDir), p.resolve(dir)],
  ]) {
    if (target === base) return "";
    if (target.startsWith(`${base}${p.sep}`)) return toUrlPath(p.relative(base, target));
  }
  return p.normalize(dir) === "." ? "" : toUrlPath(p.normalize(dir));
};

const makeKey = (reportDir: string, file: string): string => {
  const rDir = p.resolve(reportDir);
  const rFile = p.resolve(file);
  return rFile.startsWith(`${rDir}${p.sep}`)
    ? toUrlPath(p.relative(rDir, rFile))
    : toUrlPath(p.normalize(file));
};

const pickHref = (reportDir: string, file: string, inputHref?: string, summaryHref?: string): string | undefined => {
  if (!inputHref) return summaryHref;
  const dir = p.dirname(file);
  if (!existsSync(p.posix.join(dir, "index.html"))) return inputHref;
  const sfx = urlSuffix(reportDir, file);
  return sfx ? `${inputHref.replace(/\/$/, "")}/${sfx}` : inputHref;
};

const buildSummary = async (file: string, reportDir: string, inputHref?: string): Promise<ProcessedSummary> => {
  const raw = JSON.parse(await fsp.readFile(file, "utf-8")) as SummaryData;
  return {
    ...raw,
    href: undefined,
    name: pickName(raw),
    stats: clampStats(raw),
    status: isKnownStatus(raw.status) ? raw.status : "passed",
    duration: clampNum(raw.duration),
    summaryId: makeKey(reportDir, file),
    remoteHref: pickHref(reportDir, file, inputHref, raw.remoteHref),
  } as ProcessedSummary;
};

// ─── check runs ───────────────────────────────────────────────────────────────

const collectRuns = (summaries: ProcessedSummary[]): CheckRun[] => {
  const map = new Map<string, CheckRun>();
  for (const s of summaries) {
    for (const chk of s.checks ?? []) {
      const id = chk.id?.trim() ?? "";
      const v = verdict(chk.status);
      const run = map.get(id) ?? { name: chk.name, verdict: v, sources: [] };
      if (run.verdict !== "failure" && v === "failure") run.verdict = "failure";
      run.sources.push({ href: s.remoteHref, status: chk.status, id: s.summaryId, label: s.name });
      map.set(id, run);
    }
  }
  return [...map.values()];
};

// ─── pr context ───────────────────────────────────────────────────────────────

const parsePrContext = (
  event: string,
  prNum: string,
  headShaInput: string,
  pr: { number?: number; head?: { sha?: string } } | undefined,
  sha: string,
): { headSha: string; prNumber?: number; isPr: boolean } => {
  const isPrEvent = event === "pull_request";
  const prNumber = isPrEvent ? pr?.number : parseUint(prNum);
  const headSha = isPrEvent ? (pr?.head?.sha ?? sha) : (blankToUndef(headShaInput) ?? sha);
  return { headSha, prNumber, isPr: prNumber !== undefined };
};

// ─── debug logging ────────────────────────────────────────────────────────────

const dumpDiag = (ctx: {
  event: string;
  headSha?: string;
  isPr: boolean;
  prNumber?: number;
  gateFile: string;
  gateExists: boolean;
  gateError?: unknown;
  artifactCount: number;
  href?: string;
  reportDir: string;
  runs: CheckRun[];
  envNames: string[];
  foundFiles: string[];
  summaries: ProcessedSummary[];
}): void => {
  const totalChecks = ctx.summaries.reduce((n, s) => n + (s.checks?.length ?? 0), 0);
  const withChecks = ctx.summaries.filter((s) => (s.checks?.length ?? 0) > 0).length;

  core.info("[debug] --- action runtime diagnostics ---");
  core.info(`[debug] event trigger = ${ctx.event || "unknown"}`);
  core.info(`[debug] pull-request mode: ${ctx.isPr}`);
  core.info(`[debug] PR number resolved: ${ctx.prNumber ?? "unknown"}`);
  core.info(`[debug] head commit SHA: ${ctx.headSha ?? "unknown"}`);
  core.info(`[debug] report directory in use: ${ctx.reportDir}`);
  core.info(`[debug] remote href configured: ${ctx.href ?? "not provided"}`);
  core.info(`[debug] summary files discovered: ${ctx.foundFiles.length}`);
  core.info(`[debug] parsed summary entries: ${ctx.summaries.length}`);
  core.info(`[debug] summaries carrying checks: ${withChecks}`);
  core.info(`[debug] total checks across summaries: ${totalChecks}`);
  core.info(`[debug] deduped check items: ${ctx.runs.length}`);
  core.info(`[debug] deduped check names: ${ctx.runs.map((r) => r.name).join(", ") || "none"}`);
  core.info(`[debug] quality-gate file path: ${ctx.gateFile}`);
  core.info(`[debug] quality-gate file present: ${ctx.gateExists}`);
  core.info(`[debug] summary environments seen: ${ctx.envNames.join(", ") || "none"}`);
  core.info(`[debug] artifact count: ${ctx.artifactCount}`);
  if (ctx.gateError) core.info(`[debug] quality-gate parse failure: ${String(ctx.gateError)}`);
  for (const s of ctx.summaries) {
    const names = (s.checks ?? []).map((c) => c.name).join(", ") || "none";
    core.info(
      `[debug] Summary "${s.summaryId}": name="${s.name ?? "unknown"}", checks=${s.checks?.length ?? 0}, checkNames=${names}, remoteHref=${s.remoteHref ?? "not provided"}`,
    );
  }
};

// ─── post pr comments ─────────────────────────────────────────────────────────

const handlePrComments = async (
  octokit: ReturnType<typeof mkOctokit>,
  owner: string,
  repo: string,
  prNumber: number,
  summaries: ProcessedSummary[],
  gateResults: GateResults | undefined,
  gateError: unknown,
  sections: ReturnType<typeof parseSections>,
  registry: TestRegistry | undefined,
  reportContext: ReturnType<typeof createReportContextFromData>,
  href: string | undefined,
  reportDir: string,
): Promise<void> => {
  const { data: existing } = await octokit.rest.issues.listComments({ owner, repo, issue_number: prNumber });
  const post = (marker: string, body: string) =>
    upsertComment({ octokit, owner, repo, issue_number: prNumber, existingComments: existing, marker, body });
  const prune = (prefix: string, keep?: Set<string>) =>
    pruneComments({ octokit, owner, repo, existingComments: existing, prefix, keepMarkers: keep });

  const gateComment = await buildGateComment(gateResults, {
    remoteHref: href, reportDir, summaries, testResultRegistry: registry,
  });

  if (gateComment) {
    await post(GATE_MARKER, gateComment);
  } else if (!gateError) {
    await prune(GATE_MARKER);
  }

  if (!summaries.length) {
    core.info("No Allure summaries available to publish");
    return;
  }

  await post("<!-- allure-report-summary -->", renderReportSummaryMarkdown(reportContext));

  const sectionBlocks = buildSectionComments(summaries, sections, { testResultRegistry: registry });
  await Promise.all(sectionBlocks.map((b) => post(b.marker, b.body)));
  await prune(SECTION_PREFIX, new Set(sectionBlocks.map((b) => b.marker)));
};

// ─── main ─────────────────────────────────────────────────────────────────────

const run = async (): Promise<void> => {
  await validateSubscription();

  const token = ghInput("github-token");
  const ctx = ghContext();

  if (!token) {
    core.error("github-token input is empty — aborting");
    return;
  }

  const { eventName, repo, payload, sha } = ctx;
  const { headSha, prNumber, isPr } = parsePrContext(
    eventName,
    ghInput("pr-number"),
    ghInput("head-sha"),
    payload?.pull_request,
    sha,
  );

  const reportDir = ghInput("report-directory") || p.posix.join(process.cwd(), "allure-report");
  const href = ghInput("remote-href") || undefined;
  const sections = parseSections(ghInput("sections"));
  const dbg = debugEnabled(ghInput("debug"));

  const gateFile = p.posix.join(reportDir, "quality-gate.json");
  const gateExists = existsSync(gateFile);

  const foundFiles = await fg([p.posix.join(reportDir, "**", "summary.json")], { onlyFiles: true });
  const summaries = await Promise.all(foundFiles.map((f) => buildSummary(f, reportDir, href)));
  const runs = collectRuns(summaries);

  let gateResults: GateResults | undefined;
  let gateError: unknown;
  if (gateExists) {
    try { gateResults = parseGate(await fsp.readFile(gateFile, "utf-8")); }
    catch (e) { gateError = e; }
  }

  const gateHasFailed = isGateFailed(gateResults);
  const onFileError = dbg ? (msg: string) => core.info(`[debug] ${msg}`) : undefined;

  let registry: TestRegistry | undefined;
  let artifacts: Artifact[] = [];
  if (isPr) {
    registry = sections.length || gateHasFailed || summaries.length
      ? await loadRegistry(p.posix.join(reportDir, "test-results.json"), { onError: onFileError })
      : undefined;
    artifacts = summaries.length
      ? await loadArtifacts(p.posix.join(reportDir, "artifacts.json"), { onError: onFileError })
      : [];
  }

  const reportCtx = createReportContextFromData({
    artifacts,
    qualityGate: gateResults,
    reports: summaries.map((s) => ({
      ...s,
      newTests: s.newTests?.map((t) => (typeof t === "string" ? t : t.id)),
      flakyTests: s.flakyTests?.map((t) => (typeof t === "string" ? t : t.id)),
      retryTests: s.retryTests?.map((t) => (typeof t === "string" ? t : t.id)),
    })),
    testResults: registry,
  });

  if (dbg) {
    dumpDiag({
      event: eventName, headSha, isPr, prNumber, gateFile, gateExists, gateError,
      artifactCount: artifacts.length, href, reportDir, runs,
      envNames: reportCtx.environments.map((e) => e.name),
      foundFiles, summaries,
    });
  }

  const octokit = mkOctokit(token);

  if (gateResults) {
    core.info("Processing Allure quality-gate outcome");
    await octokit.rest.checks.create({
      owner: repo.owner, repo: repo.repo, name: "Allure Quality Gate",
      head_sha: headSha, status: "completed",
      conclusion: gateHasFailed ? "failure" : "success",
      output: gateHasFailed ? { title: "Quality Gate", summary: gateResultsText(gateResults) } : undefined,
    });
  }

  await Promise.all(
    runs.map(async (run) => {
      if (dbg) core.info(`[debug] queueing check for: "${run.name}" with conclusion "${run.verdict}" from ${run.sources.length} source(s)`);
      const res = await octokit.rest.checks.create({
        owner: repo.owner, repo: repo.repo,
        name: `Allure external check: ${run.name}`,
        head_sha: headSha, status: "completed", conclusion: run.verdict,
      });
      if (dbg) core.info(`[debug] check queued: "${run.name}": id=${res?.data?.id ?? "unknown"}, htmlUrl=${res?.data?.html_url ?? "not provided"}`);
    }),
  );

  if (prNumber === undefined) {
    core.info("No pull-request context — comment publication skipped");
    return;
  }

  await handlePrComments(
    octokit, repo.owner, repo.repo, prNumber,
    summaries, gateResults, gateError, sections, registry, reportCtx, href, reportDir,
  );
};

if (require.main === module) run();

export { run };
