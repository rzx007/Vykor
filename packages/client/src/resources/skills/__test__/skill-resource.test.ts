import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";
import { expect, it } from "vitest";

it("uses the public runtime for listing and the authenticated resource for skill management", async () => {
  const requests: Request[] = [];
  const snapshot = { skills: [], projects: [{ name: "App", path: "/repo" }], warnings: [] };
  const client = new VykorClient({ baseUrl: "http://daemon.test", token: "fixture-token", fetch: async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/capabilities") return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
    requests.push(new Request(url, init));
    return Response.json(pathname === "/skills/marketplace" ? [] : snapshot);
  } });
  const resource = client.skills;
  const installation = { id: "sample", version: "1.0.0", sha256: "a".repeat(64), scope: "personal" as const };

  await expect(client.runtime.listSkills()).resolves.toEqual(snapshot);
  await expect(resource.listSkillMarketplace()).resolves.toEqual([]);
  await expect(resource.installMarketplaceSkill(installation)).resolves.toEqual(snapshot);
  await expect(resource.removeSkill("skill/a b", { expectedContent: "current" })).resolves.toEqual(snapshot);
  expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
    ["GET", "/skills"],
    ["GET", "/skills/marketplace"],
    ["POST", "/skills/marketplace/install"],
    ["DELETE", "/skills/skill%2Fa%20b"],
  ]);
  expect(requests.slice(1).map(request => request.headers.get("authorization"))).toEqual(Array(3).fill("Bearer fixture-token"));
  expect(await requests[2]!.json()).toEqual(installation);
  expect(await requests[3]!.json()).toEqual({ expectedContent: "current" });
});
