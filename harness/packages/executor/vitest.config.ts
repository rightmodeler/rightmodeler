import { configDefaults, defineConfig } from "vitest/config";

// vitest 4 no longer excludes dist, where tsc writes compiled copies of these test files.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, "**/dist/**"] },
});
