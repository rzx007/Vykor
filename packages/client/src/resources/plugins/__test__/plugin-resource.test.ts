import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";
import { expect, it } from "vitest";

it("reads archive preview and preserves structured installation failures", async () => {
  const requests: Request[] = [];
  const preview = {
    archiveDigest: "a".repeat(64),
    identity: { id: "dev.example.archive", name: "archive", version: "1" },
    requestedPermissions: ["process:spawn"],
    approvalRequired: true,
    inventory: { tools: 1 },
    diagnostics: [],
  };
  const failure = {
    code: "plugin_archive_changed",
    message: "Select the archive again",
    diagnostics: [{ code: "archive_changed" }],
  };
  const { plugins } = new VykorClient({ baseUrl: "http://daemon.test", fetch: async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/capabilities") return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
    requests.push(new Request(input, init));
    return path.endsWith("/preview") ? Response.json(preview) : Response.json(failure, { status: 409 });
  } });
  const archive = new File(["plugin bytes"], "archive.zip");
  const input = { cwd: "C:/workspace", archive };
  const approval = { expectedArchiveDigest: preview.archiveDigest, approvedPermissions: preview.requestedPermissions, allowSourceChange: true };

  await expect(plugins.previewArchive(input)).resolves.toEqual(preview);
  await expect(plugins.installArchive({ ...input, ...approval })).rejects.toMatchObject({ name: "VykorApiError", status: 409, body: failure });
  expect(await Promise.all(requests.map(async request => {
    const form = await request.formData();
    const uploaded = form.get("archive") as File;
    return [request.method, new URL(request.url).pathname, JSON.parse(form.get("metadata") as string), uploaded.name, await uploaded.text()];
  }))).toEqual([
    ["POST", "/plugins/archive/preview", { cwd: input.cwd }, archive.name, "plugin bytes"],
    ["POST", "/plugins/archive/install", { cwd: input.cwd, ...approval }, archive.name, "plugin bytes"],
  ]);
});
