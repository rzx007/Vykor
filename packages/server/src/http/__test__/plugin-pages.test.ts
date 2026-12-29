import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getConfigDir } from "@vykor/host-config";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { startVykorDaemon } from "../../daemon/default-daemon.js";
import { expect, it, vi } from "vitest";
import { useDaemon, app, dir } from "../../application/plugin-kernel/__test__/helpers.js";

useDaemon();
const both = { modelEnabled: true, assistantEnabled: true };
const run = async () => ({ text: "answer", inputTokens: 3, outputTokens: 2 });

it("IM 示例从默认 daemon 通过受信文档调用，普通连接与网页不能使用签发接口", async () => {
  const source = join(import.meta.dirname, "../../../../../examples/plugins/im-assistant");
  await app.close();
  vi.stubEnv("VYKOR_DISABLE_MODELS_FETCH", "1");
  await writeFile(join(getConfigDir(), "settings.json"), JSON.stringify({model: "fixture"}));
  const { server, listen } = await startVykorDaemon({ host: "127.0.0.1", port: 0,
    token: "local", hostToken: "private", storePath: app.store.path, pluginKernel: {runAI: run}, logger: () => {} });
  const send = (path: string, body: object, headers: Record<string, string> = {}) =>
    fetch(listen.url + (path.startsWith("/") ? path : "/internal/plugin-pages/" + path), {
      method:"POST", headers:{ authorization:"Bearer local", "content-type":"application/json",
        [PROTOCOL_VERSION_HEADER]:String(CURRENT_PROTOCOL_VERSION), ...headers }, body:JSON.stringify(body),
    });
  const trusted = { "x-vykor-host-token": "private" };
  try {
    const local = { cwd: dir, sourcePath: source };
    const previewResponse = await send("/plugins/preview-local", local);
    expect(previewResponse.status).toBe(200);
    const preview = await previewResponse.json();
    const doc = { pluginId: preview.identity.id, packageDigest: preview.sourceDigest };
    const install = await send("/plugins/install-local", {
      ...local, scope: "user", approvedPermissions: preview.requestedPermissions, expectedSourceDigest: preview.sourceDigest,
    });
    expect(install.ok, await install.text()).toBe(true);
    const input = { ...doc, window: randomUUID(), targetId: "assistant", alias: "assistant" };
    expect((await send("connect", input)).status).toBe(403);
    expect((await send("connect", input, {...trusted, origin:"https://example.invalid"})).status).toBe(403);
    const ref = { pluginId: doc.pluginId };
    expect((await send("connect", input, trusted)).status).toBe(403);
    expect((await send("ai", ref)).status).toBe(403);
    expect((await send("ai", ref, { ...trusted, origin: "https://example.invalid" })).status).toBe(403);
    expect((await send("ai", doc, trusted)).status).toBe(400);
    const snapshot = await (await send("ai", ref, trusted)).json();
    expect(snapshot).toMatchObject({ capabilities: { model: true, assistant: true, background: false } });
    expect(JSON.stringify(snapshot)).not.toContain(doc.packageDigest);
    const save = { ...ref, revision: snapshot.revision, settings: both };
    expect((await send("ai", save)).status).toBe(403);
    expect((await send("ai", { ...save, settings: { ...both, packageDigest: doc.packageDigest } }, trusted)).status).toBe(400);
    expect((await send("ai", save, trusted)).status).toBe(200);
    expect((await send("ai", save, trusted)).status).toBe(409);
    const response = await send("connect", input, trusted);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    try {
      const frame = JSON.parse(new TextDecoder().decode((await reader.read()).value));
      const body = { message:frame.message, method:"ask", input:{thread:"fixture", context:"hi", input:"reply"} };
      expect((await send("call", body)).status).toBe(403);
      expect(await (await send("call", body, trusted)).json()).toEqual({result:"answer"});
    } finally { await reader.cancel(); }
  } finally { await server.close(); }
}, 60000);
