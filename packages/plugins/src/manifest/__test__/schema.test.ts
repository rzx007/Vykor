import { describe, expect, it } from "vitest";
import { pluginManifestSchema } from "../schema.js";

const validManifest = {
  schemaVersion: 3,
  id: "dev.vykor.example",
  name: "example-plugin",
  version: "1.0.0",
  components: { skills: ["./skills"] },
};

describe("pluginManifestSchema", () => {
  it("rejects separate desktop and retired UI manifests", () => {
    for (const components of [{ desktop: "./desktop.json" }, { ui: ["./ui/manifest.json"] }, { apps: ["./apps.json"] }])
      expect(pluginManifestSchema.safeParse({ ...validManifest, components }).success).toBe(false);
  });
  it.each(["https://example.test/icon.png", "data:image/png;base64,aGVsbG8="])("accepts presentation with icon %s", (icon) => {
    const input = { ...validManifest, icon, introduction: "## 能做什么\n整理资料。",
      prompts: [{ title: "整理资料", prompt: "帮我整理这些资料，并标出来源。" }] };
    expect(pluginManifestSchema.parse(input)).toEqual(input);
  });

  it.each(["javascript:alert(1)", "file:///tmp/icon.png", "data:text/html;base64,aGVsbG8=", "data:image/png;base64,???"])("rejects invalid icon %s", (icon) => {
    expect(pluginManifestSchema.safeParse({ ...validManifest, icon }).success).toBe(false);
  });

  it("rejects empty or excessive quick prompts", () => {
    expect(pluginManifestSchema.safeParse({ ...validManifest, prompts: [{ title: "", prompt: "hi" }] }).success).toBe(false);
    expect(pluginManifestSchema.safeParse({ ...validManifest, prompts: [{ title: "hi", prompt: " " }] }).success).toBe(false);
    expect(pluginManifestSchema.safeParse({ ...validManifest, prompts: Array.from({ length: 17 }, () => ({ title: "hi", prompt: "hi" })) }).success).toBe(false);
  });
  it("accepts a minimal Native Plugin v3 manifest", () => {
    expect(pluginManifestSchema.parse(validManifest)).toEqual(validManifest);
  });

  it.each(["vykor.model", "vykor.assistant", "vykor.storage", "vykor.agent", "vykor.chat", "vykor.development", "vykor.feishu"])("reserves built-in ID %s even when its feature is disabled", (id) => {
    expect(pluginManifestSchema.safeParse({ ...validManifest, id }).success).toBe(false);
  });

  it.each([
    [{ ...validManifest, schemaVersion: 2 }, "schemaVersion"],
    [{ ...validManifest, id: "single" }, "id"],
    [{ ...validManifest, name: "  " }, "name"],
    [{ ...validManifest, version: "" }, "version"],
    [{ ...validManifest, components: {} }, "components"],
    [{ ...validManifest, components: { skills: ["skills"] } }, "component path"],
    [{ ...validManifest, executable: "./index.js" }, "unknown top-level field"],
    [{ ...validManifest, compatibility: { environmentAliases: ["CLAUDE_PLUGIN_ROOT"] } }, "compatibility"],
  ])("rejects invalid input: %s (%s)", (input) => {
    expect(pluginManifestSchema.safeParse(input).success).toBe(false);
  });

  it("keeps descriptive extensions inside metadata", () => {
    const input = { ...validManifest, metadata: { homepage: "https://example.test", xVendor: 1 } };
    expect(pluginManifestSchema.parse(input).metadata).toEqual(input.metadata);
  });

  it("recognizes string and configured Native Tool declarations", () => {
    const input = {
      ...validManifest,
      components: {
        tools: [
          "./tools/simple.js",
          { entry: "./tools/configured.js", runtime: "node", permissions: ["process.spawn"] },
        ],
      },
    };
    expect(pluginManifestSchema.safeParse(input).success).toBe(true);
  });

  it("expands built-in service shorthands into required method declarations", () => {
    const parsed = pluginManifestSchema.parse({
      schemaVersion: 3,
      id: "example.platform-services",
      name: "Platform services",
      version: "1.0.0",
      service: {
        entry: "./service.mjs",
        inject: {
          storage: "vykor.storage@1",
          model: "vykor.model@1?",
          assistant: "vykor.assistant@1",
        },
      },
    });

    expect(parsed.service?.inject).toEqual({
      storage: { contract: "vykor.storage@1", methods: ["has"] },
      model: { contract: "vykor.model@1", methods: ["generate"], optional: true },
      assistant: { contract: "vykor.assistant@1", methods: ["ask", "reset"] },
    });
  });

  it.each([
    { contract: "vykor.storage@1", methods: ["has"] },
    { contract: "vykor.model@1", methods: ["generate"], optional: true },
    "vykor.unknown@1",
    "vykor.model@1??",
  ])("rejects built-in service declarations outside the shorthand form: %j", inject => {
    expect(pluginManifestSchema.safeParse({
      schemaVersion: 3,
      id: "example.invalid-platform-service",
      name: "Invalid platform service",
      version: "1.0.0",
      service: { entry: "./service.mjs", inject: { model: inject } },
    }).success).toBe(false);
  });
});
