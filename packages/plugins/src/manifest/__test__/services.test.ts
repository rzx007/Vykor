import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { bookmarks, query, sample, services } from "../../kernel/__test__/fixtures/packages.js";
import { validateNativePlugin } from "../validate.js";
import { assertCompatible, platformContract } from "../services.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "vykor-validate-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));

async function inspect(root: string) {
  return validateNativePlugin(root, { allowKernel: true });
}
async function preview(root: string) {
  const result = await inspect(root);
  if (!result.plugin?.kernel) throw new Error(JSON.stringify(result));
  return result.plugin.kernel;
}

it("previews without importing code, separates release, major and structure, and rejects a downgraded manifest", async () => {
  const root = await sample(dir, "bookmarks", {}, 'throw new Error("must never import")');
  const original = await preview(root);
  expect(original.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(original.assistant).toBeUndefined();
  expect((await validateNativePlugin(root)).status).toBe("invalid");
  const consumer = await preview(await sample(dir, "organizer", { version: "3.1.0" }));
  const required = consumer.service.inject.bookmarks;
  const provided = original.service.provides.bookmarks;
  expect(provided.methods.has.input).toEqual({ message: "visibleMessage" });
  assertCompatible(required, provided);
  for (const contract of ["example.bookmarks@2", "example.other@1"]) {
    expect(() => assertCompatible(required, { ...provided, contract })).toThrow(/incompatible/);
  }
  await writeFile(join(root, bookmarks.schema), JSON.stringify({
    methods: { has: { input: { message: "visibleMessage" }, output: { saved: "boolean" } } },
  }));
  const changed = await preview(root);
  expect(() => assertCompatible(required, changed.service.provides.bookmarks)).toThrow(/incompatible/);
  expect(changed.digest).not.toBe(original.digest);

  await sample(dir, "bookmarks", { schemaVersion: 1, components: { skills: ["./contracts"] } });
  expect((await inspect(root)).status).toBe("invalid");
  await sample(dir, "bookmarks", { schemaVersion: 1, service: undefined, components: { skills: ["./contracts"] } });
  expect((await inspect(root)).status).toBe("invalid");
});

it.each([
  { entry: "./../other.mjs" },
  { entry: "./missing.mjs" },
  { provides: { bookmarks: { ...bookmarks, schema: "./../other.json" } } },
  { provides: { bookmarks: { ...bookmarks, contract: "example.bookmarks@0" } } },
  { inject: { "bad alias": query } },
  { inject: { constructor: query } },
  { inject: { storage: { ...query, methods: ["unknown"] } } },
  { inject: { storage: { ...query, methods: ["has", "has"] } } },
  { trusted: true },
])("rejects invalid paths, names, methods or process preferences %j", async fields => {
  const root = await sample(dir, "bookmarks", {
    service: { entry: "./service.mjs", ...services.bookmarks, ...fields },
  });
  expect((await inspect(root)).status).toBe("invalid");
});

it("checks local desktop targets, declaration conflicts and needs against the specific view", async () => {
  const action = { id: "inspect-bookmark", title: "在轨迹中查看收藏", targetId: "trajectory", needs: "bookmarks" };
  const page = { slot: "conversation.view", title: "轨迹", entry: "./trajectory.html",
    permissions: ["session.readContent", "navigation.revealMessage"], inject: { bookmarks: { ...query, optional: true } } };
  const view = {
    service: undefined, views: { trajectory: page },
    contributes: { "vykor.message.actions@1": [action] },
  };
  const root = await sample(dir, "organizer", view);
  await writeFile(join(root, "trajectory.html"), "<html></html>");
  expect((await preview(root)).views.trajectory.inject.bookmarks.optional).toBe(true);
  const ai = { contract: "vykor.assistant@1", methods: ["ask"] };
  await sample(dir, "organizer", { ...view, views: { trajectory: { ...page, inject: { bookmarks: ai } } } });
  expect((await inspect(root)).status).toBe("invalid");
  for (const bad of [{ needs: "missing" }, { targetId: "other" }]) {
    await sample(dir, "organizer", { ...view, contributes: { "vykor.message.actions@1": [{ ...action, ...bad }] } });
    expect((await inspect(root)).status).toBe("invalid");
  }
  for (const change of [{ entry: "https://example.org" }, { entry: "./missing.html" }, { network: { allowedOrigins: ["https://example.org"] } }]) {
    await sample(dir, "organizer", { ...view, views: { trajectory: { ...page, ...change } } });
    expect((await inspect(root)).status).toBe("invalid");
  }
});

it("allows dependencies on platform storage but rejects external providers during preview and snapshot verification", async () => {
  const caller = await sample(dir, "bookmarks", {
    service: { entry: "./service.mjs", inject: { storage: "vykor.storage@1" } },
  });
  expect((await preview(caller)).service?.inject.storage).toMatchObject({
    contract: "vykor.storage@1", requested: ["has"], optional: false,
  });
  const root = await sample(dir, "storage", {
    service: { entry: "./service.mjs", provides: { storage: { contract: "vykor.storage@1" } } },
  });
  expect((await inspect(root)).status).toBe("invalid");
});

it("exposes the built-in AI service contracts and reads only assistant instructions and description", async () => {
  const model = await platformContract("vykor.model@1");
  expect(model.methods).toEqual({
    generate: { input: { instruction: "string", input: "string" }, output: "string" },
  });
  const assistant = await platformContract("vykor.assistant@1");
  expect(assistant.methods).toEqual({
    ask: { input: { thread: "string", context: "string", input: "string" }, output: "string" },
    reset: { input: { thread: "string" }, output: "boolean" },
  });
  await expect(platformContract("vykor.unknown@1")).rejects.toThrow(/unknown platform contract/i);

  const root = await sample(dir, "bookmarks");
  await writeFile(join(root, "assistant.md"), [
    "---",
    "description: A focused assistant",
    "model: should-not-escape",
    "tools: Bash",
    "permissions: allow",
    "hooks:",
    "  before: run",
    "---",
    "Use only the supplied context.",
  ].join("\n"));
  const loaded = await preview(root);
  expect(loaded.assistant).toEqual({
    description: "A focused assistant",
    systemPrompt: "Use only the supplied context.",
  });
  const digest = loaded.digest;
  await writeFile(join(root, "assistant.md"), "Changed instructions.");
  expect((await preview(root)).digest).not.toBe(digest);
});

it("accepts the built-in AI contracts only as dependencies", async () => {
  const root = await sample(dir, "bookmarks", {
    service: {
      entry: "./service.mjs",
      inject: {
        model: "vykor.model@1?",
        assistant: "vykor.assistant@1",
      },
    },
  });
  const pkg = await preview(root);
  expect(pkg.service?.inject.model.methods.generate.input).toEqual({ instruction: "string", input: "string" });
  expect(pkg.service?.inject.model.optional).toBe(true);
  expect(pkg.service?.inject.assistant.methods.ask.input).toEqual({ thread: "string", context: "string", input: "string" });
  expect(pkg.service?.inject.assistant.methods.reset).toBeDefined();
  expect(pkg.service?.inject.assistant.optional).toBe(false);

  await sample(dir, "bookmarks", {
    service: { entry: "./service.mjs", inject: {
      model: { contract: "vykor.model@1", methods: ["generate"] },
    } },
  });
  expect((await inspect(root)).status).toBe("invalid");

  await sample(dir, "bookmarks", {
    service: { entry: "./service.mjs", provides: { model: { contract: "vykor.model@1" } } },
  });
  expect((await inspect(root)).status).toBe("invalid");
});

it("rejects an assistant.md path that is not a regular file", async () => {
  const root = await sample(dir, "bookmarks");
  await mkdir(join(root, "assistant.md"));
  expect((await inspect(root)).status).toBe("invalid");
});

it("rejects reserved points, fake page storage and forged or duplicate descriptors", async () => {
  const definition = { fields: { format: "string" }, uniqueBy: "format", service: bookmarks };
  const item = { owner: "example.knowledge", id: "text", data: { format: "txt" }, service: "bookmarks" };
  const point = "example.knowledge.parsers@1";
  for (const bad of [
    { extensionPoints: { "vykor.fake@1": definition } },
    { extensionPoints: { [point]: { ...definition, uniqueBy: "missing" } } },
    { contributes: { [point]: [{ ...item, pluginId: "other.plugin" }] } },
    { contributes: { [point]: [item, item] } },
    { contributes: { [point]: [{ ...item, service: "other" }] } },
    { contributes: { "vykor.message.actions@1": [item] } },
  ]) expect((await inspect(await sample(dir, "bookmarks", bad))).status).toBe("invalid");
  const root = await sample(dir, "bookmarks", {
    views: { fake: { slot: "tools.panel", entry: "./fake.html", provides: { storage: { contract: "vykor.storage@1" } } } },
  });
  await writeFile(join(root, "fake.html"), "<html></html>");
  expect((await inspect(root)).status).toBe("invalid");
});
