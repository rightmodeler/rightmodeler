export interface ModelPricing {
  input: number;
  output: number;
}

export interface ModelCatalogEntry {
  id: string;
  family: string;
  contextLength: number;
  pricing: ModelPricing | null;
  supportsTools: boolean;
  supportsStructuredOutput: boolean;
  releasedAt?: number | null;
  maxOutputTokens?: number | null;
  outputModalities?: readonly string[];
  requiresReasoning?: boolean;
  // The list marks the model as one that reasons before it answers; set only when true.
  reasons?: boolean;
}

export function blendedPrice(
  model: Pick<ModelCatalogEntry, "pricing">,
): number | null {
  if (model.pricing === null) return null;
  // Rounded to twelve significant digits: two prices that differ only by
  // floating-point noise are the same list price, and real list prices
  // differ by far more.
  return Number(
    ((3 * model.pricing.input + model.pricing.output) / 4).toPrecision(12),
  );
}

// The one list-price comparison that decides whether a candidate is report
// only. Unknown when either price is missing, so callers must decide what an
// unknown price means instead of treating it as cheaper.
export function costsMoreThanRecorded(
  candidatePricing: ModelPricing | null | undefined,
  recordedPricing: ModelPricing | null | undefined,
): boolean | undefined {
  const candidate = blendedPrice({ pricing: candidatePricing ?? null });
  const recorded = blendedPrice({ pricing: recordedPricing ?? null });
  if (candidate === null || recorded === null) return undefined;
  return candidate > recorded;
}

// A gateway lists a service tier of a model under the model's id plus one of
// these suffixes, and answers it as that model at another speed or price.
const SERVICE_TIER_SUFFIX =
  /(?:-fast|[-:]batch|-highspeed|-ultraspeed|-ultrafast)$/u;

// The base model's id when this id is a service tier of a listed model.
export function serviceTierBase(
  id: string,
  ids: ReadonlySet<string>,
): string | undefined {
  const base = id.replace(SERVICE_TIER_SUFFIX, "");
  return base !== id && ids.has(base) ? base : undefined;
}

// Drops every service tier whose base model is listed too; a tier listed on
// its own is a model like any other.
export function withoutServiceTiers(
  catalog: readonly ModelCatalogEntry[],
): ModelCatalogEntry[] {
  const ids = new Set(catalog.map(({ id }) => id));
  return catalog.filter(({ id }) => serviceTierBase(id, ids) === undefined);
}

export function catalogFamily(modelId: string): string {
  const segments = modelId.split("/");
  return segments.length < 2 ? modelId : segments[segments.length - 2]!;
}

export function canonicalModelName(modelId: string): string {
  return modelId
    .split("/")
    .at(-1)!
    .toLowerCase()
    .replace(/-\d{8}$/u, "")
    .replaceAll(".", "-");
}
