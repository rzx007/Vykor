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
  const file = { cwd: "C:/workspace", archivePath: "C:/archive.zip" };
  const approval = { ...file, expectedArchiveDigest: preview.archiveDigest, approvedPermissions: preview.requestedPermissions };

  await expect(plugins.previewArchive(file)).resolves.toEqual(preview);
  await expect(plugins.installArchive(approval)).rejects.toMatchObject({ name: "VykorApiError", status: 409, body: failure });
  expect(await Promise.all(requests.map(async request => [request.method, new URL(request.url).pathname, await request.json()]))).toEqual([
    ["POST", "/plugins/archive/preview", file],
    ["POST", "/plugins/archive/install", approval],
  ]);
});
