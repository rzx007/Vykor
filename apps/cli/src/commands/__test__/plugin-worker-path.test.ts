import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { resolveCliPluginWorkerPath } from "../plugin-worker-path.js";

describe("CLI plugin worker path", () => {
  it("uses the worker in the CLI distribution directory", () => {
    const entry = resolve("fixture/apps/cli/dist/index.js");
    expect(resolveCliPluginWorkerPath(pathToFileURL(entry).href)).toBe(
      resolve("fixture/apps/cli/dist/plugin-worker.mjs"),
    );
  });

  it("returns the worker path without requiring dist during ordinary source startup", () => {
    const sourceEntry = resolve("fixture/apps/cli/src/commands/daemon.ts");
    expect(resolveCliPluginWorkerPath(pathToFileURL(sourceEntry).href)).toBe(
      resolve("fixture/apps/cli/dist/plugin-worker.mjs"),
    );
  });
});
