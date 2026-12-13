import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The npm package bundles its dependencies into dist-bundle/cli.js, so neither a user's
// npm audit nor pnpm audit --prod sees them. This lists the third-party packages inside the
// bundle (from the metafile build.mjs writes) and fails when pnpm audit reports an advisory
// for one of those exact versions. With --packed it also installs the packed tarball into an
// empty folder and fails on anything npm audit reports there, which is what a user sees.

const repoRoot = resolve(fileURLToPath(import.meta.url), "../..");
const cliRoot = join(repoRoot, "harness/packages/rightmodeler");
const metafilePath = join(cliRoot, "dist/bundle-meta.json");

// The directory of the package that holds a bundled file, or null for workspace source.
function packageDirectory(input) {
  const parts = input.split(/[\\/]/);
  const at = parts.lastIndexOf("node_modules");
  if (at === -1) return null;
  const length = parts[at + 1].startsWith("@") ? 2 : 1;
  return parts.slice(0, at + 1 + length).join("/");
}

export function bundledPackages(metafile, readManifest) {
  const directories = new Set();
  for (const output of Object.values(metafile.outputs)) {
    for (const input of Object.keys(output.inputs)) {
      const directory = packageDirectory(input);
      if (directory) directories.add(directory);
    }
  }
  const packages = new Map();
  for (const directory of directories) {
    const { name, version } = readManifest(directory);
    packages.set(`${name}@${version}`, { name, version });
  }
  return [...packages.values()].sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
  );
}

// Advisories from pnpm audit --json whose package and installed version are bundled.
export function shippedAdvisories(packages, audit) {
  if (typeof audit?.advisories !== "object" || audit.advisories === null) {
    throw new Error("pnpm audit returned no advisory list");
  }
  const shipped = new Set(packages.map((p) => `${p.name}@${p.version}`));
  const found = new Map();
  for (const advisory of Object.values(audit.advisories)) {
    for (const { version } of advisory.findings ?? []) {
      const key = `${advisory.module_name}@${version}`;
      if (!shipped.has(key)) continue;
      found.set(`${advisory.id} ${key}`, {
        package: key,
        severity: advisory.severity,
        advisory: advisory.github_advisory_id ?? String(advisory.id),
        title: advisory.title,
      });
    }
  }
  return [...found.values()];
}

// Findings from npm audit --json in a folder that holds only the installed tarball.
export function packedFindings(audit) {
  if (
    typeof audit?.vulnerabilities !== "object" ||
    typeof audit?.metadata?.vulnerabilities?.total !== "number"
  ) {
    throw new Error("npm audit returned no vulnerability report");
  }
  return Object.values(audit.vulnerabilities).map((entry) => ({
    package: `${entry.name} ${entry.range}`,
    severity: entry.severity,
    advisory: entry.via
      .map((via) => (typeof via === "string" ? via : via.url.split("/").pop()))
      .join(" "),
    title: entry.via
      .map((via) => (typeof via === "string" ? `via ${via}` : via.title))
      .join("; "),
  }));
}

// npm and pnpm are .cmd shims on Windows, which only a shell can start.
function run(command, cwd) {
  const result = spawnSync(command, {
    cwd,
    shell: true,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

function parse(label, result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(
      `${label} printed no JSON (exit ${result.status}):\n${result.stderr}`,
    );
  }
}

function fail(heading, rows) {
  console.error(heading);
  for (const row of rows) {
    console.error(
      `  ${row.package}  ${row.severity}  ${row.advisory}  ${row.title}`,
    );
  }
  process.exit(1);
}

function auditBundle() {
  const metafile = JSON.parse(readFileSync(metafilePath, "utf8"));
  const packages = bundledPackages(metafile, (directory) =>
    JSON.parse(readFileSync(join(cliRoot, directory, "package.json"), "utf8")),
  );
  if (packages.length === 0) {
    throw new Error(`no third-party package found in ${metafilePath}`);
  }
  const audit = parse("pnpm audit", run("pnpm audit --json", repoRoot));
  const found = shippedAdvisories(packages, audit);
  if (found.length > 0) {
    fail(
      `${found.length} known advisory(ies) in code bundled into cli.js:`,
      found,
    );
  }
  return packages;
}

function auditPacked() {
  const folder = mkdtempSync(join(tmpdir(), "rightmodeler-audit-"));
  try {
    const packed = parse(
      "npm pack",
      run(
        `npm pack "${join(cliRoot, "dist/publish")}" --json --ignore-scripts --pack-destination .`,
        folder,
      ),
    );
    writeFileSync(join(folder, "package.json"), '{ "private": true }\n');
    const install = run(
      `npm install ./${packed[0].filename} --ignore-scripts --no-audit --no-fund`,
      folder,
    );
    if (install.status !== 0) {
      throw new Error(`npm install of the tarball failed:\n${install.stderr}`);
    }
    const found = packedFindings(
      parse("npm audit", run("npm audit --json", folder)),
    );
    if (found.length > 0) {
      fail(
        `${found.length} package(s) with a known advisory in the installed tarball:`,
        found,
      );
    }
    return packed[0].filename;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const packages = auditBundle();
  const list = packages.map((p) => `${p.name}@${p.version}`).join(", ");
  let summary = `${packages.length} bundled packages, none with a known advisory: ${list}`;
  if (process.argv.includes("--packed")) {
    summary += `; ${auditPacked()} installs with no npm audit finding`;
  }
  console.log(summary);
}
