import { afterEach, beforeEach, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { MarketplaceRepository } from "@vykor/plugin-sources";
import {
  installLocalNativePlugin,
  readInstalledPluginStore,
  withPluginInstallationLock,
} from "@vykor/plugins";
import { zipPluginFixture } from "../../../../../test-helpers/plugin-archive-fixture.js";
import { createServiceRoutes } from "../../../../http/routes/service.js";
import { PluginInUseError, type PluginInstallLifecycle } from "../../../plugins/plugin-publication.js";
import { createMarketplaceService } from "../marketplace-service.js";
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "market-install-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
async function fixture(manifestName = "market", displayName?: string) {
  const archive = zipPluginFixture({
    ".vykor-plugin/plugin.json": JSON.stringify({
      schemaVersion: 3,
      id: "example.market",
      name: manifestName,
      version: "1.0.0",
      permissions: { network: ["https://example.com"] },
      components: { skills: ["./skills/demo"] },
    }),
    "skills/demo/SKILL.md":
      "---\nname: demo\ndescription: A useful skill\n---\nRead this note.\n",
  });
  const item = {
    id: "example.market",
    name: "market",
    displayName,
    version: "1.0.0",
    category: "productivity",
    componentTypes: ["skills"],
    artifact: {
      url: "https://plugins.example/plugin.zip",
      size: archive.length,
      sha256: createHash("sha256").update(archive).digest("hex"),
    },
    requires: { host: ">=1.2.20" },
    source: {
      repository: "https://github.com/example/plugins",
      commit: "a".repeat(40),
      path: "plugin",
    },
  };
  const repository = new MarketplaceRepository({
    directory: join(root, "sources"),
    request: async (url) => ({
      status: 200,
      headers: {},
      body: Readable.from([
        url.pathname.endsWith(".zip")
          ? archive
          : Buffer.from(
              JSON.stringify({
                schemaVersion: 1,
                id: "market",
                name: "Example",
                owner: { name: "Example" },
                plugins: [item],
              }),
            ),
      ]),
    }),
  });
  const source = await repository.addSource(
    "https://plugins.example/marketplace.json",
  );
  const options = {
    repository,
    storePath: join(root, "installed.json"),
    cacheDir: join(root, "cache"),
    hostVersion: "1.2.20",
    nodeVersion: "24.0.0",
  };
  const service = createMarketplaceService(options);
  const selection = {
    cwd: root,
    sourceId: source.id,
    pluginId: item.id,
    version: item.version,
  };
  return { service, options, repository, source, selection };
}
it("rejects a v3 archive whose name matches neither the catalog title nor the package name", async () => {
  const f = await fixture("冒名插件", "研究与写作");
  await expect(f.service.preview(f.selection)).rejects.toThrow("实际插件身份与市场目录不一致");
});
it("previews real permissions, rejects unapproved install, and commits a durable idempotent receipt", async () => {
  const f = await fixture("研究与写作", "研究与写作");
  const preview = await f.service.preview(f.selection);
  expect(preview.requestedPermissions).toEqual(["network:https://example.com"]);
  expect(preview.approvalRequired).toBe(true);
  const denied = await f.service.install({
    cwd: root,
    candidateId: preview.candidateId,
    operationId: "denied-operation",
    approvedPermissions: [],
  });
  expect(denied.status).toBe("failed");
  expect(
    Object.keys((await readInstalledPluginStore(f.options.storePath)).plugins),
  ).toHaveLength(0);
  const input = {
    cwd: root,
    candidateId: preview.candidateId,
    operationId: "valid-operation",
    approvedPermissions: preview.requestedPermissions,
  };
  const installed = await f.service.install(input);
  expect(installed.status).toBe("installed");
  const record = (await readInstalledPluginStore(f.options.storePath)).plugins[
    "user::example.market"
  ]!;
  expect(record.provenance?.sourceId).toBe(f.source.id);
  const restarted = createMarketplaceService(f.options);
  expect(await restarted.operation(input.operationId)).toMatchObject({
    status: "installed",
    pluginId: "example.market",
  });
  expect(await restarted.install(input)).toMatchObject({ status: "installed" });
  await expect(
    restarted.install({ ...input, cwd: join(root, "other") }),
  ).rejects.toThrow();
});
it("notifies after the marketplace commit once and preserves the receipt if the notification fails", async () => {
  const f = await fixture();
  const preview = await f.service.preview(f.selection);
  const operationId = "refresh-operation";
  const snapshotsAtRefresh: Awaited<ReturnType<typeof readInstalledPluginStore>>[] = [];
  const app = createServiceRoutes({
    pluginInstallLifecycle: {
      async onAdded() {
        snapshotsAtRefresh.push(await readInstalledPluginStore(f.options.storePath));
        throw new Error("could not notify runtime");
      },
    },
    pluginService: {
      marketplace: f.service,
      list: async () => ({ plugins: [], warnings: [] }),
      setEnabled: async () => ({ message: "unused" }),
    },
    control: {} as Parameters<typeof createServiceRoutes>[0]["control"],
  });
  const request = () => app.request("/plugins/marketplace/install", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: root, candidateId: preview.candidateId, operationId, approvedPermissions: preview.requestedPermissions }),
  });

  const response = await request();
  expect(response.status).toBe(200);
  const receipt = await response.json();
  expect(receipt).toMatchObject({ operationId, status: "installed" });
  expect(await (await app.request(`/plugins/marketplace/operations/${operationId}`)).json()).toEqual(receipt);
  expect(await (await request()).json()).toEqual(receipt);
  expect(snapshotsAtRefresh).toMatchObject([{
    plugins: { "user::example.market": { currentVersion: "1.0.0" } },
    installOperations: { [operationId]: { status: "installed" } },
  }]);
});
it("preserves the old record and lets another plugin install while the target stop is pending", async () => {
  const f = await fixture();
  const pluginKey = "user::example.market";
  const input = async (operationId: string) => {
    const preview = await f.service.preview(f.selection);
    return { cwd: root, operationId, candidateId: preview.candidateId, approvedPermissions: preview.requestedPermissions };
  };
  let mayStop = false;
  const stopping = Promise.withResolvers<void>();
  const finishStop = Promise.withResolvers<void>();
  const steps: string[] = [];
  const lifecycle: PluginInstallLifecycle = {
    async beforePublish({ action, pluginId, previous, verifyCurrent }) {
      expect(action).toBe("install");
      expect(pluginId).toBe(f.selection.pluginId);
      if (!previous) return;
      steps.push("check");
      if (!mayStop) throw new PluginInUseError();
      await verifyCurrent();
      stopping.resolve();
      await finishStop.promise;
      return { release: () => { steps.push("released"); } };
    },
    async onAdded() { steps.push("added"); },
  };
  await expect(f.service.install(await input("first-install"), lifecycle)).resolves.toMatchObject({ status: "installed" });
  const original = (await readInstalledPluginStore(f.options.storePath)).plugins[pluginKey];
  const busy = await input("busy-replace");
  await expect(f.service.install(busy, lifecycle)).resolves.toMatchObject({
    status: "failed", code: "plugin_marketplace_plugin_in_use",
  });
  await expect(f.service.install(busy, lifecycle)).resolves.toMatchObject({ status: "failed" });
  expect((await readInstalledPluginStore(f.options.storePath)).plugins[pluginKey]).toEqual(original);
  expect(steps).toEqual(["added", "check"]);

  mayStop = true;
  const retry = await input("retry-replace");
  const installing = f.service.install(retry, lifecycle);
  let independent: ReturnType<typeof installLocalNativePlugin> | undefined;
  try {
    await stopping.promise;
    const during = await readInstalledPluginStore(f.options.storePath);
    expect(during.plugins[pluginKey]).toEqual(original);
    expect(during.installOperations?.[retry.operationId]?.status).toBe("pending");
    independent = installLocalNativePlugin({
      cwd: root,
      sourcePath: fileURLToPath(new URL("../../../../../../plugins/fixtures/native/minimal-skill", import.meta.url)),
      scope: "user", approvedPermissions: [], storePath: f.options.storePath, cacheDir: f.options.cacheDir,
    });
    await expect(Promise.race([independent, delay(10_000, "blocked", { ref: false })])).resolves.toMatchObject({ status: "installed" });
  } finally {
    finishStop.resolve();
    await Promise.allSettled([installing, independent]);
  }
  const receipt = await installing;
  expect(receipt).toMatchObject({ status: "installed" });
  await expect(f.service.install(retry, lifecycle)).resolves.toEqual(receipt);
  expect(steps).toEqual(["added", "check", "check", "released"]);
});
it("invalidates disabled-source and canceled candidates without touching plugin data", async () => {
  const f = await fixture();
  const preview = await f.service.preview(f.selection);
  const data = join(root, "draft.txt");
  await writeFile(data, "unsaved app draft");
  await f.repository.setEnabled(f.source.id, false);
  expect(
    (
      await f.service.install({
        cwd: root,
        candidateId: preview.candidateId,
        operationId: "disabled-operation",
        approvedPermissions: preview.requestedPermissions,
      })
    ).status,
  ).toBe("failed");
  expect(await readFile(data, "utf8")).toBe("unsaved app draft");
  await f.repository.setEnabled(f.source.id, true);
  const second = await f.service.preview(f.selection);
  await f.service.cancel(second.candidateId);
  expect(
    (
      await f.service.install({
        cwd: root,
        candidateId: second.candidateId,
        operationId: "canceled-operation",
        approvedPermissions: second.requestedPermissions,
      })
    ).status,
  ).toBe("failed");
});
it("requires explicit source change even when both sources request identical permissions", async () => {
  const f = await fixture();
  const first = await f.service.preview(f.selection);
  await f.service.install({
    cwd: root,
    candidateId: first.candidateId,
    operationId: "first-operation",
    approvedPermissions: first.requestedPermissions,
  });
  const other = await f.repository.addSource(
    "https://plugins.example/another-index.json",
  );
  const next = await f.service.preview({ ...f.selection, sourceId: other.id });
  expect(next.replacementRequired).toBe(true);
  expect(next.approvalRequired).toBe(true);
  expect(
    (
      await f.service.install({
        cwd: root,
        candidateId: next.candidateId,
        operationId: "replacement-denied",
        approvedPermissions: next.requestedPermissions,
      })
    ).status,
  ).toBe("failed");
  expect(
    (
      await f.service.install({
        cwd: root,
        candidateId: next.candidateId,
        operationId: "replacement-allowed",
        approvedPermissions: next.requestedPermissions,
        allowSourceChange: true,
      })
    ).status,
  ).toBe("installed");
});
it("rejects operation ID reuse while an original request is still running", async () => {
  const f = await fixture();
  const preview = await f.service.preview(f.selection);
  const input = {
    cwd: root,
    candidateId: preview.candidateId,
    operationId: "simultaneous-operation",
    approvedPermissions: preview.requestedPermissions,
  };
  const publishing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const original = f.service.install(input, { async beforePublish() {
    publishing.resolve();
    await finish.promise;
    return undefined;
  } });
  try {
    await publishing.promise;
    await expect(f.service.install({ ...input, cwd: join(root, "other") })).rejects.toThrow();
  } finally {
    finish.resolve();
  }
  expect((await original).status).toBe("installed");
});
it("does not return inherited object properties as operation receipts", async () => {
  const f = await fixture();
  const preview = await f.service.preview(f.selection);
  await f.service.install({
    cwd: root,
    candidateId: preview.candidateId,
    operationId: "prototype-check-operation",
    approvedPermissions: preview.requestedPermissions,
  });
  expect((await f.service.operation("constructor")).status).toBe("unknown");
});
it("does not execute the same candidate twice under distinct operation IDs", async () => {
  const f = await fixture();
  const preview = await f.service.preview(f.selection);
  const input = {
    cwd: root,
    candidateId: preview.candidateId,
    approvedPermissions: preview.requestedPermissions,
  };
  const results = await Promise.all([
    f.service.install({ ...input, operationId: "candidate-operation-one" }),
    f.service.install({ ...input, operationId: "candidate-operation-two" }),
  ]);
  expect(results.filter((x) => x.status === "installed")).toHaveLength(1);
});
it("rechecks cancellation after waiting for the installation lock before publishing a snapshot", async () => {
  const f = await fixture();
  const preview = await f.service.preview(f.selection);
  let release!: () => void;
  let acquired!: () => void;
  const ready = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const held = withPluginInstallationLock(f.options.storePath, async () => {
    acquired();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  await ready;
  const original = f.service.install({
    cwd: root,
    candidateId: preview.candidateId,
    operationId: "waiting-source-operation",
    approvedPermissions: preview.requestedPermissions,
  });
  try {
    for (let i = 0; i < 200; i++) {
      if (
        (await readInstalledPluginStore(f.options.storePath))
          .installOperations?.["waiting-source-operation"]?.status === "pending"
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await f.service.setSourceEnabled(f.source.id, false);
  } finally {
    release();
  }
  await held;
  expect((await original).status).toBe("failed");
  expect((await readInstalledPluginStore(f.options.storePath)).plugins).toEqual(
    {},
  );
});
