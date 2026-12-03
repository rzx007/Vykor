import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VykorClient } from "@rzx/client";
import { updateSettings } from "@vykor/host-config";
import { DESKTOP_SESSION_ORIGIN } from "@vykor/protocol";
import { expect, it, vi } from "vitest";
import { startVykorDaemon } from "../../../packages/server/src/daemon/default-daemon.js";
import { openDesktopDocument } from "../../../packages/server/src/http/__test__/desktop-document-fixture.js";

it("applies a daemon configuration preview only to its original library and baseline", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-portable-settings-"));
  const token = "portable-settings-instance";
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  let daemon: Awaited<ReturnType<typeof startVykorDaemon>> | undefined;
  const documents: Awaited<ReturnType<typeof openDesktopDocument>>[] = [];
  try {
    await updateSettings((settings) => ({
      ...settings, showReasoning: false, maxTurns: 50,
      agentEnvironment: { kind: "native", env: { NOT_PORTABLE: "fixture-value" } },
    }), { includeEnvironment: false });
    daemon = await startVykorDaemon({ token, storePath: join(root, "store.db"), logger: () => {}, deferBackgroundActivation: true });
    const baseUrl = daemon.listen.url;
    const client = new VykorClient({ baseUrl, token });
    await expect(client.system.exportPortable()).resolves.toMatchObject({
      groups: { general: { showReasoning: false, maxTurns: 50 }, environment: { agentEnvironment: { kind: "native" } } },
    });
    expect(JSON.stringify(await client.system.exportPortable())).not.toContain("NOT_PORTABLE");
    await expect(new VykorClient({ baseUrl }).system.exportPortable()).rejects.toMatchObject({ status: 401 });

    const scoped = (accessToken: string, accessHeaders: Record<string, string>) => new VykorClient({
      baseUrl, token: accessToken, fetch: (url, options) => {
        const headers = new Headers(options?.headers);
        for (const [name, value] of Object.entries(accessHeaders)) headers.set(name, value);
        return fetch(url, { ...options, headers });
      },
    });
    const connectDesktop = async (projectIds?: string[]) => {
      const document = await openDesktopDocument(baseUrl, token, DESKTOP_SESSION_ORIGIN, projectIds);
      documents.push(document);
      return scoped(token, document.headers);
    };
    const desktop = await connectDesktop();
    const fixedDesktop = await connectDesktop([]);
    const origin = "https://portable-settings.example";
    const ordinaryGrant = await client.sessionAccess.issue({ origin, allRegisteredProjects: true });
    const ordinaryBrowser = scoped(ordinaryGrant.token, { origin });
    const file = { version: 1, groups: { general: { maxTurns: 75 } } };
    for (const denied of [fixedDesktop, ordinaryBrowser]) {
      await expect(denied.system.exportPortable()).rejects.toMatchObject({ status: 403 });
      await expect(denied.system.previewPortable(file)).rejects.toMatchObject({ status: 403 });
    }
    await expect(desktop.system.exportPortable()).resolves.toMatchObject({ groups: { general: { maxTurns: 50 } } });
    const preview = await desktop.system.previewPortable(file);
    expect(preview.libraryID).toBe(daemon.server.store.libraryId);
    const input = { libraryID: preview.libraryID, value: preview.value, expected: preview.baseline, categories: ["general"] };
    await expect(fixedDesktop.system.applyPortable(input)).rejects.toMatchObject({ status: 403 });
    await expect(desktop.system.patchSettings({ maxTurns: 99 })).rejects.toMatchObject({ status: 403 });
    await expect(client.system.patchSettings({ importConfiguration: input })).rejects.toMatchObject({ status: 400 });
    await expect(desktop.system.applyPortable({ ...input, libraryID: "another-library" })).rejects.toMatchObject({ status: 409 });
    await client.system.patchSettings({ maxTurns: 60, expectedMaxTurns: 50 });
    await expect(desktop.system.applyPortable(input)).rejects.toMatchObject({ status: 409 });
    await expect(client.system.getSettings()).resolves.toMatchObject({ maxTurns: 60 });

    const latest = await desktop.system.previewPortable(preview.value);
    const result = await desktop.system.applyPortable({ ...input, expected: latest.baseline });
    expect(result).toMatchObject({ maxTurns: 75 });
    expect(JSON.stringify(result)).not.toContain("NOT_PORTABLE");
    await expect(client.system.getSettings()).resolves.toMatchObject({ maxTurns: 75 });
  } finally {
    await Promise.allSettled(documents.map((document) => document.close()));
    await daemon?.server.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
