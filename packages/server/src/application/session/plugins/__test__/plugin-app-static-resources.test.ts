import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { getInstalledPluginStorePath } from "@vykor/host-config";
import { installLocalNativePlugin, loadNativeAppMetadata, updateInstalledPluginStore } from "@vykor/plugins";
import type { PluginAppRecord } from "@vykor/domain-contracts/plugin-apps";
import type { SessionRecord } from "@vykor/domain-contracts/sessions";
import { writeNativeAppFixture } from "../../../../../../plugins/src/__test__/helpers/native-app.js";
import { verifiedStaticAppResources } from "../plugin-app-static-resources.js";

it("reads the saved Native App after tool revocation only while its content identity and render approval match", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "app-static-read-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", join(cwd, "config"));
  try {
    const source = await writeNativeAppFixture(join(cwd, "source"));
    const installed = await installLocalNativePlugin({ sourcePath: source.root, scope: "user", cwd,
      approvedPermissions: ["ui:invoke-own-tools", "ui:render"] });
    if (installed.status !== "installed") throw new Error("fixture installation failed");
    const { record } = installed;
    const metadata = (await loadNativeAppMetadata(source)).value![0]!;
    const session: SessionRecord = {
      id: "session", title: "", model: "test", cwd, status: "idle", metadata: {}, createdAt: 0, updatedAt: 0,
    };
    const saved: PluginAppRecord = {
      id: "app", sessionId: session.id, pluginId: record.id, pluginVersion: record.currentVersion,
      pluginDigest: record.behaviorDigest!, definitionDigest: metadata.definitionDigest, backendId: "editor",
      backendKind: "native-tools", resourceUri: "ui://example.app-fixture/editor.html", origin: { kind: "surface", surfaceId: "editor" },
      logicalKey: "editor", status: "open", controlRevision: 0, createdAt: 0, updatedAt: 0,
    };

    const storePath = getInstalledPluginStorePath();
    await updateInstalledPluginStore(storePath, store => {
      store.plugins[`user::${record.id}`]!.approvedPermissions = ["ui:render"];
    });
    const resources = await verifiedStaticAppResources(session, saved);
    expect((await resources?.readResource(saved.resourceUri))?.contents[0]).toMatchObject({ text: "<!doctype html><p>App</p>" });
    await expect(verifiedStaticAppResources(session, { ...saved, pluginDigest: "0".repeat(64) })).resolves.toBeUndefined();
    await updateInstalledPluginStore(storePath, store => {
      store.plugins[`user::${record.id}`]!.approvedPermissions = [];
    });
    await expect(verifiedStaticAppResources(session, saved)).resolves.toBeUndefined();
    await updateInstalledPluginStore(storePath, store => {
      store.plugins[`user::${record.id}`]!.approvedPermissions = ["ui:render"];
    });
    await writeFile(join(record.cachePath, "tools/index.mjs"), "changed");
    await expect(verifiedStaticAppResources(session, saved)).resolves.toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
});
