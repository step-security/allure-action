import type { PluginSummary, QualityGateValidationResult, TestResultSummary } from "@allurereport/plugin-api";

export type Artifact = {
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
  summaries?: SummaryBlob[];
  testResultRegistry?: TestRegistry;
  maxCommentBodyLength?: number;
};

export type SummaryBlob = Omit<PluginSummary, "newTests" | "flakyTests" | "retryTests"> & {
  newTests?: TestRef[];
  flakyTests?: TestRef[];
  retryTests?: TestRef[];
};

export const KNOWN_SECTIONS = ["new", "flaky", "retry"] as const;

export type SectionKey = (typeof KNOWN_SECTIONS)[number];

export type ProcessedSummary = SummaryBlob & {
  summaryId: string;
};
