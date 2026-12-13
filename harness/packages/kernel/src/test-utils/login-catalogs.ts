import type { ModelCatalogEntry } from "@rightmodeler/core";

// The selection domain of a judge on a subscription login: the login's catalog
// holds one vendor only, with one to three models. A candidate and a recorded
// model are each a model of that catalog, another model of the same vendor, or
// a model of another vendor.

const loginModels: readonly ModelCatalogEntry[] = [
  {
    id: "openai/gpt-a",
    family: "openai",
    contextLength: 200_000,
    pricing: { input: 0.000_005, output: 0.000_03 },
    supportsTools: false,
    supportsStructuredOutput: false,
    releasedAt: 30,
  },
  {
    id: "openai/gpt-b",
    family: "openai",
    contextLength: 400_000,
    pricing: { input: 0.000_002, output: 0.000_01 },
    supportsTools: false,
    supportsStructuredOutput: false,
    releasedAt: 20,
  },
  {
    id: "openai/gpt-c",
    family: "openai",
    contextLength: 100_000,
    pricing: { input: 0.000_000_2, output: 0.000_001_2 },
    supportsTools: false,
    supportsStructuredOutput: false,
    releasedAt: 10,
    requiresReasoning: true,
  },
];

export interface LoginJudgeCell {
  readonly name: string;
  readonly catalog: readonly ModelCatalogEntry[];
  readonly candidate: { readonly id: string; readonly family: string };
  readonly recorded: { readonly id: string; readonly family: string };
}

export function loginJudgeCells(): LoginJudgeCell[] {
  const cells: LoginJudgeCell[] = [];
  for (let size = 1; size <= loginModels.length; size += 1) {
    const catalog = loginModels.slice(0, size);
    const sides = [
      ...catalog.map(({ id, family }) => ({ id, family })),
      { id: "openai/gpt-other", family: "openai" },
      { id: "acme/large-1", family: "acme" },
    ];
    for (const candidate of sides) {
      for (const recorded of sides) {
        cells.push({
          name: `${size} models, candidate ${candidate.id}, recorded ${recorded.id}`,
          catalog,
          candidate,
          recorded,
        });
      }
    }
  }
  return cells;
}
