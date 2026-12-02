import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";
import { expect, it } from "vitest";

it("encodes marketplace source identities and preserves the install operation ID", async () => {
  const requests: Request[] = [];
  const { plugins } = new VykorClient({ baseUrl: "http://daemon.test", fetch: async (input, init) => {
    if (new URL(String(input)).pathname === "/capabilities") return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
    requests.push(new Request(input, init));
    return Response.json({});
  } });
  const install = { cwd: "/work", candidateId: "candidate", operationId: "original", approvedPermissions: [] };

  await plugins.marketplaceSetSourceEnabled("a/b", { enabled: false });
  await plugins.marketplaceInstall(install);

  expect(await Promise.all(requests.map(async request => [request.method, new URL(request.url).pathname, await request.json()]))).toEqual([
    ["PATCH", "/plugins/marketplace/sources/a%2Fb", { enabled: false }],
    ["POST", "/plugins/marketplace/install", install],
  ]);
});
