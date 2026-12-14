import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  appendLifecycleEvent,
  blendedPrice,
  canonicalJson,
  compareText,
  computeRunSpecDigest,
  jsonValueSchema,
  lifecycleDetail,
  type JsonValue,
  type LifecycleEvent,
  type ModelPricing,
  type Store,
} from "@rightmodeler/core";
import type { FamilyVerdict, GateResult } from "@rightmodeler/kernel";

import { sameVendorGrading } from "../protocol.js";

import { renderCodeContext, type CodeContext } from "../code-graph/index.js";
import type {
  CapturedConventions,
  FamilyBlastRadius,
} from "../enrich/index.js";
import {
  type GithubClient,
  GithubHttpError,
  type GithubPullRequest,
} from "../github/index.js";
import {
  optionalFile,
  optionalRef,
  restoreBranch,
} from "../github/branch-ops.js";
import {
  escapeCell,
  formatDeltaPct,
  formatLatencyMs,
  formatUsdPerCase,
  percent,
} from "../report/format.js";
import { buildSwapDiff, type SwapDiffFile, type SwapRequest } from "./diff.js";
import { lintSwapDiff, type DiffViolation } from "./difflint.js";
import { formatWithHostFormatter, type FormatterBlocker } from "./format.js";
import {
  createAppliedRemediationLifecycleEvent,
  createRemediationLifecycleEvent,
  isRepositoryRevision,
  readRemediationLifecycleEvents,
  remediationFromLifecycleDetail,
  type FileDigestMap,
  type RemediationLifecycleEvent,
} from "./remediation.js";

const execFileAsync = promisify(execFile);
const projectId = "project";
const reviewerLimit = 5;
const codeContextFindingsPerKind = 5;
const githubBodyLimit = 65_536;

export type ApplyCascadeStatus =
  "confirmed" | "not-required" | "blocked" | "isolated" | "inconclusive";

export interface ApplyCap {
  readonly name: string;
  readonly value: number | string;
}

export interface ApplyVerdict {
  readonly verdict: FamilyVerdict;
  readonly releaseGates: readonly GateResult[];
  readonly cascadeStatus: ApplyCascadeStatus;
  // Why cascade confirmation did not clear the family, as the run recorded it.
  readonly cascadeBlocker?: string;
  readonly evidence: {
    readonly revision: string;
    readonly corpusVersionId: string;
  };
  readonly swaps: readonly SwapRequest[];
  readonly blastRadius: FamilyBlastRadius;
  readonly caps: readonly ApplyCap[];
  readonly receipts: {
    readonly winnerCostPerCaseUsd: number | null;
    readonly incumbentCostPerCaseUsd: number | null;
    readonly costDeltaPct: number | null;
    readonly winnerLatencyP50Ms: number | null;
  };
  readonly planRoute?: string;
  // Present only when a judge from the same vendor graded the winner.
  readonly sameVendorJudge?: readonly ("candidate" | "recorded")[];
  readonly listPrices: ApplyListPrices;
}

// Blended list prices in USD per token, as data. Apply decides from these
// whether a swap costs more and never trusts a stored report-only label.
export interface ApplyListPrices {
  readonly candidateId: string | null;
  readonly candidate: number | null;
  readonly callSites: readonly {
    readonly stepId: string;
    readonly recorded: number | null;
  }[];
}

export function applyListPrices(
  candidateId: string | null,
  candidatePricing: ModelPricing | null,
  callSites: readonly {
    readonly stepId: string;
    readonly recordedPricing: ModelPricing | null;
  }[],
): ApplyListPrices {
  return {
    candidateId,
    candidate: blendedPrice({ pricing: candidatePricing }),
    callSites: callSites.map(({ stepId, recordedPricing }) => ({
      stepId,
      recorded: blendedPrice({ pricing: recordedPricing }),
    })),
  };
}

export function usdPerMillion(pricePerToken: number): number {
  return Number((pricePerToken * 1e6).toPrecision(12));
}

// The candidate price against the cheapest recorded price it exceeds, or
// undefined when it costs more at no call site with a known price.
export function pricierThanRecorded(prices: ApplyListPrices):
  | {
      readonly candidateUsdPerMillion: number;
      readonly recordedUsdPerMillion: number;
    }
  | undefined {
  const candidate = prices.candidate;
  if (candidate === null) return undefined;
  const exceeded = prices.callSites.flatMap(({ recorded }) =>
    recorded !== null && candidate > recorded ? [recorded] : [],
  );
  if (exceeded.length === 0) return undefined;
  return {
    candidateUsdPerMillion: usdPerMillion(candidate),
    recordedUsdPerMillion: usdPerMillion(Math.min(...exceeded)),
  };
}

// Splits the recommended, cascade-clear families by list price. Only
// `selected` may reach a pull request: a family whose candidate costs more at
// any call site with a known recorded price is report only, and one whose
// candidate price is unknown, or that has no known recorded price at all,
// cannot show that it does not cost more. A call site without a recorded
// price does not block a swap the other call sites price, as in 0.6.5.
export function applicableVerdicts(verdicts: readonly ApplyVerdict[]): {
  readonly selected: ApplyVerdict[];
  readonly reportOnly: ApplyVerdict[];
  readonly unknownPrice: ApplyVerdict[];
} {
  const selected: ApplyVerdict[] = [];
  const reportOnly: ApplyVerdict[] = [];
  const unknownPrice: ApplyVerdict[] = [];
  const recommended = verdicts
    .filter(
      ({ verdict, cascadeStatus }) =>
        verdict.decision === "recommend" &&
        (cascadeStatus === "confirmed" || cascadeStatus === "not-required"),
    )
    .sort((left, right) =>
      compareText(left.verdict.familyId, right.verdict.familyId),
    );
  for (const applyVerdict of recommended) {
    const { listPrices, swaps } = applyVerdict;
    const priced = new Map(
      listPrices.callSites.map(({ stepId, recorded }) => [stepId, recorded]),
    );
    if (pricierThanRecorded(listPrices) !== undefined) {
      reportOnly.push(applyVerdict);
    } else if (
      listPrices.candidate === null ||
      listPrices.callSites.every(({ recorded }) => recorded === null) ||
      swaps.some(
        ({ stepRecord, toModel }) =>
          toModel !== listPrices.candidateId || !priced.has(stepRecord.stepId),
      )
    ) {
      unknownPrice.push(applyVerdict);
    } else {
      selected.push(applyVerdict);
    }
  }
  return { selected, reportOnly, unknownPrice };
}

export type ApplyRefusalCode =
  | "no_confirmed_recommendation"
  | "candidate_price_unknown"
  | "candidate_costs_more"
  | "release_gate_failed"
  | "inconsistent_evidence"
  | "previously_rejected"
  | "previously_rolled_back"
  | "stale_evidence"
  | "detached_head"
  | "dirty_worktree"
  | "stale_location"
  | "model_outside_call"
  | "model_id_not_catalog_form"
  | "shared_call_site"
  | "ambiguous_call_site"
  | "diff_lint_failed"
  | "formatter_blocked"
  | "host_conventions_unreadable"
  | "invalid_repository_revision"
  | "apply_branch_unowned"
  | "apply_branch_scope_mismatch"
  | "apply_resume_state_mismatch"
  | "apply_restore_failed";

const caseIdPattern = /^[0-9a-f]{64}$/;

export interface ApplyRefusal {
  readonly code: ApplyRefusalCode;
  readonly message: string;
  readonly detail: JsonValue;
}

// An earlier draft of rightmodeler's for the same families: a dry run says what it would
// do (close a draft, comment on one a person marked ready), a real run what it did.
interface UnconfirmedFamily {
  readonly familyId: string;
  readonly blocker: string;
}

interface SupersededPullRequest {
  readonly prNumber: number;
  readonly action: "close" | "comment" | "closed" | "commented";
}

export type ApplyResult =
  | {
      readonly status: "refused";
      readonly reasons: readonly ApplyRefusal[];
    }
  | {
      readonly status: "dry_run";
      readonly runSpecDigest: string;
      readonly branch: string;
      readonly title: string;
      readonly body: string;
      readonly files: readonly string[];
      readonly reviewers: readonly string[];
      readonly teamReviewers: readonly string[];
      readonly reportOnlyFamilies: readonly string[];
      readonly sameVendorJudgeFamilies?: readonly string[];
      readonly unconfirmedFamilies?: readonly UnconfirmedFamily[];
      readonly supersededPullRequests?: readonly SupersededPullRequest[];
    }
  | {
      readonly status: "existing" | "applied";
      readonly runSpecDigest: string;
      readonly prNumber: number;
      readonly branch: string;
      readonly title: string;
      readonly reviewers: readonly string[];
      readonly teamReviewers: readonly string[];
      readonly reportOnlyFamilies: readonly string[];
      readonly sameVendorJudgeFamilies?: readonly string[];
      readonly unconfirmedFamilies?: readonly UnconfirmedFamily[];
      readonly supersededPullRequests?: readonly SupersededPullRequest[];
    };

interface ReviewerSet {
  readonly reviewers: readonly string[];
  readonly teamReviewers: readonly string[];
}

interface ReviewIdentity {
  readonly kind: "user" | "team";
  readonly value: string;
}

interface ApplyBranchUpdate {
  readonly file: SwapDiffFile;
  readonly sha: string;
}

class ApplyServiceError extends Error {
  readonly code: ApplyRefusalCode;
  readonly detail: JsonValue;

  constructor(code: ApplyRefusalCode, message: string, detail: unknown = null) {
    super(message);
    this.name = "ApplyServiceError";
    this.code = code;
    this.detail = jsonValueSchema.parse(detail);
  }
}

function refusal(
  code: ApplyRefusalCode,
  message: string,
  detail: unknown = null,
): ApplyResult {
  return {
    status: "refused",
    reasons: [{ code, message, detail: jsonValueSchema.parse(detail) }],
  };
}

function lintFiles(files: readonly SwapDiffFile[]) {
  return files.map((file) => ({
    path: file.path,
    before: file.before,
    after: file.after,
    replacements: file.hunks.flatMap(({ replacements }) => replacements),
  }));
}

function sortedSwapSet(verdicts: readonly ApplyVerdict[]): JsonValue {
  return verdicts
    .flatMap(({ verdict, swaps }) =>
      swaps.map(({ stepRecord, fromModel, toModel }) => ({
        familyId: verdict.familyId,
        stepId: stepRecord.stepId,
        path: stepRecord.callSite.path,
        fromModel,
        toModel,
      })),
    )
    .sort(
      (left, right) =>
        compareText(left.familyId, right.familyId) ||
        compareText(left.path, right.path) ||
        compareText(left.stepId, right.stepId) ||
        compareText(left.fromModel, right.fromModel) ||
        compareText(left.toModel, right.toModel),
    );
}

function branchPart(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized === "" ? "models" : normalized;
}

function branchName(
  conventions: CapturedConventions,
  familyIds: readonly string[],
  runSpecDigest: string,
): string {
  const prefix = conventions.branchPrefix ?? "rightmodeler/";
  return `${prefix}swap-${branchPart(familyIds[0] ?? "models")}-${runSpecDigest.slice(0, 8)}`;
}

function changeTitle(
  conventions: CapturedConventions,
  familyIds: readonly string[],
): string {
  const families = familyIds.join(", ");
  return conventions.commitConvention.style === "conventional"
    ? `perf(models): swap ${families}`
    : `Swap ${families} models`;
}

interface EvidenceRow {
  readonly family: string;
  readonly decision: string;
  readonly evaluatorKinds: string;
  readonly cascade: string;
  readonly worstCaseBound: string;
  readonly from: string;
  readonly to: string;
  readonly incumbentCostPerCase: string;
  readonly winnerCostPerCase: string;
  readonly delta: string;
  readonly p50Latency: string;
  readonly caps: string;
  readonly caseIds: string;
}

const evidenceColumns = [
  ["Family", "family"],
  ["Decision", "decision"],
  ["Evaluator kinds", "evaluatorKinds"],
  ["Cascade", "cascade"],
  ["Worst-case bound", "worstCaseBound"],
  ["From", "from"],
  ["To", "to"],
  ["Incumbent $/case", "incumbentCostPerCase"],
  ["Winner $/case", "winnerCostPerCase"],
  ["Delta", "delta"],
  ["p50 latency", "p50Latency"],
  ["Caps", "caps"],
  ["Case IDs", "caseIds"],
] as const satisfies readonly (readonly [string, keyof EvidenceRow])[];

function evidenceRow({
  verdict,
  cascadeStatus,
  caps,
  swaps,
  receipts,
}: ApplyVerdict): EvidenceRow {
  const evaluators = verdict.evaluatorKinds
    .map(({ evaluatorKind }) => evaluatorKind)
    .join(", ");
  const renderedCaps = caps
    .map(({ name, value }) => `${name}: ${value}`)
    .join("; ");
  const caseIds = verdict.caseIds.filter((caseId) =>
    caseIdPattern.test(caseId),
  );
  const renderedCaseIds = caseIds.slice(0, 5).map((caseId) => `\`${caseId}\``);
  if (caseIds.length > 5) {
    renderedCaseIds.push(`and ${caseIds.length - 5} more`);
  }
  const invalidCaseIds = verdict.caseIds.length - caseIds.length;
  if (invalidCaseIds > 0) {
    renderedCaseIds.push(
      `${invalidCaseIds} invalid case ID${invalidCaseIds === 1 ? "" : "s"} omitted`,
    );
  }
  // Call sites of one family can record different models: name each, with its count.
  const fromCounts = new Map<string, number>();
  for (const { fromModel } of swaps) {
    fromCounts.set(fromModel, (fromCounts.get(fromModel) ?? 0) + 1);
  }
  const from = [...fromCounts]
    .sort(([left], [right]) => compareText(left, right))
    .map(([model, count]) =>
      fromCounts.size === 1
        ? `\`${escapeCell(model)}\``
        : `\`${escapeCell(model)}\` (${count})`,
    )
    .join(", ");
  return {
    family: escapeCell(verdict.familyId),
    decision: verdict.decision,
    evaluatorKinds: escapeCell(evaluators),
    cascade: cascadeStatus,
    worstCaseBound: percent(verdict.worstCaseBound),
    from,
    to: `\`${escapeCell(swaps[0]!.toModel)}\``,
    incumbentCostPerCase: formatUsdPerCase(receipts.incumbentCostPerCaseUsd),
    winnerCostPerCase: formatUsdPerCase(receipts.winnerCostPerCaseUsd),
    delta: formatDeltaPct(receipts.costDeltaPct),
    p50Latency: formatLatencyMs(receipts.winnerLatencyP50Ms),
    caps: escapeCell(renderedCaps || "none"),
    caseIds: renderedCaseIds.join(", "),
  };
}

function pullRequestCodeContext(
  codeContext: CodeContext,
  verdicts: readonly ApplyVerdict[],
): string {
  if (codeContext.status === "unavailable") {
    return renderCodeContext(codeContext).join("\n");
  }
  const stepIds = new Set(
    verdicts.flatMap(({ swaps }) =>
      swaps.map(({ stepRecord }) => stepRecord.stepId),
    ),
  );
  let cut = false;
  const callSites = codeContext.callSites
    .filter(({ stepId }) => stepIds.has(stepId))
    .map((callSite) => {
      const shown = new Map<string, number>();
      const findings = callSite.findings.filter(({ kind }) => {
        const count = (shown.get(kind) ?? 0) + 1;
        shown.set(kind, count);
        if (count > codeContextFindingsPerKind) cut = true;
        return count <= codeContextFindingsPerKind;
      });
      return { ...callSite, findings };
    });
  const lines = renderCodeContext({
    ...codeContext,
    callSites,
    unconfirmedImports: [],
  });
  if (cut) {
    lines.push(
      "",
      "At most five findings of each kind are shown per call site. Run `rightmodeler report --code-graph <path>` for the full list.",
    );
  }
  return lines.join("\n");
}

const planRouteLabels: Readonly<Record<string, string>> = {
  "claude-login":
    "Measured through the claude CLI signed in to a Claude plan, not the Anthropic API: the CLI added its own instructions to each call and could not set temperature or an output limit. Run `rightmodeler docs model-routes` for details.",
  "codex-login":
    "Measured through the codex CLI on a ChatGPT plan, not the OpenAI API: Codex added its own instructions, could not set temperature or an output limit, does not report which model answered, and can take a tool step its output does not show. Run `rightmodeler docs model-routes` for details.",
};

function evidenceBody(
  conventions: CapturedConventions,
  verdicts: readonly ApplyVerdict[],
  codeContext?: CodeContext,
): string {
  const evidence = verdicts[0]!.evidence;
  const table = [
    "## Rightmodeler evidence",
    "",
    `Revision: \`${evidence.revision}\``,
    `Corpus version: \`${evidence.corpusVersionId}\``,
    "",
    `| ${evidenceColumns.map(([heading]) => heading).join(" | ")} |`,
    `| ${evidenceColumns.map(() => "---").join(" | ")} |`,
    ...verdicts.map((entry) => {
      const row = evidenceRow(entry);
      return `| ${evidenceColumns.map(([, field]) => row[field]).join(" | ")} |`;
    }),
    "",
    "Costs are dollars per replayed case. `n/a` means the number is not in the store: the replayed case carries no recorded token usage, the catalog publishes no price for the incumbent model, or no attempt recorded a duration.",
    "Case IDs are SHA-256 digests of the replayed case, not file paths.",
    ...[
      ...new Set(
        verdicts.flatMap(({ planRoute }) =>
          planRoute === undefined ? [] : [planRoute],
        ),
      ),
    ]
      .sort()
      .map((planRoute) => planRouteLabels[planRoute]),
    ...verdicts.flatMap(({ verdict, sameVendorJudge }) =>
      sameVendorJudge === undefined
        ? []
        : [
            `${verdict.familyId}: ${sameVendorGrading(sameVendorJudge)}. That judge is never one of the two models compared. Run \`rightmodeler docs model-routes\` for details.`,
          ],
    ),
    "",
  ].join("\n");
  const template = conventions.prTemplate?.trimEnd();
  const body =
    template === undefined || template === null || template === ""
      ? table
      : `${template}\n\n${table}`;
  if (codeContext === undefined) return body;
  const withContext = `${body}\n${pullRequestCodeContext(codeContext, verdicts)}\n`;
  return withContext.length <= githubBodyLimit
    ? withContext
    : `${body}\n## Code context (Graphify)\n\nOmitted: the section would push this pull request body past GitHub's 65,536-character limit. Run \`rightmodeler report --code-graph <path>\` to read it.\n`;
}

async function reviewersFor(
  githubClient: GithubClient,
  owner: string,
  repo: string,
  verdicts: readonly ApplyVerdict[],
): Promise<ReviewerSet & { readonly unresolvedOwners: number }> {
  const owners = [
    ...new Map(
      verdicts
        .flatMap(({ blastRadius }) => blastRadius.owners)
        .map((rankedOwner) => [rankedOwner.handle, rankedOwner] as const),
    ).values(),
  ].sort((left, right) => compareText(left.handle, right.handle));
  const selected: ReviewIdentity[] = [];
  let unresolvedOwners = 0;
  for (const { handle, source } of owners) {
    if (handle.startsWith("@")) {
      const identity = handle.slice(1);
      const slash = identity.indexOf("/");
      selected.push(
        slash === -1
          ? { kind: "user", value: identity }
          : { kind: "team", value: identity.slice(slash + 1) },
      );
      continue;
    }
    const noreply =
      /^(?:\d+\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/.exec(handle);
    if (noreply !== null) {
      selected.push({ kind: "user", value: noreply[1]! });
      continue;
    }
    if (source === "blame") {
      const login = await githubClient.findCommitAuthorLogin({
        owner,
        repo,
        email: handle,
      });
      if (login !== null) {
        selected.push({ kind: "user", value: login });
        continue;
      }
    }
    unresolvedOwners += 1;
  }
  const unique = [
    ...new Map(
      selected.map((reviewer) => [
        `${reviewer.kind}:${reviewer.value.toLowerCase()}`,
        reviewer,
      ]),
    ).values(),
  ];
  return {
    reviewers: unique
      .flatMap(({ kind, value }) => (kind === "user" ? [value] : []))
      .slice(0, reviewerLimit),
    teamReviewers: unique
      .flatMap(({ kind, value }) => (kind === "team" ? [value] : []))
      .slice(0, reviewerLimit),
    unresolvedOwners,
  };
}

async function gitOutput(repoDir: string, args: readonly string[]) {
  const { stdout } = await execFileAsync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
  });
  return stdout.trim();
}

async function dirtySwapPaths(
  repoDir: string,
  paths: readonly string[],
): Promise<string[]> {
  const dirty: string[] = [];
  for (const path of paths) {
    try {
      await execFileAsync(
        "git",
        ["-C", repoDir, "diff", "--quiet", "HEAD", "--", path],
        { encoding: "utf8" },
      );
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === 1
      ) {
        dirty.push(path);
        continue;
      }
      throw error;
    }
  }
  return dirty;
}

function committedBlobSha(repoDir: string, path: string): Promise<string> {
  return gitOutput(repoDir, ["rev-parse", `HEAD:./${path}`]);
}

// The pull request edits the committed file, not the working copy: a checkout with
// core.autocrlf=true holds CRLF copies of LF files, and the change must touch only the
// model id.
async function committedText(repoDir: string, path: string): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-C", repoDir, "cat-file", "blob", `HEAD:./${path}`],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return stdout;
}

async function resumedApplyUpdates({
  githubClient,
  owner,
  repo,
  branchSha,
  files,
}: {
  readonly githubClient: GithubClient;
  readonly owner: string;
  readonly repo: string;
  readonly branchSha: string;
  readonly files: readonly SwapDiffFile[];
}): Promise<ApplyBranchUpdate[]> {
  const updates: ApplyBranchUpdate[] = [];
  for (const file of files) {
    const current = await optionalFile(githubClient, {
      owner,
      repo,
      path: file.path,
      ref: branchSha,
    });
    if (current?.content === file.after) continue;
    if (current?.content !== file.before) {
      throw new ApplyServiceError(
        "apply_resume_state_mismatch",
        `Existing apply branch has an unrecognized touched-file state: ${file.path}`,
        { path: file.path },
      );
    }
    updates.push({ file, sha: current.sha });
  }
  return updates;
}

async function assertApplyBranchScope({
  githubClient,
  owner,
  repo,
  base,
  head,
  files,
}: {
  readonly githubClient: GithubClient;
  readonly owner: string;
  readonly repo: string;
  readonly base: string;
  readonly head: string;
  readonly files: readonly SwapDiffFile[];
}): Promise<void> {
  const allowed = new Set(files.map(({ path }) => path));
  const comparison = await githubClient.compareCommits({
    owner,
    repo,
    base,
    head,
  });
  const unexpected = comparison.files
    .map(({ filename }) => filename)
    .filter((path) => !allowed.has(path));
  if (unexpected.length > 0) {
    throw new ApplyServiceError(
      "apply_branch_scope_mismatch",
      `Existing apply branch changed files outside its declared scope: ${unexpected.join(", ")}`,
      { paths: unexpected },
    );
  }
}

function applyStartMismatch(
  started: LifecycleEvent,
  remediation: RemediationLifecycleEvent,
): ApplyResult | null {
  let recorded: RemediationLifecycleEvent;
  try {
    recorded = remediationFromLifecycleDetail(started.detail);
  } catch (error) {
    return refusal(
      "apply_resume_state_mismatch",
      "The recorded apply start has malformed remediation evidence.",
      { message: error instanceof Error ? error.message : String(error) },
    );
  }
  if (
    recorded.evidence_id !== remediation.evidence_id ||
    recorded.repository_revision !== remediation.repository_revision ||
    canonicalJson(recorded.affected_files) !==
      canonicalJson(remediation.affected_files) ||
    canonicalJson(recorded.pre_apply_digests) !==
      canonicalJson(remediation.pre_apply_digests)
  ) {
    return refusal(
      "apply_resume_state_mismatch",
      "The recorded pre-apply state does not match the resumed remediation.",
      { eventId: started.eventId },
    );
  }
  return null;
}

async function staleDigestPaths(
  repoDir: string,
  swaps: readonly SwapRequest[],
): Promise<string[]> {
  const expectedByPath = new Map<string, Set<string>>();
  for (const { stepRecord } of swaps) {
    const path = stepRecord.callSite.path;
    const expected = expectedByPath.get(path) ?? new Set<string>();
    expected.add(stepRecord.contentHash);
    expectedByPath.set(path, expected);
  }

  const stale: string[] = [];
  for (const [path, expected] of [...expectedByPath].sort(([left], [right]) =>
    compareText(left, right),
  )) {
    try {
      const content = (await readFile(join(repoDir, path), "utf8")).replaceAll(
        "\r\n",
        "\n",
      );
      const actual = createHash("sha256").update(content).digest("hex");
      if (expected.size !== 1 || !expected.has(actual)) stale.push(path);
    } catch {
      stale.push(path);
    }
  }
  return stale;
}

function recordedReviewers(
  events: readonly LifecycleEvent[],
  prNumber: number,
): ReviewerSet | null {
  const requested = [...events]
    .reverse()
    .find(
      (event) =>
        event.kind === "review_requested" && event.prNumber === prNumber,
    );
  const detail = requested === undefined ? undefined : requested.detail;
  if (
    typeof detail !== "object" ||
    detail === null ||
    Array.isArray(detail) ||
    !Array.isArray(detail.reviewers) ||
    !detail.reviewers.every((reviewer) => typeof reviewer === "string") ||
    !Array.isArray(detail.teamReviewers) ||
    !detail.teamReviewers.every((reviewer) => typeof reviewer === "string")
  ) {
    return null;
  }
  return {
    reviewers: detail.reviewers,
    teamReviewers: detail.teamReviewers,
  };
}

interface SwapTriple {
  readonly familyId: string;
  readonly fromModel: string;
  readonly toModel: string;
}

function swapTriples(verdicts: readonly ApplyVerdict[]): SwapTriple[] {
  const triples = new Map<string, SwapTriple>();
  for (const { verdict, swaps } of verdicts) {
    for (const { fromModel, toModel } of swaps) {
      const triple = { familyId: verdict.familyId, fromModel, toModel };
      triples.set(canonicalJson(triple), triple);
    }
  }
  return [...triples.values()].sort(
    (left, right) =>
      compareText(left.familyId, right.familyId) ||
      compareText(left.fromModel, right.fromModel) ||
      compareText(left.toModel, right.toModel),
  );
}

// The same proposal whatever the commit: the swap set on the same corpus, without the
// revision and the call-site paths that the run spec digest carries.
function computeSwapKey(
  repository: string,
  corpusVersionId: string,
  triples: readonly SwapTriple[],
): string {
  return computeRunSpecDigest({
    repo: repository,
    corpusVersionId,
    swaps: triples.map((triple) => ({ ...triple })),
  });
}

function isApplyOpened(event: LifecycleEvent): boolean {
  return (
    event.kind === "pr_opened" &&
    event.prNumber !== null &&
    lifecycleDetail(event).operation !== "rollback"
  );
}

// A draft that a later run replaced is closed, not rejected by a person.
function isRejection(event: LifecycleEvent): boolean {
  return (
    event.kind === "pr_closed_rejected" &&
    lifecycleDetail(event).reason !== "superseded"
  );
}

function existingPullRequest(
  events: readonly LifecycleEvent[],
  runSpecDigest: string,
  swapKey: string,
):
  | {
      status: "existing";
      opened: LifecycleEvent;
      prNumber: number;
      branch?: string;
      title?: string;
    }
  | { status: "rejected"; prNumber: number; detail: JsonValue }
  | { status: "rolled_back"; prNumber: number; rollbackPrNumber: number }
  | null {
  // Facts written before the swap key match only by their digest.
  const opened = events.filter(
    (event) =>
      isApplyOpened(event) &&
      (event.runSpecDigest === runSpecDigest ||
        lifecycleDetail(event).swapKey === swapKey),
  );
  const prNumbers = new Set(opened.map(({ prNumber }) => prNumber));
  const terminal = [...events]
    .reverse()
    .find(
      (event) =>
        prNumbers.has(event.prNumber) &&
        (isRejection(event) || event.kind === "pr_merged"),
    );
  if (terminal?.prNumber !== null && terminal?.prNumber !== undefined) {
    if (terminal.kind === "pr_closed_rejected") {
      return {
        status: "rejected",
        prNumber: terminal.prNumber,
        detail: terminal.detail,
      };
    }
    const rollback = events.find(
      (event) =>
        event.kind === "pr_opened" &&
        event.prNumber !== null &&
        lifecycleDetail(event).operation === "rollback" &&
        lifecycleDetail(event).originalPrNumber === terminal.prNumber,
    );
    if (rollback?.prNumber !== null && rollback?.prNumber !== undefined) {
      return {
        status: "rolled_back",
        prNumber: terminal.prNumber,
        rollbackPrNumber: rollback.prNumber,
      };
    }
    const merged = opened.find(
      ({ prNumber }) => prNumber === terminal.prNumber,
    );
    const detail = merged === undefined ? undefined : lifecycleDetail(merged);
    if (
      merged === undefined ||
      typeof detail?.branch !== "string" ||
      typeof detail.title !== "string"
    ) {
      throw new Error(
        `Merged run ${terminal.runSpecDigest} has no complete pr_opened lifecycle fact`,
      );
    }
    return {
      status: "existing",
      opened: merged,
      prNumber: terminal.prNumber,
      branch: detail.branch,
      title: detail.title,
    };
  }
  const closed = new Set(
    events.flatMap(({ kind, prNumber }) =>
      kind === "pr_closed_rejected" ? [prNumber] : [],
    ),
  );
  const open = [...opened]
    .reverse()
    .find(({ prNumber }) => !closed.has(prNumber));
  if (open === undefined || open.prNumber === null) return null;
  const detail = lifecycleDetail(open);
  return {
    status: "existing",
    opened: open,
    prNumber: open.prNumber,
    ...(typeof detail.branch === "string" ? { branch: detail.branch } : {}),
    ...(typeof detail.title === "string" ? { title: detail.title } : {}),
  };
}

// Other pull requests rightmodeler opened for any of these families that no fact ends yet.
function supersededCandidates(
  events: readonly LifecycleEvent[],
  repository: string,
  familyIds: readonly string[],
  prNumber: number | null,
): LifecycleEvent[] {
  const ended = new Set(
    events.flatMap(({ kind, prNumber: number }) =>
      kind === "pr_closed_rejected" ||
      kind === "pr_merged" ||
      kind === "watch_ended"
        ? [number]
        : [],
    ),
  );
  const seen = new Set<number>();
  return events.filter((event) => {
    const number = event.prNumber;
    if (
      number === null ||
      !isApplyOpened(event) ||
      event.repo !== repository ||
      number === prNumber ||
      ended.has(number) ||
      seen.has(number) ||
      !event.familyIds.some((familyId) => familyIds.includes(familyId))
    ) {
      return false;
    }
    seen.add(number);
    return true;
  });
}

// Comments on each earlier draft and closes it, or only comments when a person marked
// it ready for review. With no new pull request (a dry run) it only says what it would do.
async function supersedeEarlierDrafts({
  githubClient,
  store,
  owner,
  repo,
  events,
  candidates,
  prNumber,
  dryRun,
  triples,
  warning,
}: {
  readonly githubClient: GithubClient;
  readonly store: Store;
  readonly owner: string;
  readonly repo: string;
  readonly events: readonly LifecycleEvent[];
  readonly candidates: readonly LifecycleEvent[];
  readonly prNumber: number | null;
  readonly dryRun: boolean;
  readonly triples: readonly SwapTriple[];
  readonly warning?: (code: string, message: string) => void;
}): Promise<SupersededPullRequest[]> {
  const replacement = prNumber === null ? "the new one" : `#${prNumber}`;
  const swaps = [
    ...new Set(
      triples.map(({ familyId, toModel }) => `${familyId} to \`${toModel}\``),
    ),
  ].join(", ");
  const superseded: SupersededPullRequest[] = [];
  for (const opened of candidates) {
    const earlier = opened.prNumber!;
    const pull = await githubClient.getPullRequest({
      owner,
      repo,
      pullNumber: earlier,
    });
    if (pull.state !== "open" || pull.merged) continue;
    const families = opened.familyIds.join(", ");
    if (dryRun || prNumber === null) {
      superseded.push({
        prNumber: earlier,
        action: pull.draft ? "close" : "comment",
      });
      warning?.(
        "pull_request_superseded",
        pull.draft
          ? `Draft pull request #${earlier} (${families}) would be closed in favour of ${replacement}. Pass --keep-open-drafts to leave earlier drafts open.`
          : `Pull request #${earlier} (${families}) is marked ready for review, so it would stay open with a comment that points to ${replacement}.`,
      );
      continue;
    }
    const context = {
      repo: opened.repo,
      familyIds: opened.familyIds,
      evidence: opened.evidence,
      runSpecDigest: opened.runSpecDigest,
      prNumber: earlier,
    };
    const handledEventKey = `superseded:${earlier}:${prNumber}`;
    if (
      !events.some(
        (event) =>
          event.prNumber === earlier &&
          lifecycleDetail(event).handledEventKey === handledEventKey,
      )
    ) {
      const posted = await githubClient.createIssueComment({
        owner,
        repo,
        issueNumber: earlier,
        body: [
          `rightmodeler now proposes #${prNumber} for these families, which swaps ${swaps}.`,
          pull.draft
            ? `This draft is superseded by #${prNumber}, so rightmodeler closes it.`
            : `This pull request is marked ready for review, so rightmodeler leaves it open. Close it if #${prNumber} replaces it.`,
        ].join(" "),
      });
      await appendLifecycleEvent(store, projectId, {
        ...context,
        kind: "comment_posted",
        detail: {
          handledEventKey,
          category: "superseded",
          supersededBy: prNumber,
          postedCommentId: posted.id,
        },
      });
    }
    if (pull.draft) {
      await githubClient.closePullRequest({ owner, repo, pullNumber: earlier });
      await appendLifecycleEvent(store, projectId, {
        ...context,
        kind: "pr_closed_rejected",
        detail: {
          reason: "superseded",
          supersededBy: prNumber,
          rejectionRecorded: false,
        },
      });
    }
    superseded.push({
      prNumber: earlier,
      action: pull.draft ? "closed" : "commented",
    });
    warning?.(
      "pull_request_superseded",
      pull.draft
        ? `Closed draft pull request #${earlier} (${families}): #${prNumber} replaces it. Pass --keep-open-drafts to leave earlier drafts open.`
        : `Pull request #${earlier} (${families}) is marked ready for review, so it stays open; a comment there points to #${prNumber}.`,
    );
  }
  return superseded;
}

async function ensureReviewRequested({
  githubClient,
  store,
  lifecycle,
  owner,
  repo,
  events,
  prNumber,
  pullRequestAuthor,
  reviewerSet,
}: {
  readonly githubClient: GithubClient;
  readonly store: Store;
  readonly lifecycle: Pick<
    LifecycleEvent,
    "repo" | "familyIds" | "evidence" | "runSpecDigest"
  >;
  readonly owner: string;
  readonly repo: string;
  readonly events: readonly LifecycleEvent[];
  readonly prNumber: number;
  readonly pullRequestAuthor?: string;
  readonly reviewerSet: ReviewerSet & { readonly unresolvedOwners: number };
}): Promise<ReviewerSet> {
  const recorded = recordedReviewers(events, prNumber);
  if (recorded !== null) return recorded;

  const author =
    pullRequestAuthor ??
    (await githubClient.getPullRequest({ owner, repo, pullNumber: prNumber }))
      .author;
  let reviewers = reviewerSet.reviewers.filter(
    (reviewer) => reviewer.toLowerCase() !== author.toLowerCase(),
  );
  let teamReviewers = reviewerSet.teamReviewers;
  if (reviewers.length > 0 || teamReviewers.length > 0) {
    try {
      await githubClient.requestReviewers({
        owner,
        repo,
        pullNumber: prNumber,
        reviewers,
        teamReviewers,
      });
    } catch (error) {
      if (!(error instanceof GithubHttpError) || error.status !== 422) {
        throw error;
      }
      const granted: string[] = [];
      let teamReviewersGranted = false;
      for (const reviewer of reviewers) {
        try {
          await githubClient.requestReviewers({
            owner,
            repo,
            pullNumber: prNumber,
            reviewers: [reviewer],
            teamReviewers,
          });
          granted.push(reviewer);
          teamReviewersGranted = true;
        } catch (reviewerError) {
          if (
            !(reviewerError instanceof GithubHttpError) ||
            reviewerError.status !== 422
          ) {
            throw reviewerError;
          }
        }
      }
      reviewers = granted;
      if (!teamReviewersGranted) teamReviewers = [];
    }
  }
  const requested = reviewers.length > 0 || teamReviewers.length > 0;
  await appendLifecycleEvent(store, projectId, {
    ...lifecycle,
    prNumber,
    kind: "review_requested",
    detail: {
      reviewers: [...reviewers],
      teamReviewers: [...teamReviewers],
      unresolvedOwners: reviewerSet.unresolvedOwners,
      ...(requested ? {} : { reason: "no_requestable_reviewers" }),
    },
  });
  return { reviewers, teamReviewers };
}

function lintRefusal(violations: readonly DiffViolation[]): ApplyResult {
  return refusal(
    "diff_lint_failed",
    "The proposed swap diff contains changes outside model identifiers.",
    { violations },
  );
}

function formatterRefusal(blocker: FormatterBlocker): ApplyResult {
  return refusal(
    "formatter_blocked",
    "The host formatter changed content outside the proposed model swap.",
    blocker,
  );
}

export async function applySwaps({
  store,
  repoDir,
  githubClient,
  owner,
  repo,
  conventions,
  verdicts,
  dryRun,
  codeContext,
  keepOpenDrafts = false,
  warning,
}: {
  readonly store: Store;
  readonly repoDir: string;
  readonly githubClient: GithubClient;
  readonly owner: string;
  readonly repo: string;
  readonly conventions: CapturedConventions;
  readonly verdicts: readonly ApplyVerdict[];
  readonly dryRun: boolean;
  readonly codeContext?: CodeContext;
  readonly keepOpenDrafts?: boolean;
  readonly warning?: (code: string, message: string) => void;
}): Promise<ApplyResult> {
  if (conventions.warnings.length > 0) {
    return refusal(
      "host_conventions_unreadable",
      "One or more host repository instructions could not be read unambiguously.",
      { warnings: conventions.warnings },
    );
  }

  const { selected, reportOnly, unknownPrice } = applicableVerdicts(verdicts);
  if (unknownPrice.length > 0) {
    return refusal(
      "candidate_price_unknown",
      "The stored evidence does not carry the list price of the validated candidate or of the recorded model, so rightmodeler cannot show that this swap does not cost more. Run init again to refresh the evidence.",
      { families: unknownPrice.map(({ verdict }) => verdict.familyId) },
    );
  }
  if (selected.length === 0 && reportOnly.length > 0) {
    return refusal(
      "candidate_costs_more",
      "The validated candidate costs more than the recorded model, so this result is report only and rightmodeler does not open a pull request for it; change the model identifier by hand if you want this swap.",
      {
        families: reportOnly.map(({ verdict, listPrices }) => ({
          familyId: verdict.familyId,
          candidateId: listPrices.candidateId,
          ...pricierThanRecorded(listPrices)!,
        })),
      },
    );
  }
  const reportOnlyFamilies = reportOnly.map(({ verdict }) => verdict.familyId);
  // Every result that is not a refusal names the families a judge from the
  // same vendor graded, so the label is never lost.
  const sameVendorJudgeFamilies = selected.flatMap(
    ({ verdict, sameVendorJudge }) =>
      sameVendorJudge === undefined ? [] : [verdict.familyId],
  );
  const sameVendorResult =
    sameVendorJudgeFamilies.length === 0 ? {} : { sameVendorJudgeFamilies };
  // Recommended families that cascade confirmation did not clear, so apply leaves them out.
  const unconfirmedFamilies: UnconfirmedFamily[] = verdicts
    .filter(
      ({ verdict, cascadeStatus }) =>
        verdict.decision === "recommend" &&
        cascadeStatus !== "confirmed" &&
        cascadeStatus !== "not-required",
    )
    .map(({ verdict, cascadeStatus, cascadeBlocker }) => ({
      familyId: verdict.familyId,
      blocker: cascadeBlocker ?? `Cascade confirmation is ${cascadeStatus}.`,
    }))
    .sort((left, right) => compareText(left.familyId, right.familyId));
  if (selected.length === 0) {
    return unconfirmedFamilies.length === 0
      ? refusal(
          "no_confirmed_recommendation",
          "No recommended family has confirmed or not-required cascade evidence.",
        )
      : refusal(
          "no_confirmed_recommendation",
          `No recommended family has confirmed or not-required cascade evidence. Left out: ${unconfirmedFamilies
            .map(
              ({ familyId, blocker }) =>
                `${familyId}: ${blocker.replace(/\.$/u, "")}`,
            )
            .join(
              "; ",
            )}. To confirm a family, resolve its blocker; Mode B confirmation runs with init --modeb-config, and \`rightmodeler docs modeb\` explains it.`,
          { unconfirmedFamilies },
        );
  }
  const unconfirmed =
    unconfirmedFamilies.length === 0 ? {} : { unconfirmedFamilies };

  const failedGates = selected.flatMap(({ verdict, releaseGates }) =>
    releaseGates
      .filter(({ pass }) => !pass)
      .map(({ id, reason }) => ({ familyId: verdict.familyId, id, reason })),
  );
  if (failedGates.length > 0) {
    return refusal(
      "release_gate_failed",
      "At least one release gate is not green.",
      { gates: failedGates },
    );
  }

  const evidence = selected[0]!.evidence;
  const gatePolicyVersion = selected[0]!.verdict.gatePolicyVersion;
  const inconsistent = selected.some(
    ({ verdict, evidence: candidate }) =>
      candidate.revision !== evidence.revision ||
      candidate.corpusVersionId !== evidence.corpusVersionId ||
      verdict.gatePolicyVersion !== gatePolicyVersion,
  );
  if (inconsistent) {
    return refusal(
      "inconsistent_evidence",
      "Selected families do not share one evidence revision, corpus, and gate policy.",
    );
  }
  if (!isRepositoryRevision(evidence.revision)) {
    return refusal(
      "invalid_repository_revision",
      "The evidence repository revision must be a 40- or 64-character lowercase hex object ID.",
      { revision: evidence.revision },
    );
  }

  const repository = `${owner}/${repo}`;
  const runSpecDigest = computeRunSpecDigest({
    repo: repository,
    evidenceRevision: evidence.revision,
    swapSet: sortedSwapSet(selected),
    corpusVersionId: evidence.corpusVersionId,
  });
  const triples = swapTriples(selected);
  const swapKey = computeSwapKey(repository, evidence.corpusVersionId, triples);
  const familyIds = selected.map(({ verdict }) => verdict.familyId);
  const lifecycle = {
    repo: repository,
    familyIds,
    evidence: {
      revision: evidence.revision,
      corpusVersionId: evidence.corpusVersionId,
      gatePolicyVersion,
    },
    runSpecDigest,
  } as const;
  const branch = branchName(conventions, familyIds, runSpecDigest);
  const title = changeTitle(conventions, familyIds);
  const reviewerSet = await reviewersFor(githubClient, owner, repo, selected);
  const lifecycleEvents = await readRemediationLifecycleEvents(
    store,
    projectId,
  );
  const existing = existingPullRequest(lifecycleEvents, runSpecDigest, swapKey);
  const supersede = async (prNumber: number | null) => {
    if (keepOpenDrafts) return {};
    const superseded = await supersedeEarlierDrafts({
      githubClient,
      store,
      owner,
      repo,
      events: lifecycleEvents,
      candidates: supersededCandidates(
        lifecycleEvents,
        repository,
        familyIds,
        prNumber,
      ),
      prNumber,
      dryRun,
      triples,
      ...(warning === undefined ? {} : { warning }),
    });
    return superseded.length === 0
      ? {}
      : { supersededPullRequests: superseded };
  };
  if (existing?.status === "rejected") {
    return refusal(
      "previously_rejected",
      `Pull request #${existing.prNumber} proposed this swap set on the same traces and was closed without merging, so rightmodeler does not propose it again. Run init with new traces, or name another model with --candidate.`,
      { prNumber: existing.prNumber, rejection: existing.detail },
    );
  }
  if (existing?.status === "rolled_back") {
    return refusal(
      "previously_rolled_back",
      `Pull request #${existing.prNumber} merged this swap set and #${existing.rollbackPrNumber} rolled it back, so rightmodeler does not propose it again on the same traces. Run init with new traces, or name another model with --candidate.`,
      {
        prNumber: existing.prNumber,
        rollbackPrNumber: existing.rollbackPrNumber,
      },
    );
  }
  if (existing !== null) {
    // Facts about an earlier pull request keep that pull request's own identity.
    const requestedReviewers = await ensureReviewRequested({
      githubClient,
      store,
      lifecycle: {
        repo: existing.opened.repo,
        familyIds: existing.opened.familyIds,
        evidence: existing.opened.evidence,
        runSpecDigest: existing.opened.runSpecDigest,
      },
      owner,
      repo,
      events: lifecycleEvents,
      prNumber: existing.prNumber,
      reviewerSet,
    });
    // A rerun finishes what a run stopped before: closing the drafts the open one replaced.
    const merged = lifecycleEvents.some(
      ({ kind, prNumber }) =>
        kind === "pr_merged" && prNumber === existing.prNumber,
    );
    return {
      status: "existing",
      runSpecDigest: existing.opened.runSpecDigest,
      prNumber: existing.prNumber,
      branch: existing.branch ?? branch,
      title: existing.title ?? title,
      ...requestedReviewers,
      reportOnlyFamilies,
      ...sameVendorResult,
      ...unconfirmed,
      ...(merged ? {} : await supersede(existing.prNumber)),
    };
  }

  const head = await gitOutput(repoDir, ["rev-parse", "HEAD"]);
  if (head !== evidence.revision) {
    return refusal(
      "stale_evidence",
      "Evidence revision does not match the repository HEAD; re-prove before applying.",
      { evidenceRevision: evidence.revision, head, action: "re-prove" },
    );
  }
  const base = await gitOutput(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (base === "HEAD") {
    return refusal(
      "detached_head",
      "The target repository has no current branch for the pull request base.",
    );
  }
  const remoteBase = await githubClient.getRef({
    owner,
    repo,
    ref: `heads/${base}`,
  });
  if (remoteBase.sha !== evidence.revision) {
    return refusal(
      "stale_evidence",
      "The remote base moved beyond the evidence revision; re-prove before applying.",
      {
        evidenceRevision: evidence.revision,
        remoteRevision: remoteBase.sha,
        action: "re-prove",
      },
    );
  }

  const swaps = selected.flatMap(({ swaps }) => swaps);
  const swapPaths = [
    ...new Set(swaps.map(({ stepRecord }) => stepRecord.callSite.path)),
  ].sort(compareText);
  const dirty = await dirtySwapPaths(repoDir, swapPaths);
  if (dirty.length > 0) {
    return refusal(
      "dirty_worktree",
      "At least one file the swap touches has uncommitted changes; commit or stash them before applying.",
      { paths: dirty },
    );
  }
  const staleDigests = await staleDigestPaths(repoDir, swaps);
  if (staleDigests.length > 0) {
    return refusal(
      "stale_location",
      "At least one proposed swap no longer matches its scan-time file digest.",
      { paths: staleDigests },
    );
  }
  const sources = new Map<string, string>();
  for (const path of swapPaths) {
    try {
      sources.set(path, await committedText(repoDir, path));
    } catch {
      return refusal(
        "stale_location",
        "At least one proposed swap no longer has one fresh source location.",
        { paths: [path] },
      );
    }
  }
  const diffResults = buildSwapDiff({ repoDir, projectId, swaps, sources });
  const failures = diffResults.flatMap((result) =>
    "reason" in result ? [result] : [],
  );
  const stale = failures.flatMap((failure) =>
    failure.reason === "stale_location" ? [failure.path] : [],
  );
  const reasons: ApplyRefusal[] = [];
  if (
    selected.some(({ swaps: familySwaps }) => familySwaps.length === 0) ||
    stale.length > 0
  ) {
    reasons.push({
      code: "stale_location",
      message:
        "At least one proposed swap no longer has one fresh source location.",
      detail: { paths: stale },
    });
  }
  for (const failure of failures) {
    if (failure.reason === "model_outside_call") {
      reasons.push({
        code: failure.reason,
        message: `The model for ${failure.path}:${failure.line} is set outside the call (a lookup table, a helper or a variable), so rightmodeler cannot edit it. Change the model identifier where it is defined.`,
        detail: { path: failure.path, line: failure.line },
      });
    } else if (failure.reason === "model_id_not_catalog_form") {
      reasons.push({
        code: failure.reason,
        message: `The call at ${failure.path}:${failure.line} writes its model as ${failure.model}, and the provider catalog lists that model as ${failure.catalogModelId}. rightmodeler cannot tell which form this call accepts, so it does not edit it. Replay through the provider this call uses, or change the model there yourself.`,
        detail: {
          path: failure.path,
          line: failure.line,
          model: failure.model,
          catalogModelId: failure.catalogModelId,
        },
      });
    } else if (failure.reason === "shared_call_site") {
      reasons.push({
        code: failure.reason,
        message: `The call site ${failure.path}:${failure.line} takes its functionId from the caller and serves ${failure.families.length} traced families (${failure.families.join(", ")}), so a model change there applies to all of them. rightmodeler does not edit it. Change the model there yourself when every family's verdict supports it, or give each family its own call.`,
        detail: {
          path: failure.path,
          line: failure.line,
          families: [...failure.families],
        },
      });
    } else if (failure.reason === "ambiguous_call_site") {
      reasons.push({
        code: failure.reason,
        message: `The call site ${failure.path}:${failure.line} stands for ${failure.calls} calls with the same shape, so the swap cannot be placed on one of them. Give each call its own literal telemetry functionId, or move the calls into separate functions, and run init again.`,
        detail: {
          path: failure.path,
          line: failure.line,
          calls: failure.calls,
        },
      });
    }
  }
  if (reasons.length > 0) return { status: "refused", reasons };
  const files = diffResults as SwapDiffFile[];

  const lint = lintSwapDiff({ files: lintFiles(files) });
  if (!lint.pass) return lintRefusal(lint.violations);

  const formatted = await formatWithHostFormatter({
    repoDir,
    conventions,
    files,
  });
  if (formatted.blocker !== undefined) {
    return formatterRefusal(formatted.blocker);
  }
  const finalLint = lintSwapDiff({ files: lintFiles(formatted.files) });
  if (!finalLint.pass) return lintRefusal(finalLint.violations);

  if (dryRun) {
    return {
      status: "dry_run",
      runSpecDigest,
      branch,
      title,
      body: evidenceBody(conventions, selected, codeContext),
      files: formatted.files.map(({ path }) => path),
      reviewers: reviewerSet.reviewers,
      teamReviewers: reviewerSet.teamReviewers,
      reportOnlyFamilies,
      ...sameVendorResult,
      ...unconfirmed,
      ...(await supersede(null)),
    };
  }

  const remediation = createAppliedRemediationLifecycleEvent({
    runSpecDigest,
    repositoryRevision: evidence.revision,
    files: formatted.files,
  });
  const sortedFiles = [...formatted.files].sort((left, right) =>
    compareText(left.path, right.path),
  );
  const started = [...lifecycleEvents]
    .reverse()
    .find(
      (event) =>
        event.runSpecDigest === runSpecDigest &&
        event.kind === "apply_started" &&
        lifecycleDetail(event).operation === "apply",
    );
  if (started !== undefined) {
    const mismatch = applyStartMismatch(started, remediation);
    if (mismatch !== null) return mismatch;
  }
  const existingBranchSha = (
    await optionalRef(githubClient, {
      owner,
      repo,
      ref: `heads/${branch}`,
    })
  )?.sha;
  if (existingBranchSha !== undefined && started === undefined) {
    return refusal(
      "apply_branch_unowned",
      "The deterministic apply branch exists without a recorded apply start.",
      { branch },
    );
  }
  let resumedUpdates: ApplyBranchUpdate[] | undefined;
  try {
    if (existingBranchSha !== undefined) {
      await assertApplyBranchScope({
        githubClient,
        owner,
        repo,
        base: evidence.revision,
        head: existingBranchSha,
        files: sortedFiles,
      });
      resumedUpdates = await resumedApplyUpdates({
        githubClient,
        owner,
        repo,
        branchSha: existingBranchSha,
        files: sortedFiles,
      });
    }
  } catch (error) {
    if (error instanceof ApplyServiceError) {
      return refusal(error.code, error.message, error.detail);
    }
    throw error;
  }
  if (started === undefined) {
    await appendLifecycleEvent(store, projectId, {
      ...lifecycle,
      prNumber: null,
      kind: "apply_started",
      detail: {
        operation: "apply",
        branch,
        title,
        remediation,
        swapKey,
        swaps: triples.map((triple) => ({ ...triple })),
      },
    });
  }

  let pullRequest: GithubPullRequest;
  let ownsBranch = existingBranchSha !== undefined && started !== undefined;
  try {
    if (existingBranchSha === undefined) {
      await githubClient.createRef({
        owner,
        repo,
        ref: `refs/heads/${branch}`,
        sha: evidence.revision,
      });
      ownsBranch = true;
    }
    const updates =
      resumedUpdates ??
      (await Promise.all(
        sortedFiles.map(async (file) => ({
          file,
          sha: await committedBlobSha(repoDir, file.path),
        })),
      ));
    for (const { file, sha } of updates) {
      await githubClient.createOrUpdateFile({
        owner,
        repo,
        path: file.path,
        message: title,
        content: file.after,
        branch,
        sha,
      });
    }
    await assertApplyBranchScope({
      githubClient,
      owner,
      repo,
      base: evidence.revision,
      head: branch,
      files: sortedFiles,
    });
    pullRequest =
      (await githubClient.findOpenPullRequest({
        owner,
        repo,
        head: branch,
        base,
      })) ??
      (await githubClient.createPullRequest({
        owner,
        repo,
        title,
        body: evidenceBody(conventions, selected, codeContext),
        head: branch,
        base,
        draft: true,
      }));
  } catch (error) {
    const failedDigests: FileDigestMap = {
      ...(ownsBranch
        ? remediation.post_apply_digests
        : remediation.pre_apply_digests),
    };
    let restoreFailure: unknown;
    if (ownsBranch) {
      try {
        await restoreBranch({
          githubClient,
          owner,
          repo,
          branch,
          title,
          files: sortedFiles.map(({ path, before }) => ({
            path,
            content: before,
            contentBytes: Buffer.from(before, "utf8"),
          })),
          failedDigests,
          unrestored: (path) =>
            new ApplyServiceError(
              "apply_restore_failed",
              `Apply failure did not restore ${path}`,
              { path },
            ),
        });
      } catch (caught) {
        restoreFailure = caught;
      }
    }
    const reason = error instanceof Error ? error.message : String(error);
    const failedRemediation = createRemediationLifecycleEvent({
      evidenceId: remediation.evidence_id,
      eventType: "apply_failed",
      actor: "rightmodeler",
      reason,
      repositoryRevision: evidence.revision,
      affectedFiles: remediation.affected_files,
      preApplyDigests: remediation.pre_apply_digests,
      postApplyDigests: failedDigests,
      restored: ownsBranch && restoreFailure === undefined,
    });
    await appendLifecycleEvent(store, projectId, {
      ...lifecycle,
      prNumber: null,
      kind: "apply_started",
      detail: {
        operation: "apply_failed",
        branch,
        title,
        remediation: failedRemediation,
      },
    });
    if (restoreFailure !== undefined) {
      if (restoreFailure instanceof ApplyServiceError) throw restoreFailure;
      throw new ApplyServiceError(
        "apply_restore_failed",
        `Apply failure restoration failed: ${restoreFailure instanceof Error ? restoreFailure.message : String(restoreFailure)}`,
        { branch },
      );
    }
    if (error instanceof ApplyServiceError) {
      return refusal(error.code, error.message, error.detail);
    }
    throw new Error(
      ownsBranch ? `${reason}; pre-apply files were restored` : reason,
      {
        cause: error,
      },
    );
  }
  await appendLifecycleEvent(store, projectId, {
    ...lifecycle,
    prNumber: pullRequest.number,
    kind: "pr_opened",
    detail: {
      operation: "apply",
      branch,
      title,
      remediation,
      swapKey,
      swaps: triples.map((triple) => ({ ...triple })),
    },
  });

  const requestedReviewers = await ensureReviewRequested({
    githubClient,
    store,
    lifecycle,
    owner,
    repo,
    events: lifecycleEvents,
    prNumber: pullRequest.number,
    pullRequestAuthor: pullRequest.author,
    reviewerSet,
  });

  return {
    status: "applied",
    runSpecDigest,
    prNumber: pullRequest.number,
    branch,
    title,
    ...requestedReviewers,
    reportOnlyFamilies,
    ...sameVendorResult,
    ...unconfirmed,
    ...(await supersede(pullRequest.number)),
  };
}
