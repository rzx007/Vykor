import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";
import { DESKTOP_CATALOG_VERSION } from "@vykor/protocol";

it("reads only scoped references and decodes the exact bytes through the public SDK", async () => {
  const requests: Request[] = [];
  const catalog = { revision: 3, contributions: [], settingsByPlugin: {} };
  const resource = { resourceId: "avatar:image", mimeType: "image/png", sha256: "a".repeat(64) };
  const { desktopExtensions } = new VykorClient({ baseUrl: "http://daemon.test", fetch: async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/capabilities") return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedDesktopExtensions: 1 },
    });
    requests.push(new Request(input, init));
    return Response.json(url.pathname === "/plugins/desktop" ? { ...catalog, catalogVersion: DESKTOP_CATALOG_VERSION } : { ...resource, bytesBase64: "AP+AAQ==" });
  } });
  expect(await desktopExtensions.catalog()).toEqual(catalog);
  expect(new URL(requests[0]!.url).searchParams.get("catalogVersion")).toBe(String(DESKTOP_CATALOG_VERSION));
  const abort = new AbortController();
  const expectedPackageDigest = "b".repeat(64);
  expect(await desktopExtensions.readResource({
    pluginId: "test.desktop", scope: "managed", resourceId: resource.resourceId, expectedPackageDigest, revision: 3,
  }, { signal: abort.signal })).toEqual({ ...resource, bytes: Uint8Array.of(0, 255, 128, 1) });
  const url = new URL(requests[1]!.url);
  expect(url.pathname).toBe("/plugins/test.desktop/desktop/resources/avatar%3Aimage");
  expect(Object.fromEntries(url.searchParams)).toEqual({ scope: "managed", expectedPackageDigest, revision: "3" });
  abort.abort();
  expect(requests[1]!.signal.aborted).toBe(true);
});

it.each([undefined, DESKTOP_CATALOG_VERSION + 1])("rejects an incompatible desktop catalog before exposing contributions (%s)", async catalogVersion => {
  const { desktopExtensions } = new VykorClient({ baseUrl: "http://daemon.test", fetch: async input => {
    if (new URL(String(input)).pathname === "/capabilities") return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedDesktopExtensions: 1 },
    });
    return Response.json({ catalogVersion, revision: 1, contributions: [{ placement: "composer.actions" }], settingsByPlugin: {} });
  } });
  await expect(desktopExtensions.catalog()).rejects.toThrow("desktop catalog version");
});
