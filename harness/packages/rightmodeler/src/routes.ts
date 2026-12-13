import {
  createClaudeLoginProvider,
  createCodexLoginProvider,
  createProvider,
  type CreateProviderOptions,
  type ModelCatalogEntry,
  type PlanDefaultModel,
  type PlanProviderOptions,
  type PlanRouteKind,
  type ProviderClient,
} from "@rightmodeler/replay";

export type RouteKind = "api" | PlanRouteKind;

export const DEFAULT_PLAN_PRICE_LIST = "https://ai-gateway.vercel.sh/v1/models";

export interface RouteHandle {
  readonly label: string;
  readonly provider: ProviderClient;
  callable(): Promise<ModelCatalogEntry[]>;
  known(): Promise<ModelCatalogEntry[]>;
  // On a login: the model the user has set up as the CLI's default, and why
  // the route leaves out a model the CLI knows.
  defaultModel?(): Promise<PlanDefaultModel | undefined>;
  leftOutReason?(name: string): Promise<string | undefined>;
}

export function apiRoute(
  options: Omit<CreateProviderOptions, "providerId">,
): RouteHandle {
  const provider = createProvider({
    providerId: "configured-provider",
    ...options,
  });
  return {
    label: options.baseUrl,
    provider,
    callable: () => provider.listModels(),
    known: () => provider.listModels(),
  };
}

export function planRoute(
  kind: PlanRouteKind,
  options: PlanProviderOptions,
): RouteHandle {
  const provider =
    kind === "codex-login"
      ? createCodexLoginProvider(options)
      : createClaudeLoginProvider(options);
  return {
    label: `the ${kind} price list ${options.priceList}`,
    provider,
    callable: () => provider.listModels(),
    known: () => provider.knownModels(),
    defaultModel: () => provider.defaultModel(),
    leftOutReason: (name) => provider.leftOutReason(name),
  };
}
