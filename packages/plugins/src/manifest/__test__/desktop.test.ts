import { expect, it } from "vitest";
import { VykorPluginManifestV1Schema } from "../schema-v1.js";
import { requestedPluginPermissions } from "../../installation/installer.js";

const root = { schemaVersion: 1, id: "example.desktop", name: "desktop", version: "1" };
it("declares one relative desktop manifest and derives its install approval without tools", () => {
  const parsed = VykorPluginManifestV1Schema.parse({ ...root, components: { desktop: "./desktop.json" }, permissions: { desktop: ["render"] } });
  expect(requestedPluginPermissions(parsed)).toEqual(["desktop:render"]);
});
it.each([["./desktop.json"], "/desktop.json", "https://example.org/ui.json"].map(source => ({ source })))("rejects invalid desktop paths", ({ source }) => {
  expect(VykorPluginManifestV1Schema.safeParse({ ...root, components: { desktop: source } }).success).toBe(false);
});
