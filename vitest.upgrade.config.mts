import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    environment: "node",
    include: ["tests/upgrade/logic-upgrade.test.ts"],
    fileParallelism: false,
    silent: false,
    reporters: ["verbose"],
    silent: false,
    reporters: ["verbose"],
    testTimeout: 90_000,
  },
});
