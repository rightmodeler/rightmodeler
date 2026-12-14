import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  canonicalJson,
  factKey,
  factsPrefix,
  FsStore,
  lifecycleEventSchema,
  verdictKey,
  type LifecycleEvent,
  type StepRecord,
  type Store,
} from "@rightmodeler/core";
import {
  GATE_IDS,
  type EvaluatorKindVerdict,
  type FamilyVerdict,
} from "@rightmodeler/kernel";
import { afterEach, describe, expect, it } from "vitest";

import type { ApplyVerdict } from "../apply/index.js";
import { createAppliedRemediationLifecycleEvent } from "../apply/remediation.js";
import { assertContractArtifact } from "../contract-validation.js";
import type { CapturedConventions } from "../enrich/index.js";
import { createGithubClient, type GithubClient } from "../github/index.js";
import { derivePrState, readPrLifecycleEvents } from "./aggregate.js";
import { watchOnce } from "./watch.js";

const stubModuleUrl = new URL(
  "../../../../fixtures/github-stub/server.mjs",
  import.meta.url,
).href;
const owner = "acme";
const repo = "demo";
const repository = { owner, repo } as const;
const token = "watch-stub-token";
const tokenEnv = "RIGHTMODELER_WATCH_GITHUB_TOKEN";
const familyId = "summarize";
const validCaseIds = ["3".repeat(64), "a".repeat(64)] as const;
const originalSource = 'export const model = "acme/max-1";\n';

interface StubHit {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

interface StubServer {
  readonly port: number;
  getHits(): readonly StubHit[];
  close(): Promise<void>;
}

interface StubModule {
  startGithubStub(options: {
    readonly port: number;
    readonly token?: string;
    readonly tokenLogin?: string;
    readonly tokenKind?: "classic" | "installation" | "fine-grained";
  }): Promise<StubServer>;
}

interface Harness {
  readonly root: string;
  readonly store: FsStore;
  readonly stub: StubServer;
  readonly githubClient: GithubClient;
  readonly prNumber: number;
  readonly head: string;
  readonly verdicts: readonly ApplyVerdict[];
}

const temporaryDirectories: string[] = [];
const openStubs: StubServer[] = [];

afterEach(async () => {
  delete process.env[tokenEnv];
  await Promise.all(openStubs.splice(0).map((stub) => stub.close()));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const conventions: CapturedConventions = {
  version: "1",
  instructionFiles: [],
  prTemplate: null,
  codeowners: null,
  formatter: { kind: null, configPath: null },
  commitConvention: { style: "plain", inferredFrom: [] },
  branchPrefix: null,
  warnings: [],
};

function evaluatorKind(): EvaluatorKindVerdict {
  return {
    evaluatorKind: "deterministic",
    conditionalExecutions: 2,
    passes: 2,
    trials: 2,
    passRate: 1,
    averageScore: 1,
    nTrajectories: 2,
    nDistinctSteps: 1,
    excludedExecutions: 0,
    excludedFraction: 0,
    assessmentAbsent: 0,
    assessmentAbsentReasons: [],
    worstCasePassRate: 1,
    worstCaseBound: 0.8,
    naiveInterval: { point: 1, lower: 0.8, upper: 1 },
    trajectoryClusters: [
      { trajectoryId: "trajectory-1", passes: 2, trials: 2 },
    ],
  };
}

function familyVerdict(): FamilyVerdict {
  return {
    evidenceQuestionId: "question-1",
    corpusSplit: "holdout",
    familyId,
    candidateId: "acme/small-1",
    candidateFamily: "acme-small",
    caseIds: [...validCaseIds, "private-case-content"],
    candidateCostUsd: 0.001,
    gatePolicyVersion: "policy-1",
    referenceCeilingMultiplier: 1,
    evaluatorKinds: [evaluatorKind()],
    weakestEvaluatorKind: "deterministic",
    nExecutions: 2,
    nReviewTrials: 2,
    nTrajectories: 2,
    nDistinctSteps: 1,
    excludedExecutions: 0,
    excludedFraction: 0,
    assessmentAbsent: 0,
    assessmentAbsentReasons: [],
    worstCaseBound: 0.8,
    naiveInterval: { point: 1, lower: 0.8, upper: 1 },
    availability: {
      availableExecutions: 2,
      executions: 2,
      rate: 1,
      lowerBound: 0.8,
      naiveInterval: { point: 1, lower: 0.8, upper: 1 },
    },
    unsafeSubstitutions: 0,
    coveredEvidenceCases: 2,
    requiredAbstentions: 0,
    satisfiedRequiredAbstentions: 0,
    decision: "recommend",
  };
}

function applyVerdict(revision: string): ApplyVerdict {
  const stepRecord: StepRecord = {
    stepId: "summarize-step",
    callSite: { path: "src/model.ts", line: 1, matcherSlug: "literal" },
    family: familyId,
    replayMode: "single_shot",
    prefixProvenance: "external",
    riskTier: "low",
    capabilityRequirements: [],
    evaluatorLadder: ["deterministic"],
    currentModel: "acme/max-1",
    observedCostUsd: 0.01,
    downstreamStepIds: [],
    candidates: [],
    analysisHistory: [],
    status: "replayed",
    contentHash: "content-hash-1",
  };
  return {
    verdict: familyVerdict(),
    releaseGates: GATE_IDS.map((id) => ({
      id,
      pass: true,
      reason: `${id} passed`,
    })),
    cascadeStatus: "confirmed",
    evidence: { revision, corpusVersionId: "corpus-1" },
    swaps: [
      {
        stepRecord,
        fromModel: "acme/max-1",
        toModel: "acme/small-1",
      },
    ],
    blastRadius: {
      familyId,
      files: ["src/model.ts"],
      downstreamFiles: [],
      owners: [{ handle: "@owner", source: "codeowners" }],
    },
    caps: [{ name: "replay sample size", value: 2 }],
    receipts: {
      winnerCostPerCaseUsd: 0.000_12,
      incumbentCostPerCaseUsd: 0.000_3,
      costDeltaPct: -60,
      winnerLatencyP50Ms: 820,
    },
    listPrices: {
      candidateId: "acme/small-1",
      candidate: 0.000_000_5,
      callSites: [{ stepId: stepRecord.stepId, recorded: 0.000_001 }],
    },
  };
}

async function control<T>(
  stub: StubServer,
  path: string,
  body: unknown,
): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${stub.port}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`Test control ${path} failed with ${response.status}`);
  }
  return (await response.json()) as T;
}

async function appendLifecycle(
  store: FsStore,
  event: LifecycleEvent,
): Promise<void> {
  const parsed = lifecycleEventSchema.parse(event);
  await store.putImmutable(
    factKey("project", parsed.eventId),
    Buffer.from(canonicalJson(parsed), "utf8"),
  );
}

async function lifecycleEvents(store: FsStore): Promise<LifecycleEvent[]> {
  const events: LifecycleEvent[] = [];
  for (const key of await store.list(factsPrefix("project"))) {
    const entry = await store.get(key);
    if (entry === null) throw new Error(`Missing fact ${key}`);
    const parsed = lifecycleEventSchema.safeParse(
      JSON.parse(Buffer.from(entry.body).toString("utf8")),
    );
    if (parsed.success) events.push(parsed.data);
  }
  return events;
}

async function remediationEvidenceArtifacts(
  store: FsStore,
): Promise<Array<Record<string, unknown>>> {
  const artifacts: Array<Record<string, unknown>> = [];
  for (const key of await store.list("project/reports/remediation-")) {
    const entry = await store.get(key);
    if (entry === null) throw new Error(`Missing remediation evidence ${key}`);
    const value: unknown = JSON.parse(Buffer.from(entry.body).toString("utf8"));
    assertContractArtifact("remediation-evidence", value);
    artifacts.push(value as Record<string, unknown>);
  }
  return artifacts;
}

async function createHarness({
  tokenLogin,
  tokenKind,
  openedSwaps,
}: {
  tokenLogin?: string;
  tokenKind?: "classic" | "installation" | "fine-grained";
  // What apply 0.8.2 and later records on the opened fact; 0.8.1 recorded none.
  openedSwaps?: readonly {
    familyId: string;
    fromModel: string;
    toModel: string;
  }[];
} = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "rightmodeler-watch-"));
  temporaryDirectories.push(root);
  const module = (await import(stubModuleUrl)) as StubModule;
  const stub = await module.startGithubStub({
    port: 0,
    token,
    tokenLogin,
    tokenKind,
  });
  openStubs.push(stub);
  process.env[tokenEnv] = token;
  const seeded = await control<{ sha: string }>(stub, "/__test/seed", {
    ...repository,
    defaultBranch: "main",
    tree: { src: { "model.ts": originalSource } },
  });
  const githubClient = createGithubClient({
    baseUrl: `http://127.0.0.1:${stub.port}`,
    tokenEnv,
  });
  await githubClient.createRef({
    ...repository,
    ref: "refs/heads/rightmodeler/swap",
    sha: seeded.sha,
  });
  await githubClient.createOrUpdateFile({
    ...repository,
    path: "src/model.ts",
    message: "Swap model",
    content: 'export const model = "acme/small-1";\n',
    branch: "rightmodeler/swap",
    sha: createHash("sha1")
      .update(`blob ${Buffer.byteLength(originalSource)}\0${originalSource}`)
      .digest("hex"),
  });
  const pull = await githubClient.createPullRequest({
    ...repository,
    title: "Swap model",
    body: "Evidence",
    head: "rightmodeler/swap",
    base: "main",
    draft: true,
  });
  const store = new FsStore(join(root, "store"));
  const verdict = applyVerdict(seeded.sha);
  const runSpecDigest = "a".repeat(64);
  const remediation = createAppliedRemediationLifecycleEvent({
    runSpecDigest,
    repositoryRevision: seeded.sha,
    files: [
      {
        path: "src/model.ts",
        before: originalSource,
        after: 'export const model = "acme/small-1";\n',
      },
    ],
  });
  await store.compareAndSwap(
    verdictKey("project", familyId),
    0,
    Buffer.from(JSON.stringify(verdict.verdict), "utf8"),
    0,
  );
  await appendLifecycle(store, {
    eventId: "opened",
    prNumber: pull.number,
    repo: `${owner}/${repo}`,
    familyIds: [familyId],
    kind: "pr_opened",
    evidence: {
      revision: seeded.sha,
      corpusVersionId: "corpus-1",
      gatePolicyVersion: "policy-1",
    },
    runSpecDigest,
    createdAt: "2026-01-01T00:00:00.000Z",
    detail: {
      branch: "rightmodeler/swap",
      title: "Swap model",
      remediation,
      ...(openedSwaps === undefined ? {} : { swaps: [...openedSwaps] }),
    },
  });
  return {
    root,
    store,
    stub,
    githubClient,
    prNumber: pull.number,
    head: pull.head.sha,
    verdicts: [verdict],
  };
}

function watchInput(
  harness: Harness,
  githubClient = harness.githubClient,
  store: Store = harness.store,
) {
  return {
    store,
    githubClient,
    ...repository,
    repoDir: harness.root,
    prNumber: harness.prNumber,
    verdicts: harness.verdicts,
    conventions,
  };
}

function fenceOutBeforeVerdictMutation(store: FsStore): Store {
  let watchLockWrites = 0;
  return {
    get: (key) => store.get(key),
    list: (prefix) => store.list(prefix),
    putImmutable: (key, body) => store.putImmutable(key, body),
    compareAndSwap(key, expectedVersion, body, fenceToken) {
      if (key.includes("/watch-locks/")) {
        watchLockWrites += 1;
        if (watchLockWrites === 4) return Promise.resolve(false);
      }
      return store.compareAndSwap(key, expectedVersion, body, fenceToken);
    },
  };
}

function postedComments(stub: StubServer, prNumber: number): StubHit[] {
  return stub
    .getHits()
    .filter(
      ({ method, path }) =>
        method === "POST" &&
        path === `/repos/${owner}/${repo}/issues/${prNumber}/comments`,
    );
}

describe("watchOnce", () => {
  it("answers a seeded review question exactly once across repeated passes", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/reviews", {
      ...repository,
      pullNumber: harness.prNumber,
      user: "owner",
      state: "COMMENTED",
      comments: [
        {
          body: "Open question for summarize: which cases support this?",
          path: "src/model.ts",
          line: 1,
        },
      ],
    });

    expect((await watchOnce(watchInput(harness))).status).toBe("actions_taken");
    expect((await watchOnce(watchInput(harness))).status).toBe("quiet");
    expect((await watchOnce(watchInput(harness))).status).toBe("quiet");

    const comments = postedComments(harness.stub, harness.prNumber);
    expect(comments).toHaveLength(1);
    const body = String(
      (comments[0]?.body as Record<string, unknown> | undefined)?.body,
    );
    expect(body).toContain(validCaseIds[0]);
    expect(body).toContain(validCaseIds[1]);
    expect(body).not.toContain("private-case-content");
    expect(
      (await lifecycleEvents(harness.store)).filter(
        ({ kind }) => kind === "comment_posted",
      ),
    ).toHaveLength(1);
  });

  it("answers an open question in a submitted review body", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/reviews", {
      ...repository,
      pullNumber: harness.prNumber,
      user: "owner",
      state: "COMMENTED",
      body: "Open question: what evidence supports summarize?",
    });

    await expect(watchOnce(watchInput(harness))).resolves.toMatchObject({
      status: "actions_taken",
      actions: [expect.objectContaining({ type: "evidence_replied" })],
    });
    expect(postedComments(harness.stub, harness.prNumber)).toHaveLength(1);
    expect((await watchOnce(watchInput(harness))).status).toBe("quiet");
  });

  it("keeps the same-vendor label in its evidence reply, and only where the verdict carries it", async () => {
    for (const sameVendorJudge of [undefined, ["candidate"] as const]) {
      const harness = await createHarness();
      await control(harness.stub, "/__test/reviews", {
        ...repository,
        pullNumber: harness.prNumber,
        user: "owner",
        state: "COMMENTED",
        body: "Open question: what evidence supports summarize?",
      });
      await watchOnce({
        ...watchInput(harness),
        verdicts: harness.verdicts.map((verdict) =>
          sameVendorJudge === undefined
            ? verdict
            : { ...verdict, sameVendorJudge },
        ),
      });
      const [comment] = postedComments(harness.stub, harness.prNumber);
      const body = String(
        (comment?.body as Record<string, unknown> | undefined)?.body,
      );
      if (sameVendorJudge === undefined) {
        expect(body).not.toContain("same vendor");
      } else {
        expect(body).toContain(
          "This decision was graded by a judge from the same vendor as the candidate. That judge is never one of the two models compared.",
        );
      }
    }
  });

  it("answers an unhandled human issue comment without magic wording", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/issue-comments", {
      ...repository,
      pullNumber: harness.prNumber,
      author: "owner",
      body: "why is the bound only 0.78?",
    });

    await watchOnce(watchInput(harness));
    await watchOnce(watchInput(harness));

    expect(postedComments(harness.stub, harness.prNumber)).toHaveLength(1);
    const body = String(
      (
        postedComments(harness.stub, harness.prNumber)[0]?.body as
          Record<string, unknown> | undefined
      )?.body,
    );
    expect(body).toContain("1 invalid case ID omitted");
    expect(body).not.toContain("private-case-content");
  });

  it("does not answer its own issue comment under a user token", async () => {
    const harness = await createHarness({ tokenLogin: "octocat" });
    await control(harness.stub, "/__test/issue-comments", {
      ...repository,
      pullNumber: harness.prNumber,
      author: "owner",
      body: "why is the bound only 0.78?",
    });

    await expect(watchOnce(watchInput(harness))).resolves.toMatchObject({
      status: "actions_taken",
    });
    await expect(watchOnce(watchInput(harness))).resolves.toMatchObject({
      status: "quiet",
    });
    expect(postedComments(harness.stub, harness.prNumber)).toHaveLength(1);
  });

  it("recovers a posted evidence reply when its first response is lost", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/issue-comments", {
      ...repository,
      pullNumber: harness.prNumber,
      author: "owner",
      body: "Open question for summarize: show the evidence.",
    });
    let loseResponse = true;
    const lossyClient: GithubClient = {
      ...harness.githubClient,
      async createIssueComment(input) {
        const posted = await harness.githubClient.createIssueComment(input);
        if (loseResponse) {
          loseResponse = false;
          throw new Error("simulated lost response");
        }
        return posted;
      },
    };

    await expect(watchOnce(watchInput(harness, lossyClient))).rejects.toThrow(
      "simulated lost response",
    );
    await expect(watchOnce(watchInput(harness))).resolves.toMatchObject({
      status: "actions_taken",
      actions: [expect.objectContaining({ type: "evidence_replied" })],
    });

    expect(postedComments(harness.stub, harness.prNumber)).toHaveLength(1);
    expect(
      (await lifecycleEvents(harness.store)).filter(
        ({ kind }) => kind === "comment_posted",
      ),
    ).toHaveLength(1);
  });

  // Exhaustive over how the latest verdict relates to the pull request's own evidence.
  it.each([
    {
      case: "same model",
      openedTo: "acme/small-1",
      decision: "recommend",
      graded: true,
      line: undefined,
    },
    {
      case: "0.8.1 fact, still recommended",
      openedTo: undefined,
      decision: "recommend",
      graded: true,
      line: undefined,
    },
    {
      case: "model moved",
      openedTo: "acme/max-2",
      decision: "recommend",
      graded: true,
      line: "The latest run recommends `acme/small-1` for summarize, not `acme/max-2` as in this pull request.",
    },
    {
      case: "no longer recommended",
      openedTo: "acme/small-1",
      decision: "reject",
      graded: true,
      line: "The latest run no longer recommends a swap for summarize: its decision is reject.",
    },
    {
      case: "0.8.1 fact, no longer recommended",
      openedTo: undefined,
      decision: "reject",
      graded: true,
      line: "The latest run no longer recommends a swap for summarize: its decision is reject.",
    },
    {
      case: "no graded cases",
      openedTo: "acme/small-1",
      decision: "recommend",
      graded: false,
      line: undefined,
    },
  ] as const)(
    "exhaustive: an evidence reply when $case",
    async ({ openedTo, decision, graded, line }) => {
      const harness = await createHarness(
        openedTo === undefined
          ? {}
          : {
              openedSwaps: [
                { familyId, fromModel: "acme/max-1", toModel: openedTo },
              ],
            },
      );
      const base = harness.verdicts[0]!;
      const latest: ApplyVerdict = {
        ...base,
        verdict: {
          ...base.verdict,
          decision,
          ...(graded ? {} : { evaluatorKinds: [] }),
        } as FamilyVerdict,
      };
      const stored = await harness.store.get(verdictKey("project", familyId));
      await harness.store.compareAndSwap(
        verdictKey("project", familyId),
        stored!.version,
        Buffer.from(JSON.stringify(latest.verdict), "utf8"),
        stored!.fenceToken,
      );
      await control(harness.stub, "/__test/issue-comments", {
        ...repository,
        pullNumber: harness.prNumber,
        author: "owner",
        body: "why this model?",
      });

      await watchOnce({ ...watchInput(harness), verdicts: [latest] });

      const body = String(
        (
          postedComments(harness.stub, harness.prNumber)[0]!.body as Record<
            string,
            unknown
          >
        ).body,
      );
      const [first] = body.split("\n");
      if (line === undefined) {
        expect(first).toBe("### summarize");
      } else {
        expect(first).toBe(line);
        expect(body).toContain("\n\n### summarize");
      }
      if (graded) {
        expect(body).toContain("| Decision | Evaluator |");
      } else {
        expect(body).not.toContain("| Decision | Evaluator |");
        expect(body).toContain("No graded cases in the latest run.");
      }
    },
  );

  it("acknowledges changes requested once, saying what the next run does, without forcing a new replay", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/reviews", {
      ...repository,
      pullNumber: harness.prNumber,
      user: "owner",
      state: "CHANGES_REQUESTED",
      body: "Please re-prove summarize against this objection.",
    });

    await expect(watchOnce(watchInput(harness))).resolves.toMatchObject({
      status: "actions_taken",
      phase: "reproving",
    });
    await watchOnce(watchInput(harness));

    const stored = await harness.store.get(verdictKey("project", familyId));
    expect(stored).not.toBeNull();
    // Only a change to the code, the traces or the candidates replays again.
    expect(
      JSON.parse(Buffer.from(stored!.body).toString("utf8")),
    ).not.toHaveProperty("reproof_request_ids");
    const comments = postedComments(harness.stub, harness.prNumber);
    expect(comments).toHaveLength(1);
    expect(String((comments[0]!.body as Record<string, unknown>).body)).toMatch(
      /^Noted\. rightmodeler does not read review text\. The next `init` run checks summarize again: .* Its result will be posted here\./u,
    );
    expect(
      (await lifecycleEvents(harness.store)).filter(
        ({ kind }) => kind === "reproof_started",
      ),
    ).toHaveLength(1);
  });

  it("posts the result of the run after changes requested once and leaves reproving", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/reviews", {
      ...repository,
      pullNumber: harness.prNumber,
      user: "owner",
      state: "CHANGES_REQUESTED",
      body: "Please try another model.",
    });
    const before = new Date(Date.now() - 60_000).toISOString();
    const earlierRun = {
      ...watchInput(harness),
      latestRun: { startedAt: before },
    };
    await expect(watchOnce(earlierRun)).resolves.toMatchObject({
      phase: "reproving",
    });
    await expect(watchOnce(earlierRun)).resolves.toMatchObject({
      status: "quiet",
      phase: "reproving",
    });

    const laterRun = {
      ...watchInput(harness),
      latestRun: { startedAt: new Date(Date.now() + 60_000).toISOString() },
    };
    await expect(watchOnce(laterRun)).resolves.toMatchObject({
      status: "actions_taken",
      phase: "open",
      actions: [
        {
          type: "reproof_reported",
          detail: { familyIds: [familyId] },
        },
      ],
    });
    const comments = postedComments(harness.stub, harness.prNumber);
    expect(comments).toHaveLength(2);
    expect(
      String((comments[1]!.body as Record<string, unknown>).body),
    ).toContain(
      `- summarize: recommend \`acme/small-1\`, 2 of 2 deterministic trials passed. Still recommended.`,
    );

    await expect(watchOnce(laterRun)).resolves.toMatchObject({
      status: "quiet",
      phase: "open",
      actions: [],
    });
    expect(postedComments(harness.stub, harness.prNumber)).toHaveLength(2);
  });

  // changes_requested no longer writes the verdict, so only a base branch change does.
  it.each(["base_branch_advanced"] as const)(
    "renews its fence before a %s verdict mutation",
    async () => {
      const harness = await createHarness();
      await control(harness.stub, "/__test/advance-base", {
        ...repository,
        branch: "main",
        tree: { src: { "model.ts": 'export const model = "acme/max-2";\n' } },
      });
      const fencedStore = fenceOutBeforeVerdictMutation(harness.store);

      await expect(
        watchOnce(watchInput(harness, harness.githubClient, fencedStore)),
      ).rejects.toThrow("Lost the fenced PR watch lock");

      const stored = await harness.store.get(verdictKey("project", familyId));
      expect(stored).not.toBeNull();
      expect(
        JSON.parse(Buffer.from(stored!.body).toString("utf8")),
      ).not.toHaveProperty("reproof_requested");
      expect(
        (await lifecycleEvents(harness.store)).filter(
          ({ kind }) => kind === "reproof_started",
        ),
      ).toEqual([]);
    },
  );

  it("comments once on a failing check and stays open when the same run is seen again", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/check-runs", {
      ...repository,
      ref: harness.head,
      runs: [
        { name: "unit test", conclusion: "failure" },
        { name: "docs", conclusion: "failure" },
      ],
    });

    const first = await watchOnce(watchInput(harness));
    expect(first.status).toBe("actions_taken");
    await expect(
      harness.githubClient.getPullRequest({
        ...repository,
        pullNumber: harness.prNumber,
      }),
    ).resolves.toMatchObject({ state: "open" });
    expect(await lifecycleEvents(harness.store)).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "pr_closed_rejected" }),
      ]),
    );
    const firstComment = postedComments(harness.stub, harness.prNumber)[0];
    const firstCommentBody = String(
      (firstComment?.body as Record<string, unknown> | undefined)?.body,
    );
    expect(firstCommentBody).toContain("unit test");
    expect(firstCommentBody).toContain(
      "Diagnosis: repo-validation (fix-repo-validation)",
    );
    expect(firstCommentBody).toContain("docs");
    expect(first.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "ci_failure_observed",
          detail: expect.objectContaining({
            issueClass: "repo-validation",
            nextAction: "fix-repo-validation",
          }),
        }),
      ]),
    );
    expect(await remediationEvidenceArtifacts(harness.store)).toEqual([
      expect.objectContaining({
        status: "draft",
        proof: expect.objectContaining({
          baseline_gate_statuses: { "repo-ci": "fail" },
          post_fix_snapshot_id: null,
          validation: expect.objectContaining({ status: "failed" }),
        }),
        residual_risks: expect.arrayContaining([expect.any(String)]),
      }),
    ]);

    const second = await watchOnce(watchInput(harness));
    expect(second.status).toBe("quiet");
    await expect(
      harness.githubClient.getPullRequest({
        ...repository,
        pullNumber: harness.prNumber,
      }),
    ).resolves.toMatchObject({ state: "open", merged: false });
    expect(postedComments(harness.stub, harness.prNumber)).toHaveLength(1);
  });

  it("closes after a rerun of the same check fails again", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/check-runs", {
      ...repository,
      ref: harness.head,
      runs: [{ name: "unit test", conclusion: "failure" }],
    });
    await watchOnce(watchInput(harness));
    await control(harness.stub, "/__test/check-runs", {
      ...repository,
      ref: harness.head,
      runs: [{ name: "unit test", conclusion: "failure" }],
    });

    await watchOnce(watchInput(harness));

    await expect(
      harness.githubClient.getPullRequest({
        ...repository,
        pullNumber: harness.prNumber,
      }),
    ).resolves.toMatchObject({ state: "closed", merged: false });
    expect(await lifecycleEvents(harness.store)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "pr_closed_rejected",
          detail: expect.objectContaining({
            reason: "persistent_ci_failure",
          }),
        }),
      ]),
    );
  });

  it("proves remediation when a rerun of the failing check succeeds", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/check-runs", {
      ...repository,
      ref: harness.head,
      runs: [{ name: "unit test", conclusion: "failure" }],
    });
    await watchOnce(watchInput(harness));

    await control(harness.stub, "/__test/check-runs", {
      ...repository,
      ref: harness.head,
      runs: [{ name: "unit test", conclusion: "success" }],
    });
    expect((await watchOnce(watchInput(harness))).status).toBe("quiet");
    const proven = (await remediationEvidenceArtifacts(harness.store)).find(
      ({ status }) => status === "proven",
    );
    expect(proven).toMatchObject({
      status: "proven",
      proof: {
        baseline_gate_statuses: { "repo-ci": "fail" },
        post_fix_snapshot_id: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        target_improved: true,
        regressed_gate_ids: [],
        validation: {
          status: "passed",
          commands: ["unit test"],
          evidence_refs: [expect.stringMatching(/^github-check-run:/)],
        },
      },
    });
  });

  it("does not prove remediation evidence when only some baseline failures pass", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/check-runs", {
      ...repository,
      ref: harness.head,
      runs: [
        { name: "unit test", conclusion: "failure" },
        { name: "build", conclusion: "failure" },
      ],
    });
    await watchOnce(watchInput(harness));

    await control(harness.stub, "/__test/check-runs", {
      ...repository,
      ref: harness.head,
      runs: [{ name: "unit test", conclusion: "success" }],
    });
    await watchOnce(watchInput(harness));

    expect(
      (await remediationEvidenceArtifacts(harness.store)).map(
        ({ status }) => status,
      ),
    ).toEqual(["draft"]);
  });

  it("does not prove remediation evidence while a baseline failure is pending", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/check-runs", {
      ...repository,
      ref: harness.head,
      runs: [{ name: "unit test", conclusion: "failure" }],
    });
    await watchOnce(watchInput(harness));

    await control(harness.stub, "/__test/check-runs", {
      ...repository,
      ref: harness.head,
      runs: [
        { name: "unit test", status: "pending", conclusion: null },
        { name: "build", conclusion: "success" },
      ],
    });
    await watchOnce(watchInput(harness));

    expect(
      (await remediationEvidenceArtifacts(harness.store)).map(
        ({ status }) => status,
      ),
    ).toEqual(["draft"]);
  });

  it.each(["neutral", "skipped"])(
    "does not prove remediation evidence for a completed %s baseline check",
    async (conclusion) => {
      const harness = await createHarness();
      await control(harness.stub, "/__test/check-runs", {
        ...repository,
        ref: harness.head,
        runs: [{ name: "unit test", conclusion: "failure" }],
      });
      await watchOnce(watchInput(harness));

      await control(harness.stub, "/__test/check-runs", {
        ...repository,
        ref: harness.head,
        runs: [
          { name: "unit test", conclusion },
          { name: "build", conclusion: "success" },
        ],
      });
      await watchOnce(watchInput(harness));

      expect(
        (await remediationEvidenceArtifacts(harness.store)).map(
          ({ status }) => status,
        ),
      ).toEqual(["draft"]);
    },
  );

  it.each([
    { conclusion: "cancelled", state: "open" },
    { conclusion: "timed_out", state: "closed" },
    { conclusion: "action_required", state: "closed" },
  ])(
    "after a completed $conclusion rerun of a failing check the pull request is $state",
    async ({ conclusion, state }) => {
      const harness = await createHarness();
      await control(harness.stub, "/__test/check-runs", {
        ...repository,
        ref: harness.head,
        runs: [{ name: "unit test", conclusion: "failure" }],
      });
      await watchOnce(watchInput(harness));

      await control(harness.stub, "/__test/check-runs", {
        ...repository,
        ref: harness.head,
        runs: [
          { name: "unit test", conclusion },
          { name: "build", conclusion: "success" },
        ],
      });
      await watchOnce(watchInput(harness));

      await expect(
        harness.githubClient.getPullRequest({
          ...repository,
          pullNumber: harness.prNumber,
        }),
      ).resolves.toMatchObject({ state, merged: false });
    },
  );

  it("does not close when the same run id reappears after a blank pass", async () => {
    const harness = await createHarness();
    let checkPass = 0;
    const intermittentClient: GithubClient = {
      ...harness.githubClient,
      async listCheckRunsForRef() {
        checkPass += 1;
        const checkRuns =
          checkPass === 2
            ? []
            : [
                {
                  id: 91,
                  name: "unit test",
                  headSha: harness.head,
                  status: "completed" as const,
                  conclusion: "failure",
                  startedAt: "2026-01-01T00:00:00.000Z",
                  completedAt: "2026-01-01T00:00:01.000Z",
                },
              ];
        return { totalCount: checkRuns.length, checkRuns };
      },
    };

    await watchOnce(watchInput(harness, intermittentClient));
    expect(
      (await watchOnce(watchInput(harness, intermittentClient))).status,
    ).toBe("quiet");
    await watchOnce(watchInput(harness, intermittentClient));
    await expect(
      harness.githubClient.getPullRequest({
        ...repository,
        pullNumber: harness.prNumber,
      }),
    ).resolves.toMatchObject({ state: "open" });
    expect(postedComments(harness.stub, harness.prNumber)).toHaveLength(1);
  });

  // Exhaustive over a check run's conclusion and how many runs of it one head saw.
  it.each([
    { conclusion: "success", once: [], twice: [] },
    { conclusion: "neutral", once: [], twice: [] },
    { conclusion: "skipped", once: [], twice: [] },
    { conclusion: "cancelled", once: [], twice: [] },
    {
      conclusion: "failure",
      once: ["ci_failure_observed"],
      twice: ["pr_closed_rejected", "watch_ended"],
    },
    {
      conclusion: "timed_out",
      once: ["ci_failure_observed"],
      twice: ["pr_closed_rejected", "watch_ended"],
    },
  ])(
    "exhaustive: a $conclusion check run seen once and then twice on one head",
    async ({ conclusion, once, twice }) => {
      const harness = await createHarness();
      const actions = async () => {
        await control(harness.stub, "/__test/check-runs", {
          ...repository,
          ref: harness.head,
          append: true,
          runs: [{ name: "test", conclusion }],
        });
        return (await watchOnce(watchInput(harness))).actions.map(
          ({ type }) => type,
        );
      };

      expect(await actions()).toEqual(once);
      expect(await actions()).toEqual(twice);
      await expect(
        harness.githubClient.getPullRequest({
          ...repository,
          pullNumber: harness.prNumber,
        }),
      ).resolves.toMatchObject({
        state: twice.length === 0 ? "open" : "closed",
      });
    },
  );

  it("stays open when a second distinct check fails for the first time", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/check-runs", {
      ...repository,
      ref: harness.head,
      runs: [{ name: "unit test", conclusion: "failure" }],
    });
    await watchOnce(watchInput(harness));
    await control(harness.stub, "/__test/check-runs", {
      ...repository,
      ref: harness.head,
      append: true,
      runs: [{ name: "build", conclusion: "failure" }],
    });

    await watchOnce(watchInput(harness));

    await expect(
      harness.githubClient.getPullRequest({
        ...repository,
        pullNumber: harness.prNumber,
      }),
    ).resolves.toMatchObject({ state: "open" });
    expect(postedComments(harness.stub, harness.prNumber)).toHaveLength(2);
  });

  it("triages a failing commit status with no check run", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/commit-statuses", {
      ...repository,
      ref: harness.head,
      statuses: [{ context: "ci/circleci", state: "failure" }],
    });

    await expect(watchOnce(watchInput(harness))).resolves.toMatchObject({
      status: "actions_taken",
    });
    const comment = postedComments(harness.stub, harness.prNumber)[0];
    expect(
      String((comment?.body as Record<string, unknown> | undefined)?.body),
    ).toContain("ci/circleci");
    expect(await lifecycleEvents(harness.store)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "comment_posted",
          detail: expect.objectContaining({
            failingChecks: [
              expect.objectContaining({
                name: "ci/circleci",
                source: "commit_status",
              }),
            ],
          }),
        }),
      ]),
    );
  });

  it("keeps reconciling with a clear warning when the token cannot read check runs", async () => {
    const harness = await createHarness({ tokenKind: "fine-grained" });
    await control(harness.stub, "/__test/commit-statuses", {
      ...repository,
      ref: harness.head,
      statuses: [{ context: "ci/circleci", state: "failure" }],
    });
    const warnings: { code: string; message: string }[] = [];
    const warning = (code: string, message: string) => {
      warnings.push({ code, message });
    };

    await expect(
      watchOnce({ ...watchInput(harness), warning }),
    ).resolves.toMatchObject({ status: "actions_taken" });
    const comment = postedComments(harness.stub, harness.prNumber)[0];
    expect(
      String((comment?.body as Record<string, unknown> | undefined)?.body),
    ).toContain("ci/circleci");
    expect(warnings).toEqual([
      {
        code: "github_checks_unavailable",
        message: expect.stringContaining("Checks: read"),
      },
    ]);
  });

  it("records a merge and ends without making later GitHub calls", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/merge", {
      ...repository,
      pullNumber: harness.prNumber,
    });

    expect((await watchOnce(watchInput(harness))).status).toBe("actions_taken");
    expect(await lifecycleEvents(harness.store)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "pr_merged" }),
        expect.objectContaining({ kind: "watch_ended" }),
      ]),
    );
    const hitCount = harness.stub.getHits().length;
    expect((await watchOnce(watchInput(harness))).status).toBe("quiet");
    expect(harness.stub.getHits()).toHaveLength(hitCount);
    expect(
      derivePrState(await readPrLifecycleEvents(watchInput(harness))).phase,
    ).toBe("ended");
  });

  it("records a human close as a terminal rejection", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/close", {
      ...repository,
      pullNumber: harness.prNumber,
    });

    await watchOnce(watchInput(harness));

    expect(await lifecycleEvents(harness.store)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "pr_closed_rejected",
          runSpecDigest: "a".repeat(64),
          detail: expect.objectContaining({ reason: "closed_unmerged" }),
        }),
        expect.objectContaining({ kind: "watch_ended" }),
      ]),
    );
  });

  it("marks every family when the base branch advances", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/advance-base", {
      ...repository,
      branch: "main",
      tree: { src: { "model.ts": 'export const model = "acme/max-2";\n' } },
    });

    await expect(watchOnce(watchInput(harness))).resolves.toMatchObject({
      status: "actions_taken",
      phase: "reproving",
    });
    await watchOnce(watchInput(harness));

    const events = await lifecycleEvents(harness.store);
    expect(
      events.filter(
        ({ kind, detail }) =>
          kind === "reproof_started" &&
          typeof detail === "object" &&
          detail !== null &&
          !Array.isArray(detail) &&
          detail.reason === "base_branch_advanced",
      ),
    ).toHaveLength(1);
    expect(postedComments(harness.stub, harness.prNumber)).toHaveLength(1);
    const stored = await harness.store.get(verdictKey("project", familyId));
    expect(stored).not.toBeNull();
    expect(
      JSON.parse(Buffer.from(stored!.body).toString("utf8")),
    ).toMatchObject({
      reproof_requested: true,
      reproof_request_ids: [expect.stringMatching(/^base:/)],
    });
  });

  it("stays quiet when the base advances without touching a swapped file", async () => {
    const harness = await createHarness();
    await control(harness.stub, "/__test/advance-base", {
      ...repository,
      branch: "main",
      tree: { README: "advanced\n" },
    });

    await expect(watchOnce(watchInput(harness))).resolves.toMatchObject({
      status: "quiet",
    });
    expect(postedComments(harness.stub, harness.prNumber)).toHaveLength(0);
    const stored = await harness.store.get(verdictKey("project", familyId));
    expect(stored).not.toBeNull();
    expect(
      JSON.parse(Buffer.from(stored!.body).toString("utf8")),
    ).not.toHaveProperty("reproof_requested");
  });

  it("lets only one concurrent worker hold the fenced PR lock", async () => {
    const harness = await createHarness();
    let releaseFirst: (() => void) | undefined;
    let announceFirst: (() => void) | undefined;
    const firstEntered = new Promise<void>((resolve) => {
      announceFirst = resolve;
    });
    const firstCanContinue = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const blockedClient: GithubClient = {
      ...harness.githubClient,
      async getPullRequest(input) {
        announceFirst?.();
        await firstCanContinue;
        return harness.githubClient.getPullRequest(input);
      },
    };

    const first = watchOnce(watchInput(harness, blockedClient));
    await firstEntered;
    await expect(watchOnce(watchInput(harness))).resolves.toMatchObject({
      status: "lock_held",
      actions: [],
    });
    releaseFirst?.();
    await expect(first).resolves.toMatchObject({ status: "quiet" });
  });
});
