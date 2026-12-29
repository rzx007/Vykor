import { prepareInstall } from "./helpers.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { isAI } from "../grants.js";
import { BUILTIN_PLUGIN_IDS, platformAIService } from "@vykor/plugin-contracts/manifest";
import { discoverInstalledNativePlugins } from "@vykor/plugins";
import { useDaemon, app, binding, books, boot, consumer, crane, dir, enabled, host, install, messages, open, plugins,
  provider, sample, settings, setup, storage, trail } from "./helpers.js";

useDaemon();

it("页面依赖授权不能补上安装时拒绝的会话读取权限", async () => {
  await install(await sample(books));
  const sourcePath = join(import.meta.dirname, "../../../../../../examples/plugins/message-actions/trajectory");
  const input = { cwd: dir, sourcePath };
  const preview = await plugins.previewLocal!(input);
  const grant = { ...binding(preview.identity.id), view: "trajectory" };
  await plugins.installLocal!({ ...input, expectedSourceDigest: preview.sourceDigest, scope: "user",
    approvedPermissions: ["desktop:render"], beforePublish: prepareInstall });
  await expect(host.approve(grant)).rejects.toThrow("forbidden");
  await install(sourcePath);
  await host.approve(grant);
  expect(host.extensions.list("vykor.message.actions@1").some(item => item.pluginId === grant.from)).toBe(false);
  await host.approve(storage());
  expect(host.extensions.list("vykor.message.actions@1").some(item => item.pluginId === grant.from)).toBe(true);
  await plugins.installLocal!({ ...input, expectedSourceDigest: preview.sourceDigest, scope: "user",
    approvedPermissions: ["desktop:render"], beforePublish: prepareInstall });
  expect(host.extensions.list("vykor.message.actions@1").some(item => item.pluginId === grant.from)).toBe(false);
});

it("撤权作废同一绑定排队中的批准，重启也不能恢复", async () => {
  await install(await sample(books));
  await host.approve(storage());
  const queued = host.approve(storage());
  await Promise.all([expect(queued).rejects.toThrow("forbidden"), host.revoke(books, "storage")]);
  const read = () => host.open(books, "storage", "bookmarks");
  expect(read).toThrow("forbidden");
  await app.close();
  await boot();
  expect(read).toThrow("forbidden");
  await host.approve(storage());
  read().close();
});

it("预览与安装均拒绝冒用内置插件名的本地包", async () => {
  for (const id of Object.values(BUILTIN_PLUGIN_IDS)) {
    expect(isAI(id)).toBe(platformAIService(id + "@1") !== undefined);
    const sourcePath = await sample(id);
    await expect(plugins.previewLocal!({ cwd: dir, sourcePath })).rejects.toThrow(/reserved/i);
    await expect(plugins.installLocal!({ cwd: dir, sourcePath, scope: "user", expectedSourceDigest: "test",
      approvedPermissions: [], beforePublish: prepareInstall })).rejects.toThrow(/reserved/i);
  }
});

it("requires pinned installation approval, separate service grants and explicit implementation", async () => {
  const sourcePath = await sample(books);
  const preview = await plugins.previewLocal!({ cwd: dir, sourcePath });
  expect(preview.requestedPermissions).toContain("kernel:activate");
  await expect(plugins.installLocal!({ cwd: dir, sourcePath, scope: "user", expectedSourceDigest: preview.sourceDigest,
    approvedPermissions: [], beforePublish: prepareInstall })).rejects.toThrow();
  await install(sourcePath);
  await install(await sample("example.other"));
  await install(await sample(trail));
  expect(() => open()).toThrow("forbidden");
  await host.approve(binding());
  const { saved } = messages();
  const first = open();
  await expect(first.methods.has!({ message: first.message(saved) })).rejects.toMatchObject({ code: "forbidden" });
  expect(host.stats().processes).toHaveLength(0);
  await host.approve(storage());
  const next = open();
  await expect(next.methods.has!({ message: next.message(saved) })).resolves.toBe(false);
  expect(await discoverInstalledNativePlugins({ cwd: dir })).toHaveLength(0);
  const listed = await plugins.list({ cwd: dir, installationState: host.installationState });
  expect(listed.plugins.every(p => p.installation === "installed")).toBe(true);
  expect(listed.plugins.find(p => p.identity.id === books)).toMatchObject({
    activation: "active", runtimeStatus: { state: "loaded" },
  });
});

it("uses real storage in the selected root, account and provider after a restart", async () => {
  const { saved, absent } = await setup();
  expect(host.stats().processes).toHaveLength(0);
  for (const id of [trail, crane]) {
    const client = open(id);
    await expect(client.methods.has!({ message: client.message(saved) })).resolves.toBe(true);
    await expect(client.methods.has!({ message: client.message(absent) })).resolves.toBe(false);
  }
  const old = open();
  const ref = old.message(saved);
  await app.close();
  await boot();
  await expect(old.methods.has!({ message: ref })).rejects.toThrow();
  const client = open();
  await expect(client.methods.has!({ message: ref })).rejects.toThrow();
  await expect(client.methods.has!({ message: client.message(saved) })).resolves.toBe(true);
  await install(await sample("example.other"));
  await host.approve(storage("example.other"));
  await host.approve(binding(trail, "example.other"));
  const alternate = open();
  await expect(alternate.methods.has!({ message: alternate.message(saved) })).resolves.toBe(false);
  await app.close();
  await boot({ account: "second" });
  expect(() => open(crane)).toThrow("forbidden");
  await host.approve(storage());
  await host.approve(binding(crane));
  const second = open(crane);
  await expect(second.methods.has!({ message: second.message(saved) })).resolves.toBe(false);
  await app.close();
  vi.stubEnv("VYKOR_CONFIG_DIR", join(dir, "other"));
  await boot();
  expect(() => open()).toThrow();
  expect((await plugins.list({ cwd: dir })).plugins).toHaveLength(0);
});

it("keeps old grants on preflight failure, rejects incompatible contracts and source transfers", async () => {
  const { saved } = await setup();
  const client = open();
  const message = client.message(saved);
  await expect(client.methods.has!({ message })).resolves.toBe(true);
  const sourcePath = await sample(books);
  const input = { cwd: dir, sourcePath };
  const preview = await plugins.previewLocal!(input);
  await writeFile(join(sourcePath, "service.mjs"), "throw Error()");
  await expect(plugins.installLocal!({ ...input, expectedSourceDigest: preview.sourceDigest, scope: "user",
    approvedPermissions: preview.requestedPermissions, beforePublish: prepareInstall })).rejects.toThrow();
  const different = await sample("example.other", { ...provider, provides: {
    bookmarks: { contract: "example.bookmarks@2", schema: "./contract.json" },
  } });
  await install(different);
  await expect(host.approve(binding(trail, "example.other"))).rejects.toMatchObject({ code: "incompatible" });
  await expect(client.methods.has!({ message })).resolves.toBe(true);
  const moved = await sample(books, provider, undefined, "1.0.1", "other-source");
  await expect(install(moved)).rejects.toThrow();
  await install(moved, true);
  expect(() => open()).toThrow();
  await expect(client.methods.has!({ message })).rejects.toThrow();
  const store = await readFile(join(dir, "data/plugins/installed.json"), "utf8");
  for (const sensitive of [message, saved.messageId, saved.sessionId]) expect(store).not.toContain(sensitive);
});

it("isolates session opt-out, disabled plugins and the global switch", async () => {
  const { saved } = await setup();
  const client = open();
  const message = client.message(saved);
  await expect(client.methods.has!({ message })).resolves.toBe(true);
  const pid = host.status(books)?.pid;
  const restricted = messages().saved;
  app.store.sessions.update(restricted.sessionId, { metadata: { ...app.store.sessions.get(restricted.sessionId)!.metadata, runtime: { model: "test", pluginsEnabled: false } } });
  expect(() => client.message(restricted)).toThrow("forbidden");
  await enabled(crane, false);
  expect(() => open(crane)).toThrow();
  await expect(client.methods.has!({ message })).resolves.toBe(true);
  expect(host.status(books)?.pid).toBe(pid);
  settings.plugins.enabled = false;
  await expect(client.methods.has!({ message })).rejects.toThrow();
  expect(() => open()).toThrow();
  await host.refresh();
  expect(host.stats().processes).toHaveLength(0);
});

it("does not execute a required cycle or silently select a missing dependency", async () => {
  await install(await sample(trail));
  await expect(host.approve(binding())).rejects.toMatchObject({ code: "unavailable" });
  const loop = { provides: provider.provides, inject: {
    bookmarks: { ...provider.provides.bookmarks, methods: ["has"] },
  } };
  await install(await sample(books, loop));
  await install(await sample("example.loop", loop));
  await host.approve(binding(trail));
  await host.approve(binding(books, "example.loop"));
  await host.approve(binding("example.loop"));
  const client = open();
  const { saved } = messages();
  await expect(client.methods.has!({ message: client.message(saved) })).rejects.toMatchObject({ code: "cycle" });
  expect(host.stats().processes).toHaveLength(0);
});

it("checks exact declared methods even for untyped host input", async () => {
  const methods = ["has", "h", "a"];
  const shape = { input: { message: "visibleMessage" }, output: "boolean" };
  const source = await sample(trail, { ...consumer, inject: { bookmarks: { ...consumer.inject.bookmarks, methods } } });
  for (const path of [source, await sample(books)]) {
    await writeFile(join(path, "contract.json"), JSON.stringify({ methods: { has: shape, h: shape, a: shape } }));
    await install(path);
  }
  await expect(host.approve({ ...binding(), methods: ["has", "has", "a"] })).rejects.toThrow("forbidden");
  await expect(host.approve({ ...binding(), methods: "has" as unknown as string[] })).rejects.toThrow("forbidden");
  expect(() => open()).toThrow("forbidden");
  await host.approve({ ...binding(), methods });
  open().close();
});
