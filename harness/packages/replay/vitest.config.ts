import { configDefaults, defineConfig } from "vitest/config";

// Suites here run real subprocesses and containers. The timeout is a hang guard only, sized
// so even very slow machines are never failed for taking their time.
export default defineConfig({
  test: {
    testTimeout: 120_000,
    // vitest 4 no longer excludes dist, where tsc writes compiled copies of these test files.
    exclude: [...configDefaults.exclude, "**/dist/**"],
  },
});
