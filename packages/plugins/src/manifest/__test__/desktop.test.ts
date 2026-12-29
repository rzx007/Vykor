import { expect, it } from "vitest";
import { pluginManifestSchema } from "../schema.js";
import { requestedPluginPermissions } from "../../installation/installer.js";

const root = { schemaVersion: 3, id: "example.desktop", name: "desktop", version: "1" };
it("derives desktop approval from views without requiring tools", () => {
  const parsed = pluginManifestSchema.parse({ ...root, views: {
    records: { slot: "conversation.view", title: "Records", entry: "./ui/records.html" },
  } });
  expect(requestedPluginPermissions(parsed)).toEqual(["desktop:render"]);
});
it.each(["./desktop.json", ["./desktop.json"]])("rejects legacy desktop component declarations", desktop => {
  expect(pluginManifestSchema.safeParse({ ...root, components: { desktop } }).success).toBe(false);
});
