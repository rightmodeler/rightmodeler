import { createServer } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { modelIdsDigest } from "./pipeline.js";
import { apiRoute } from "./routes.js";

// Exhaustive over small model lists: ids from a set of four, each set served in two
// orders, with and without a duplicate, at two prices, on one page or two. The list is
// read through the real API route, so paging and parsing are the ones a run uses.

const ids = ["acme/a-1", "acme/b-1", "beta/c-1", "beta/d-1"];
const apiKeyEnv = "RIGHTMODELER_MODEL_IDS_DIGEST_TEST_KEY";
const lists = new Map<string, { data: object[]; pages: 1 | 2 }>();
let port = 0;
const server = createServer((request, response) => {
  const url = new URL(request.url!, "http://127.0.0.1");
  const [, name] = url.pathname.split("/");
  const list = lists.get(name!)!;
  const split = list.pages === 1 ? list.data.length : 1;
  const second = url.searchParams.get("page") === "2";
  response.writeHead(200, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      object: "list",
      data: second ? list.data.slice(split) : list.data.slice(0, split),
      links: {
        next:
          !second && split < list.data.length ? `/${name}/models?page=2` : null,
      },
    }),
  );
});

beforeAll(async () => {
  process.env[apiKeyEnv] = "test-key";
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

function subsets(): string[][] {
  return Array.from({ length: 2 ** ids.length }, (_, mask) =>
    ids.filter((_, index) => (mask & (1 << index)) !== 0),
  );
}

function entry(id: string, price: string) {
  return {
    id,
    context_length: 128_000,
    pricing: { prompt: price, completion: price },
  };
}

describe("modelIdsDigest (exhaustive over small model lists)", () => {
  it("changes exactly when the set of ids changes, never with order, duplicates, prices or paging", async () => {
    const digestsBySet = new Map<string, Set<string>>();
    let served = 0;
    for (const set of subsets()) {
      for (const reversed of [false, true]) {
        for (const duplicate of [false, true]) {
          for (const price of ["0.000001", "0.000002"]) {
            for (const pages of [1, 2] as const) {
              const order = reversed ? [...set].reverse() : set;
              const withDuplicate =
                duplicate && order.length > 0 ? [...order, order[0]!] : order;
              const name = `list${served}`;
              served += 1;
              lists.set(name, {
                data: withDuplicate.map((id) => entry(id, price)),
                pages,
              });
              const known = await apiRoute({
                baseUrl: `http://127.0.0.1:${port}/${name}`,
                apiKeyEnv,
              }).known();
              expect(known.map(({ id }) => id)).toEqual(withDuplicate);
              const key = set.join(",");
              const digests = digestsBySet.get(key) ?? new Set<string>();
              digests.add(modelIdsDigest(known));
              digestsBySet.set(key, digests);
              await new Promise((resolve) => setImmediate(resolve));
            }
          }
        }
      }
    }
    expect(served).toBe(16 * 16);
    // One digest per set of ids, whatever the order, duplicates, prices and paging.
    for (const [set, digests] of digestsBySet)
      expect(digests.size, set).toBe(1);
    // Distinct sets never share a digest, so one added or removed id always changes it.
    const all = [...digestsBySet.values()].map((digests) => [...digests][0]);
    expect(new Set(all).size).toBe(16);
  });
});
