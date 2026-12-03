import { fileURLToPath } from "node:url";
import { mergeConfig } from "vitest/config";
import root from "../../vitest.config.js";

export default mergeConfig(root, {
  resolve: {
    alias: {
      "@main": fileURLToPath(new URL("../../apps/desktop/src/main", import.meta.url)),
      "@renderer": fileURLToPath(new URL("../../apps/desktop/src/renderer/src", import.meta.url)),
      "@shared": fileURLToPath(new URL("../../apps/desktop/src/shared", import.meta.url)),
    },
  },
  test: { include: ["tests/server-client/**/*.test.ts"], fileParallelism: false },
});
