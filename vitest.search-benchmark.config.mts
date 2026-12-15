import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/benchmarks/search.benchmark.ts"],
    testTimeout: 180_000,
  },
});
