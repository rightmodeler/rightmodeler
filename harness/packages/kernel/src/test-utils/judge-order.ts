import type { ModelCatalogEntry } from "@rightmodeler/core";

// The judge ranking's sum of three percentiles (release date, context, input
// plus output price), written out again so tests can compare pickJudges with
// it. Models that require reasoning go last. Input: eligible models only.
export function sumOrder(models: readonly ModelCatalogEntry[]): string[] {
  const raw = models.map((model) => ({
    id: model.id,
    recency: model.releasedAt ?? 0,
    context: model.contextLength,
    price: (model.pricing?.input ?? 0) + (model.pricing?.output ?? 0),
    requiresReasoning: model.requiresReasoning === true,
  }));
  const percentile = (value: number, values: readonly number[]): number => {
    const ranked = [...new Set(values.filter((item) => item > 0))].sort(
      (left, right) => left - right,
    );
    return value <= 0 || ranked.length === 0
      ? 0
      : (ranked.indexOf(value) + 1) / ranked.length;
  };
  const scored = raw.map((item) => ({
    ...item,
    strength:
      percentile(
        item.recency,
        raw.map(({ recency }) => recency),
      ) +
      percentile(
        item.context,
        raw.map(({ context }) => context),
      ) +
      percentile(
        item.price,
        raw.map(({ price }) => price),
      ),
  }));
  const keys = (item: (typeof scored)[number]) => [
    item.strength,
    item.recency,
    item.context,
    item.price,
  ];
  scored.sort((left, right) => {
    const [a, b] = [keys(left), keys(right)];
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return a[index]! > b[index]! ? -1 : 1;
    }
    return left.id === right.id ? 0 : left.id > right.id ? -1 : 1;
  });
  return [
    ...scored.filter((item) => !item.requiresReasoning),
    ...scored.filter((item) => item.requiresReasoning),
  ].map(({ id }) => id);
}
