import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";

it("uses the existing management routes for settings, Profile and output styles", async () => {
  const signal = new AbortController().signal;
  const requests: unknown[] = [];
  const settings = { pluginsEnabled: false };
  const report = "profile initialized";
  const styles = [{ name: "concise", content: "Be concise.", source: "builtin" }];
  const client = new VykorClient({
    baseUrl: "http://daemon.test",
    token: "manager",
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const { pathname } = new URL(request.url);
      if (pathname === "/capabilities") {
        return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
      }
      expect(init?.signal).toBe(signal);
      expect(request.headers.get("authorization")).toBe("Bearer manager");
      requests.push([request.method, pathname, request.body ? await request.json() : undefined]);
      return Response.json({ settings, report, styles });
    },
  });

  await expect(client.system.getSettings({ signal })).resolves.toEqual(settings);
  await expect(client.system.patchSettings({ path: "plugins.enabled", value: false }, { signal })).resolves.toEqual(settings);
  await expect(client.system.getProfileStatus({ signal })).resolves.toBe(report);
  await expect(client.system.initProfile({ signal })).resolves.toBe(report);
  await expect(client.system.listOutputStyles({ signal })).resolves.toEqual(styles);
  expect(requests).toEqual([
    ["GET", "/settings", undefined],
    ["PATCH", "/settings", { path: "plugins.enabled", value: false }],
    ["GET", "/profile", undefined],
    ["POST", "/profile/init", undefined],
    ["GET", "/output-styles", undefined],
  ]);
});

it("passes settings checks and import baselines to the daemon", async () => {
  const signal = new AbortController().signal;
  const requests: unknown[] = [];
  const cwd = "/actual project";
  const config = { kind: "wsl", distribution: "Debian" } as const;
  const runtime = { effective: config };
  const permission = { mode: "ask" } as const;
  const checks = [{ name: "shell", status: "ok", detail: "Found the configured shell" }];
  const decision = { action: "deny", reason: "Path outside the project" };
  const value = { version: 1, groups: { environment: { executionEnvironment: config } } } as const;
  const baseline = { version: 1, groups: {} } as const;
  const preview = { libraryID: "original-library", value, baseline };
  const save = { cwd, config, expected: null };
  const check = { cwd, config };
  const checkPermissions = { cwd, permission, toolName: "Write", path: "/other project/file.txt" };
  const apply = { libraryID: preview.libraryID, value: preview.value, expected: preview.baseline, categories: ["environment"] };
  const responses = new Map<string, unknown>([
    ["/settings/runtime-environment", runtime],
    ["/settings/runtime-environment/check", checks],
    ["/settings/permissions", { permission }],
    ["/settings/permissions/check", decision],
    ["/settings/portable", baseline],
    ["/settings/portable/preview", preview],
  ]);
  const client = new VykorClient({
    baseUrl: "http://daemon.test",
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const { pathname, search } = new URL(request.url);
      if (pathname === "/capabilities") {
        return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
      }
      expect(init?.signal).toBe(signal);
      requests.push([request.method, pathname + search, request.body ? await request.json() : undefined]);
      return Response.json(request.method === "PATCH" && pathname === "/settings/portable"
        ? { settings: { executionEnvironment: config } }
        : responses.get(pathname));
    },
  });

  await expect(client.system.runtimeEnvironment({ cwd }, { signal })).resolves.toEqual(runtime);
  await expect(client.system.saveRuntimeEnvironment(save, { signal })).resolves.toEqual(runtime);
  await expect(client.system.checkRuntimeEnvironment(check, { signal })).resolves.toEqual(checks);
  await expect(client.system.permissionSettings({ cwd }, { signal })).resolves.toEqual({ permission });
  await expect(client.system.checkPermissionSettings(checkPermissions, { signal })).resolves.toEqual(decision);
  await expect(client.system.exportPortable({ signal })).resolves.toEqual(baseline);
  await expect(client.system.previewPortable(value, { signal })).resolves.toEqual(preview);
  await expect(client.system.applyPortable(apply, { signal })).resolves.toEqual({ executionEnvironment: config });
  expect(requests).toEqual([
    ["GET", "/settings/runtime-environment?cwd=%2Factual+project", undefined],
    ["PATCH", "/settings/runtime-environment", save],
    ["POST", "/settings/runtime-environment/check", check],
    ["GET", "/settings/permissions?cwd=%2Factual+project", undefined],
    ["POST", "/settings/permissions/check", checkPermissions],
    ["GET", "/settings/portable", undefined],
    ["POST", "/settings/portable/preview", value],
    ["PATCH", "/settings/portable", apply],
  ]);
});

it("selects personalization by project identity and sends the original configuration with an edit", async () => {
  const signal = new AbortController().signal;
  const updated = { projectId: "project/1", entries: [], managementAvailable: true };
  const input = { projectId: updated.projectId, value: null, expected: { enabled: true } };
  const requests: unknown[] = [];
  const client = new VykorClient({
    baseUrl: "http://daemon.test",
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const { pathname, search } = new URL(request.url);
      if (pathname === "/capabilities") {
        return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
      }
      expect(init?.signal).toBe(signal);
      requests.push([request.method, pathname + search, request.body ? await request.json() : undefined]);
      return Response.json(updated);
    },
  });
  await expect(client.system.personalization({ projectId: input.projectId }, { signal })).resolves.toEqual(updated);
  await expect(client.system.updatePersonalization(input, { signal })).resolves.toEqual(updated);
  expect(requests).toEqual([
    ["GET", "/settings/personalization?projectId=project%2F1", undefined],
    ["PATCH", "/settings/personalization", input],
  ]);
});
