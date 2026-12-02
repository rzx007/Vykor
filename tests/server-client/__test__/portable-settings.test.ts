import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VykorClient } from "@rzx/client";
import { updateSettings } from "@vykor/host-config";
import { expect, it, vi } from "vitest";
import { startVykorDaemon } from "../../../packages/server/src/daemon/default-daemon.js";

it("applies a daemon configuration preview only to its original library and baseline", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-portable-settings-"));
  const token = "portable-settings-instance";
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  let daemon: Awaited<ReturnType<typeof startVykorDaemon>> | undefined;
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

    const preview = await client.system.previewPortable({ version: 1, groups: { general: { maxTurns: 75 } } });
    expect(preview.libraryID).toBe(daemon.server.store.libraryId);
    const input = { libraryID: preview.libraryID, value: preview.value, expected: preview.baseline, categories: ["general"] };
    await expect(client.system.applyPortable({ ...input, libraryID: "another-library" })).rejects.toMatchObject({ status: 409 });
    await client.system.patchSettings({ maxTurns: 60, expectedMaxTurns: 50 });
    await expect(client.system.applyPortable(input)).rejects.toMatchObject({ status: 409 });
    await expect(client.system.getSettings()).resolves.toMatchObject({ maxTurns: 60 });

    const latest = await client.system.previewPortable(preview.value);
    await expect(client.system.applyPortable({ ...input, expected: latest.baseline })).resolves.toMatchObject({ maxTurns: 75 });
  } finally {
    await daemon?.server.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
