import type { PluginSummary, QualityGateValidationResult, TestResultSummary } from "@allurereport/plugin-api";

export type ReportArtifact = {
  name: string;
  path: string;
};

export type GateResults =
  | QualityGateValidationResult[]
  | Record<string, QualityGateValidationResult[]>;

export type TestRegistry = {
  byId: Record<string, TestResultSummary>;
};

export type GateTestResult = TestResultSummary & {
  environment?: string;
  remoteHref?: string;
};

export type TestRef = string | TestResultSummary;

export type LinkedTestResult = TestResultSummary & {
  remoteHref?: string;
};

export type GateCommentOpts = {
  reportDir: string;
  remoteHref?: string;
  summaries?: CompatiblePluginSummary[];
  testResultRegistry?: TestRegistry;
  maxCommentBodyLength?: number;
};

export type CompatiblePluginSummary = Omit<PluginSummary, "newTests" | "flakyTests" | "retryTests"> & {
  newTests?: TestRef[];
  flakyTests?: TestRef[];
  retryTests?: TestRef[];
};

export const SUMMARY_SECTIONS = ["new", "flaky", "retry"] as const;

export type SummarySection = (typeof SUMMARY_SECTIONS)[number];

export type ActionSummary = CompatiblePluginSummary & {
  summaryId: string;
};
