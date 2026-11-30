import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeNativeAppFixture } from "../../__test__/helpers/native-app.js";
import { installLocalNativePlugin } from "../installer.js";
import { readInstalledPluginStore, updateInstalledPluginStore } from "../store.js";
import { verifyInstalledNativePlugin, verifyInstalledPluginSnapshot } from "../verify.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "vk-app-verify-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function install(link = false) {
  const sourcePath = join(root, "source");
  await writeNativeAppFixture(sourcePath);
  const storePath = join(root, "installed.json");
  const installed = await installLocalNativePlugin({ sourcePath, scope: "user", cwd: root, storePath, link,
    cacheDir: join(root, "cache"), approvedPermissions: ["ui:invoke-own-tools", "ui:render"] });
  if (installed.status !== "installed") throw new Error("expected installed App fixture");
  return { record: installed.record, storePath };
}

describe("verifyInstalledNativePlugin App", () => {
  it("verifies an approved App snapshot even after its source is removed", async () => {
    const { record } = await install();
    await rm(join(root, "source"), { recursive: true });
    expect((await verifyInstalledNativePlugin(record)).status).toBe("valid");
  });

  it("refuses obsolete authorization requests without silently granting App capabilities", async () => {
    const { record, storePath } = await install();
    await updateInstalledPluginStore(storePath, store => {
      store.plugins[`user::${record.id}`]!.requestedPermissions = [];
      store.plugins[`user::${record.id}`]!.approvedPermissions = [];
    });
    const old = (await readInstalledPluginStore(storePath)).plugins[`user::${record.id}`]!;
    const result = await verifyInstalledNativePlugin(old);
    expect(result.status).toBe("invalid");
    expect(result.diagnostics[0]?.code).toBe("plugin_installation_permissions_mismatch");
    expect((await readInstalledPluginStore(storePath)).plugins[`user::${record.id}`]!.approvedPermissions).toEqual([]);
  });

  it("allows verified static bytes after invoke approval is revoked and rejects a changed snapshot", async () => {
    const { record } = await install();
    const renderOnly = { ...record, approvedPermissions: ["ui:render"] };
    const missing = await verifyInstalledNativePlugin(renderOnly);
    expect(missing.status).toBe("invalid");
    expect(missing).not.toHaveProperty("plugin");
    expect(missing.diagnostics[0]?.code).toBe("plugin_permissions_not_approved");
    await expect(verifyInstalledPluginSnapshot(renderOnly)).resolves.toMatchObject({
      status: "valid", packageDigest: record.behaviorDigest,
    });
    await writeFile(join(record.cachePath, "ui", "panel.html"), "<!doctype html><p>Changed</p>");
    const changed = await verifyInstalledPluginSnapshot(renderOnly);
    expect(changed.status).toBe("invalid");
    expect(changed).not.toHaveProperty("plugin");
    expect(changed.diagnostics[0]?.code).toBe("plugin_content_digest_mismatch");
  });

  it("computes a current digest for linked files and refuses to reopen an older snapshot", async () => {
    const { record } = await install(true);
    expect(record.behaviorDigest).toBeUndefined();
    const original = await verifyInstalledPluginSnapshot(record);
    if (original.status !== "valid") throw new Error("expected valid linked package");
    await writeFile(join(record.cachePath, "tools/index.mjs"), "updated");
    const latest = await verifyInstalledPluginSnapshot(record);
    expect(latest).toMatchObject({ status: "valid", packageDigest: expect.any(String) });
    if (latest.status === "valid") expect(latest.packageDigest).not.toBe(original.packageDigest);
    await expect(verifyInstalledPluginSnapshot(record, original.packageDigest)).resolves.toMatchObject({ status: "invalid" });
  });
});
