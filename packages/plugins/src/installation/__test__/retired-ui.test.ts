import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { writeNativeUiFixture } from "../../__test__/helpers/native-ui.js";
import { computePluginBehaviorDigest } from "../cache.js";
import { verifyInstalledNativePlugin } from "../verify.js";
import { installLocalNativePlugin } from "../installer.js";
import type { InstalledPluginRecord } from "../store.js";

it("rejects both an intact installed package with its original approvals and a new import", async () => {
  const root = await mkdtemp(join(tmpdir(), "retired-plugin-"));
  try {
    const plugin = await writeNativeUiFixture(root);
    await writeFile(join(root, "ui/manifest.json"), "not JSON: must not be parsed");
    const requested = ["ui:invoke-own-tools", "ui:render"];
    const record: InstalledPluginRecord = { id: plugin.manifest.id, currentVersion: plugin.manifest.version, scope: "user", enabled: true,
      cachePath: root, behaviorDigest: await computePluginBehaviorDigest(root), origin: "native", requestedPermissions: requested,
      approvedPermissions: requested, installedAt: "original", updatedAt: "original" };
    const checked = await verifyInstalledNativePlugin(record);
    expect(checked.status).toBe("invalid");
    expect(checked).not.toHaveProperty("plugin");
    expect(checked.diagnostics).toEqual([expect.objectContaining({ severity: "error", code: "plugin_ui_retired" })]);
    const imported = await installLocalNativePlugin({ sourcePath: root, cwd: root, scope: "user", approvedPermissions: requested, storePath: join(root, "installed.json") });
    expect(imported.status).toBe("invalid");
    expect(imported.diagnostics).toEqual(checked.diagnostics);
  } finally { await rm(root, { recursive: true, force: true }); }
});
