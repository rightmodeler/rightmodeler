import assert from "node:assert/strict";
import { test } from "node:test";

import {
  bundledPackages,
  packedFindings,
  shippedAdvisories,
} from "./audit-shipped.mjs";

// A made-up metafile: two third-party packages (one scoped) and workspace source.
const metafile = {
  outputs: {
    "dist-bundle.staging/cli.js": {
      inputs: {
        "src/cli.ts": {},
        "../core/dist/index.js": {},
        "../../../node_modules/.pnpm/zod@4.6.7/node_modules/zod/v4/core/core.js":
          {},
        "../../../node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js": {},
        "../../../node_modules/.pnpm/@scope+lib@1.2.0/node_modules/@scope/lib/dist/a.js":
          {},
      },
    },
  },
};
const versions = {
  "../../../node_modules/.pnpm/zod@4.6.7/node_modules/zod": "4.6.7",
  "../../../node_modules/.pnpm/@scope+lib@1.2.0/node_modules/@scope/lib":
    "1.2.0",
};
const readManifest = (directory) => ({
  name: directory.split("node_modules/").at(-1),
  version: versions[directory],
});
const packages = bundledPackages(metafile, readManifest);

function advisory(id, name, ...installed) {
  return {
    id,
    module_name: name,
    severity: "high",
    title: `made-up advisory ${id}`,
    github_advisory_id: `GHSA-${id}`,
    findings: installed.map((version) => ({ version })),
  };
}

test("lists each third-party package once, with workspace source left out", () => {
  assert.deepEqual(packages, [
    { name: "@scope/lib", version: "1.2.0" },
    { name: "zod", version: "4.6.7" },
  ]);
});

test("a vulnerable version that is bundled fails", () => {
  const found = shippedAdvisories(packages, {
    advisories: { 1: advisory(1, "zod", "4.6.7", "3.0.0") },
  });
  assert.deepEqual(found, [
    {
      package: "zod@4.6.7",
      severity: "high",
      advisory: "GHSA-1",
      title: "made-up advisory 1",
    },
  ]);
});

test("a vulnerable version that is not bundled passes", () => {
  const audit = {
    advisories: {
      2: advisory(2, "zod", "3.0.0"),
      3: advisory(3, "vitest", "4.1.12"),
    },
  };
  assert.deepEqual(shippedAdvisories(packages, audit), []);
});

test("a patched bundled version passes", () => {
  const audit = { advisories: { 4: advisory(4, "@scope/lib", "1.1.0") } };
  assert.deepEqual(shippedAdvisories(packages, audit), []);
});

test("an audit result without an advisory list fails closed", () => {
  assert.throws(() => shippedAdvisories(packages, { error: { code: "E" } }));
  assert.throws(() => packedFindings({ error: { code: "E" } }));
});

test("any npm audit finding in the installed tarball fails", () => {
  const clean = {
    vulnerabilities: {},
    metadata: { vulnerabilities: { total: 0 } },
  };
  assert.deepEqual(packedFindings(clean), []);
  const found = packedFindings({
    vulnerabilities: {
      undici: {
        name: "undici",
        severity: "moderate",
        range: "<8.12.2",
        via: [
          {
            url: "https://github.com/advisories/GHSA-made-up",
            title: "made up",
          },
        ],
      },
    },
    metadata: { vulnerabilities: { total: 1 } },
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].advisory, "GHSA-made-up");
});
