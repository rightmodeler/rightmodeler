import { configDefaults, defineConfig } from "vitest/config";

// The exhaustive and swarm suites here are CPU bound and shared runners vary severalfold in
// speed, so the timeout is a hang guard only, sized so slow machines are never failed for it.
export default defineConfig({
  test: {
    testTimeout: 60_000,
    // vitest 4 no longer excludes dist, where tsc writes compiled copies of these test files.
    exclude: [...configDefaults.exclude, "**/dist/**"],
  },
});
