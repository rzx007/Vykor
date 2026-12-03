import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VykorClient, waitForRun } from "@rzx/client";
import { createDefaultNodeAgent } from "@vykor/agent-runtime";
import { expect, it, vi } from "vitest";
import { VykorHttpServer } from "../../../packages/server/src/http/server.js";

const createPath = "/sessions";
const promptPath = "/sessions/{sessionId}/prompts";
const reconcileCreationPath = "/sessions/{sessionId}/creation/reconcile";
const reconcilePromptPath = "/sessions/{sessionId}/prompts/{inputId}/reconcile";

type JsonObject = Record<string, unknown>;
type SchemaRef = { $ref: string };
type Credential = "instanceBearerAuth" | "sessionBearerAuth";
type Operation = {
  operationId: string;
  security: Array<Partial<Record<Credential, string[]>>>;
  requestBody: { content: { "application/json": { schema: unknown } } };
  responses: Record<string, { content: { "application/json": { schema: unknown } } }>;
  "x-vykor-credential-variants"?: Record<Credential, {
    sdkMethod: string;
    requestSchema: SchemaRef;
    responseSchema: SchemaRef;
  }>;
};
const spec: {
  paths: Record<string, { post: Operation }>;
  components: { schemas: Record<string, { required?: string[]; properties: JsonObject }> };
} = JSON.parse(readFileSync(new URL("../../../apps/client-docs/public/agent-openapi.json", import.meta.url), "utf8"));

const ref = (name: string): SchemaRef => ({ $ref: `#/components/schemas/${name}` });

function expectPayload(schemaName: string, payload: JsonObject) {
  const schema = spec.components.schemas[schemaName];
  if (!schema) throw new Error(`OpenAPI schema ${schemaName} is missing`);
  expect(Object.keys(payload)).toEqual(expect.arrayContaining(schema.required ?? []));
  for (const name of Object.keys(payload)) expect(schema.properties, schemaName).toHaveProperty(name);
}

function captureSessionPosts(baseUrl: string, token: string) {
  const posts: Array<{ path: string; status: number; input: JsonObject; output: JsonObject }> = [];
  const client = new VykorClient({ baseUrl, token, fetch: async (input, init) => {
    const request = new Request(input, init);
    const response = await fetch(request.clone());
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && (path === "/sessions" || path.startsWith("/sessions/"))) {
      posts.push({ path, status: response.status, input: await request.json(), output: await response.clone().json() });
    }
    return response;
  } });
  return { client, lastPost: () => posts.at(-1)! };
}

function expectSharedOperation(path: string, status: number, variants: Record<Credential, [method: string, request: string, response: string]>) {
  const operation = spec.paths[path]?.post;
  if (!operation) throw new Error(`OpenAPI POST ${path} is missing`);
  expect(operation.security).toEqual(expect.arrayContaining([{ instanceBearerAuth: [] }, { sessionBearerAuth: [] }]));
  const requestSchemas = Object.values(variants).map(([, name]) => ref(name));
  const responseSchemas = Object.values(variants).map(([, , name]) => ref(name));
  expect(operation.requestBody.content["application/json"].schema).toMatchObject({ oneOf: expect.arrayContaining(requestSchemas) });
  expect(operation.responses[status]?.content["application/json"].schema).toMatchObject({ oneOf: expect.arrayContaining(responseSchemas) });
  expect(operation["x-vykor-credential-variants"]).toEqual(Object.fromEntries(
    Object.entries(variants).map(([credential, [sdkMethod, requestSchema, responseSchema]]) =>
      [credential, { sdkMethod, requestSchema: ref(requestSchema), responseSchema: ref(responseSchema) }]),
  ));
}

function expectScopedReconcile(path: string, method: string, requestSchema: string, responseSchema: string) {
  const operation = spec.paths[path]?.post;
  if (!operation) throw new Error(`OpenAPI POST ${path} is missing`);
  expect(operation.operationId).toBe(method);
  expect(operation.security).toEqual([{ sessionBearerAuth: [] }]);
  expect(operation.requestBody.content["application/json"].schema).toEqual(ref(requestSchema));
  expect(operation.responses[200]?.content["application/json"].schema).toEqual(ref(responseSchema));
}

it("publishes both credential-specific session contracts and matches real daemon requests and receipts", async () => {
  expectSharedOperation(createPath, 201, {
    instanceBearerAuth: ["sessions.create", "CreateSession", "SessionCreation"],
    sessionBearerAuth: ["session.create", "OrdinarySessionCreate", "OrdinarySessionCreation"],
  });
  expectSharedOperation(promptPath, 202, {
    instanceBearerAuth: ["sessions.admitPrompt", "Prompt", "PromptReceipt"],
    sessionBearerAuth: ["session.prompt", "OrdinaryPrompt", "OrdinaryPromptReceipt"],
  });
  expectScopedReconcile(reconcileCreationPath, "session.reconcileCreation", "OrdinarySessionCreate", "OrdinarySessionCreationReconciliation");
  expectScopedReconcile(reconcilePromptPath, "session.reconcilePrompt", "OrdinaryPrompt", "OrdinaryPromptReconciliation");

  const root = mkdtempSync(join(tmpdir(), "vykor-session-openapi-"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("VYKOR_DISABLE_MODELS_FETCH", "1");
  const token = "session-openapi-instance";
  const model = "fixture";
  let modelCalls = 0;
  const server = new VykorHttpServer({
    token, storePath: join(root, "sessions.db"), logger() {},
    services: { model: { list: () => [{ name: model, displayName: "Fixture",
      models: [{ id: model, label: "Fixture", provider: model, providerName: model }] }] } },
    async createAgent({ options }) {
      const agent = await createDefaultNodeAgent({
        ...options, approvalMode: "ask", permissionMode: "ask",
        settings: {
          ...options.settings!, model, apiFormat: "openai", permission: { mode: "ask" },
          plugins: { enabled: false }, memory: { enabled: false }, sandbox: { enabled: false },
        },
        client: { async *streamMessage() {
          modelCalls++;
          yield { type: "text_delta", delta: "Fixture reply" };
          yield { type: "complete", stopReason: "end_turn" };
        } },
      });
      return { agent, host: agent.host };
    },
  });
  try {
    const { url } = await server.listen();
    const { client: instance, lastPost: instancePost } = captureSessionPosts(url, token);
    const signal = AbortSignal.timeout(15_000);
    const options = { signal };
    const { project } = await instance.projects.inspect({ path: cwd }, options);
    const grant = await instance.sessionAccess.issue({
      projectIds: [project.id], operations: ["create", "create.reconcile", "prompt", "prompt.reconcile"],
    }, options);
    const { client: scoped, lastPost: scopedPost } = captureSessionPosts(url, grant.token);
    const scopedLibraryID = await scoped.session.library(options);
    expect(scopedLibraryID).not.toBe("");
    expect(await instance.session.library(options)).toBe(scopedLibraryID);

    const instanceSession = await instance.sessions.create({ cwd, model, projectId: project.id }, options);
    expect(instancePost()).toMatchObject({ path: createPath, status: 201, output: { session: { id: instanceSession.id, cwd } } });
    expectPayload("CreateSession", instancePost().input);
    expectPayload("SessionCreation", instancePost().output);
    expect(instancePost().output).not.toHaveProperty("status");

    const sessionID = `ordinary-${randomUUID()}`;
    const creation = await scoped.session.prepare({ sessionID, projectId: project.id, location: "current" as const, model }, options);
    const creationReconcile = `/sessions/${sessionID}/creation/reconcile`;
    await expect(scoped.session.reconcileCreation(creation, options)).resolves.toEqual({ status: "not_created" });
    expect(scopedPost()).toMatchObject({ path: creationReconcile, status: 200, output: { status: "not_created" } });
    expectPayload("OrdinarySessionCreate", scopedPost().input);
    await expect(instance.session.reconcileCreation(creation, options)).rejects.toMatchObject({ status: 403 });

    const scopedCreation = await scoped.session.create(creation, options);
    expect(scopedPost()).toMatchObject({ path: createPath, status: 201, output: { status: "created", session: { id: sessionID, cwd } } });
    expectPayload("OrdinarySessionCreate", scopedPost().input);
    expectPayload("OrdinarySessionCreation", scopedPost().output);
    expect(scopedPost().input).toMatchObject({ libraryID: scopedLibraryID });
    expect(scopedPost().input).not.toHaveProperty("cwd");
    await expect(scoped.session.create(creation, options)).resolves.toEqual(scopedCreation);

    const updated = await instance.sessions.update(sessionID, { metadata: { instanceOnly: "fixture" } }, options);
    expect(updated.metadata).toHaveProperty("instanceOnly", "fixture");
    await scoped.session.reconcileCreation(creation, options);
    expect(scopedPost()).toMatchObject({ path: creationReconcile, status: 200, output: { status: "created", session: { id: sessionID } } });
    expect(scopedPost().output).not.toHaveProperty("session.metadata.instanceOnly");
    expect((await instance.sessions.list({ signal })).map(session => session.id).sort()).toEqual([instanceSession.id, sessionID].sort());

    const instanceReceipt = await instance.sessions.admitPrompt(instanceSession.id, {
      id: randomUUID(), items: [{ type: "text", text: "Instance request" }],
    }, options);
    expect(instancePost()).toMatchObject({ path: `/sessions/${instanceSession.id}/prompts`, status: 202 });
    expectPayload("Prompt", instancePost().input);
    expectPayload("PromptReceipt", instancePost().output);
    expect(instancePost().output).toMatchObject({ input: { id: instanceReceipt.input.id }, run: { id: instanceReceipt.run?.id } });
    expect(instancePost().output).not.toHaveProperty("inputID");

    const inputID = `ordinary-${randomUUID()}`;
    const prompt = await scoped.session.prepare({ sessionID, inputID, text: "Scoped request" }, options);
    const scopedPromptPath = `/sessions/${sessionID}/prompts`;
    const promptReconcile = `${scopedPromptPath}/${inputID}/reconcile`;
    await expect(scoped.session.reconcilePrompt(prompt, options)).resolves.toEqual({ status: "not_admitted" });
    expect(scopedPost()).toMatchObject({ path: promptReconcile, status: 200, output: { status: "not_admitted" } });
    expectPayload("OrdinaryPrompt", scopedPost().input);
    await expect(instance.session.reconcilePrompt(prompt, options)).rejects.toMatchObject({ status: 403 });

    const scopedReceipt = await scoped.session.prompt(prompt, options);
    expect(scopedPost()).toMatchObject({ path: scopedPromptPath, status: 202,
      output: { status: "admitted", sessionID, inputID, runID: expect.any(String) } });
    expectPayload("OrdinaryPrompt", scopedPost().input);
    expectPayload("OrdinaryPromptReceipt", scopedPost().output);
    expect(scopedPost().output).not.toHaveProperty("input");
    expect(scopedPost().output).not.toHaveProperty("run");

    await expect(scoped.session.reconcilePrompt(prompt, options)).resolves.toEqual(scopedReceipt);
    expect(scopedPost()).toMatchObject({ path: promptReconcile, status: 200, output: scopedReceipt });
    await expect(scoped.session.reconcilePrompt({ ...prompt, text: "Changed request" }, options)).rejects.toMatchObject({ status: 409 });
    await expect(scoped.session.prompt(prompt, options)).resolves.toEqual(scopedReceipt);

    const runs = await Promise.all([
      waitForRun(instance, { sessionId: instanceSession.id, runId: instanceReceipt.run!.id, signal }),
      scoped.session.waitForRun({ sessionID, runID: scopedReceipt.runID! }, options),
    ]);
    for (const { run } of runs) expect(run.status, run.error ?? run.id).toBe("completed");
    const state = await instance.sessions.getState(sessionID, options);
    expect(state.inputs.map(input => input.id)).toEqual([inputID]);
    expect(state.runs.map(run => run.id)).toEqual([scopedReceipt.runID]);
    expect(modelCalls).toBe(2);
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
