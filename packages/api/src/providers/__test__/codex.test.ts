import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCodexHeaders, CodexSubscriptionClient, resolveCodexUrl } from "../codex";
import type { StreamEvent } from "@vykor/agent-contracts";

function jwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

describe("Codex native image generation", () => {
  afterEach(() => vi.unstubAllGlobals());
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
  const badChecksum = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFPsAAAAASUVORK5CYII=";
  const still = Buffer.from(png, "base64");
  const badHeader = Buffer.from(still);
  badHeader[26] = 1; // PNG defines a single compression method, 0.
  badHeader.writeUInt32BE(crc32(badHeader.subarray(12, 29)), 29);
  const animationControl = Buffer.alloc(20);
  animationControl.writeUInt32BE(8);
  animationControl.write("acTL", 4, "ascii");
  animationControl.writeUInt32BE(2, 8);
  animationControl.writeUInt32BE(crc32(animationControl.subarray(4, 16)), 16);
  const animated = Buffer.concat([still.subarray(0, 33), animationControl, still.subarray(33)]);
  const image = { id: "img_1", type: "image_generation_call", status: "generating" };
  const started = { type: "response.output_item.added", item: image };
  const done = (result: string) => ({ type: "response.output_item.done", item: { ...image, result } });
  const complete = { type: "response.completed", response: {} };
  const collect = async (client: CodexSubscriptionClient, events: StreamEvent[] = [], signal?: AbortSignal) => {
    for await (const event of client.streamMessage({
      model: "test",
      messages: [],
      allowImageGeneration: true,
      abortSignal: signal,
      tools: [{ name: "Read", description: "read", inputSchema: {}, execute: async () => ({ content: [] }) }],
    })) events.push(event);
    return events;
  };

  function fixture(newline = "\n") {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({
      start: controller => { stream = controller; },
      cancel,
    });
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(body));
    vi.stubGlobal("fetch", fetch);
    return {
      client: new CodexSubscriptionClient({ apiKey: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }) }),
      fetch, body, cancel,
      send: (...frames: object[]) => stream.enqueue(encoder.encode(frames.map(frame => `data: ${JSON.stringify(frame)}${newline}${newline}`).join(""))),
      close: () => stream.close(),
      disconnect: () => stream.error(new TypeError("network disconnected")),
    };
  }

  it.each([
    { name: "complete PNG", frames: [done(png), complete], ok: true, stop: "stop" },
    { name: "missing final image", frames: [complete], ok: false, stop: "stop" },
    { name: "truncated PNG", frames: [done(png.slice(0, -16)), complete], ok: false, stop: "stop" },
    { name: "bad PNG checksum", frames: [done(badChecksum), complete], ok: false, stop: "stop" },
    { name: "invalid PNG header with correct checksum", frames: [done(badHeader.toString("base64")), complete], ok: false, stop: "stop" },
    { name: "animated PNG", frames: [done(animated.toString("base64")), complete], ok: false, stop: "stop" },
    { name: "non-PNG MIME", frames: [{
      type: "response.output_item.done", item: { ...image, result: png, media_type: "image/jpeg" },
    }, complete], ok: false, stop: "stop" },
    { name: "oversized Base64", frames: [done("A".repeat(Math.ceil(10 * 1024 * 1024 / 3) * 4 + 4)), complete], ok: false, stop: "stop" },
    { name: "complete PNG at output limit", frames: [{
      type: "response.incomplete",
      response: { incomplete_details: { reason: "max_output_tokens" }, output: [{ ...image, result: png }] },
    }], ok: true, stop: "max_tokens" },
  ])("settles $name while the HTTP body stays open", async ({ frames, ok, stop }) => {
    const f = fixture();
    f.send(started, started,
      { type: "response.image_generation_call.generating", item_id: image.id },
      { type: "response.image_generation_call.completed", item_id: image.id, result: png },
      ...frames);
    const events = await collect(f.client);
    expect(events).toEqual([
      { type: "image_generation_started", imageId: image.id },
      ...(ok ? [{ type: "image_generation_completed", imageId: image.id, data: still }] : []),
      { type: "complete", stopReason: stop },
    ]);
    expect(JSON.parse(String(f.fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      tool_choice: "auto",
      tools: [expect.objectContaining({ type: "function", name: "Read" }), { type: "image_generation" }],
    });
    expect(f.cancel).toHaveBeenCalledTimes(1);
    expect(f.body.locked).toBe(false);
  }, 1_000);

  it("recognizes CRLF terminals before the connection closes", async () => {
    const f = fixture("\r\n");
    f.send(started, done(png), complete);
    expect(await collect(f.client)).toContainEqual({
      type: "image_generation_completed", imageId: image.id, data: still,
    });
    expect(f.body.locked).toBe(false);
  }, 1_000);

  it.each(["content filter", "missing terminal", "bare terminal", "bare terminal before image", "disconnect", "cancel"] as const)(
    "never delivers staged bytes after %s", async mode => {
      const f = fixture();
      const events: StreamEvent[] = [];
      const abort = new AbortController();
      const result = collect(f.client, events, abort.signal).catch((error: unknown) => error);
      if (mode === "bare terminal before image") f.send({ type: "response.completed" });
      f.send(started, done(png));
      await vi.waitFor(() => expect(events).toContainEqual({ type: "image_generation_started", imageId: image.id }));
      if (mode === "content filter") f.send({ type: "response.incomplete", response: { incomplete_details: { reason: "content_filter" } } });
      if (mode === "missing terminal" || mode === "bare terminal before image") f.close();
      if (mode === "bare terminal") {
        f.send({ type: "response.completed" });
        f.close();
      }
      if (mode === "disconnect") f.disconnect();
      if (mode === "cancel") abort.abort(new Error("cancelled"));
      expect(await result).toMatchObject(mode === "cancel" ? { message: "cancelled" }
        : { info: { retryable: false } });
      expect(events).toEqual([{ type: "image_generation_started", imageId: image.id }]);
      expect(f.body.locked).toBe(false);
    },
  );
});

describe("resolveCodexUrl", () => {
  it("defaults to chatgpt codex responses", () => {
    expect(resolveCodexUrl()).toBe("https://chatgpt.com/backend-api/codex/responses");
  });

  it("normalizes backend-api and codex URLs", () => {
    expect(resolveCodexUrl("https://chatgpt.com/backend-api")).toBe(
      "https://chatgpt.com/backend-api/codex/responses",
    );
    expect(resolveCodexUrl("https://chatgpt.com/backend-api/codex")).toBe(
      "https://chatgpt.com/backend-api/codex/responses",
    );
  });
});

describe("buildCodexHeaders", () => {
  it("extracts chatgpt account id from the access token", () => {
    const token = jwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_123" },
    });
    const headers = buildCodexHeaders(token);
    expect(headers.Authorization).toBe(`Bearer ${token}`);
    expect(headers["chatgpt-account-id"]).toBe("acct_123");
  });
});

describe("CodexSubscriptionClient phases", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("reports incoming stream bytes even when they contain only a heartbeat", async () => {
    const encoder = new TextEncoder();
    vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(": keepalive\n\n"));
        controller.enqueue(encoder.encode('data: {"type":"response.completed"}\n\n'));
        controller.close();
      },
    })));
    const client = new CodexSubscriptionClient({ apiKey: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }) });
    let reads = 0;
    for await (const _event of client.streamMessage({ model: "m", messages: [], onStreamActivity: () => { reads++; } })) { /* consume */ }
    expect(reads).toBe(2);
  });
  it("keeps cache-inclusive input and missing output distinct from zero", async () => {
    vi.stubGlobal("fetch", async () => new Response('data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"input_tokens_details":{"cached_tokens":7}}}}\n\n', {
      headers: { "content-type": "text/event-stream" },
    }));
    const client = new CodexSubscriptionClient({ apiKey: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }) });
    const events = [];
    for await (const event of client.streamMessage({ model: "m", messages: [] })) events.push(event);
    expect(events.find(event => event.type === "usage")).toMatchObject({ usage: { metering: {
      knownInputTokens: 10, knownOutputTokens: 0, completeness: "partial", inputIncludesCache: true,
    } } });
  });

  it("preserves optional function parameters instead of relying on Responses strict normalization", async () => {
    const schema = { type: "object", properties: { file_path: { type: "string" },
      content: { type: "string" }, content_from: { type: "string" }, expected_sha256: { type: "string" } },
      required: ["file_path"], additionalProperties: false };
    const original = structuredClone(schema);
    let tools: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      tools = JSON.parse(String(init?.body)).tools;
      return new Response('data: {"type":"response.completed"}\n\n', { headers: { "content-type": "text/event-stream" } });
    });
    const client = new CodexSubscriptionClient({ apiKey: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }) });
    for await (const _event of client.streamMessage({ model: "gpt-test", messages: [], tools: [{ name: "Write", description: "fixture",
      inputSchema: schema, execute: async () => ({ content: [] }) }] })) { /* consume */ }
    expect(tools[0]).toMatchObject({ type: "function", name: "Write", strict: false, parameters: {
      required: ["file_path"], additionalProperties: false,
    } });
    expect(tools[0]?.parameters).toEqual(original);
    expect(schema).toEqual(original);
  });

  it("streams commentary phases and preserves them when replaying assistant messages", async () => {
    const token = jwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_123" },
    });
    let requestBody: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const frames = [
        { type: "response.output_item.added", item: { id: "msg_1", type: "message", phase: "commentary" } },
        { type: "response.output_text.delta", item_id: "msg_1", delta: "Checking the build." },
        { type: "response.completed", response: { usage: { input_tokens: 2, output_tokens: 3 } } },
      ];
      return new Response(
        frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }));

    const client = new CodexSubscriptionClient({ apiKey: token });
    const events = [];
    for await (const event of client.streamMessage({
      model: "gpt-test",
      system: "system",
      messages: [{ type: "assistant", content: "Starting.", phase: "commentary" }],
    })) {
      events.push(event);
    }

    expect(events[0]).toEqual({
      type: "text_delta",
      delta: "Checking the build.",
      phase: "commentary",
    });
    expect(requestBody?.input).toEqual([expect.objectContaining({
      type: "message",
      role: "assistant",
      phase: "commentary",
    })]);
  });
});

describe("CodexSubscriptionClient stream completion validation", () => {
  afterEach(() => vi.unstubAllGlobals());

  function sse(frames: Array<Record<string, unknown>>, headers: Record<string, string> = {}): Response {
    return new Response(
      frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
      { status: 200, headers: { "content-type": "text/event-stream", ...headers } },
    );
  }

  function clientWith(response: () => Response) {
    vi.stubGlobal("fetch", vi.fn(async () => response()));
    return new CodexSubscriptionClient({
      apiKey: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_123" } }),
    });
  }

  async function collect(client: CodexSubscriptionClient) {
    const events: any[] = [];
    for await (const event of client.streamMessage({
      model: "gpt-test",
      messages: [{ type: "user", content: "hi" }],
    })) {
      events.push(event);
    }
    return events;
  }

  it.each([
    ["server_error", "server", true], ["rate_limit_exceeded", "rate_limit", true],
    ["usage_limit_reached", "quota", false], ["invalid_request_error", "invalid_request", false],
  ])("classifies nested response.failed %s errors", async (code, kind, retryable) => {
    const client = clientWith(() => sse([
      { type: "response.failed", request_id: "req-event", response: { error: { code, message: "upstream failed" } } },
    ]));
    await expect(collect(client)).rejects.toMatchObject({
      info: { kind, phase: "stream", retryable, requestId: "req-event" },
    });
  });

  it("recognizes an explicit upstream disconnect in a Codex error event", async () => {
    const client = clientWith(() => sse([
      { type: "error", message: "Upstream stream terminated unexpectedly before completion" },
    ]));
    await expect(collect(client)).rejects.toMatchObject({
      info: { kind: "stream_incomplete", phase: "stream", retryable: true },
    });
  });

  it.each([{ request_id: "req-disconnect" }, { code: "gateway_error" }])("recognizes a disconnect with diagnostic fields %j", async (fields) => {
    const client = clientWith(() => sse([
      { type: "error", message: "Upstream stream terminated unexpectedly before completion", ...fields },
    ]));
    await expect(collect(client)).rejects.toMatchObject({ info: { kind: "stream_incomplete", retryable: true } });
  });

  it("preserves response header retry hints on a mid-stream Codex error", async () => {
    const client = clientWith(() => sse([
      { type: "error", code: "rate_limit_exceeded", message: "slow down" },
    ], { "retry-after": "20", "x-request-id": "req-stream-header" }));
    await expect(collect(client)).rejects.toMatchObject({
      info: { kind: "rate_limit", retryable: true, retryAfterMs: 20_000, requestId: "req-stream-header" },
    });
  });

  it("preserves structured quota and retry headers on HTTP errors", async () => {
    const quota = clientWith(() => new Response(JSON.stringify({
      error: { code: "insufficient_quota", message: "quota exhausted" },
    }), { status: 429, headers: { "retry-after": "20", "x-request-id": "req-quota" } }));
    await expect(collect(quota)).rejects.toMatchObject({
      info: { kind: "quota", retryable: false, statusCode: 429, requestId: "req-quota" },
    });
    const limited = clientWith(() => new Response(JSON.stringify({
      error: { code: "rate_limit_exceeded", message: "slow down" },
    }), { status: 429, headers: { "retry-after": "20", "x-request-id": "req-rate" } }));
    await expect(collect(limited)).rejects.toMatchObject({
      info: { kind: "rate_limit", retryable: true, statusCode: 429, retryAfterMs: 20_000,
        requestId: "req-rate" },
    });
  });

  it("does not invent usage, and retains a snapshot before a protocol error", async () => {
    const unknown = clientWith(() => sse([{ type: "response.completed", response: {} }]));
    expect((await collect(unknown)).filter((event) => event.type === "usage")).toEqual([]);

    const partial = clientWith(() => sse([
      { type: "response.in_progress", response: { usage: { input_tokens: 7, output_tokens: 2 } } },
      { type: "response.failed", error: { code: "invalid_request", message: "bad" } },
    ]));
    const usages: any[] = [];
    await expect((async () => {
      for await (const event of partial.streamMessage({ model: "gpt-test", messages: [{ type: "user", content: "hi" }] })) {
        if (event.type === "usage") usages.push(event.usage);
      }
    })()).rejects.toMatchObject({ name: "ModelRequestFailure" });
    expect(usages).toMatchObject([{ inputTokens: 7, outputTokens: 2, metering: { completeness: "partial" } }]);
  });

  it("rejects a stream that ends without response.completed", async () => {
    const client = clientWith(() => sse([
      { type: "response.output_text.delta", item_id: "msg_1", delta: "half" },
    ]));
    await expect(collect(client)).rejects.toMatchObject({
      name: "ModelRequestFailure",
      info: { kind: "stream_incomplete", phase: "stream", retryable: true },
    });
  });

  it("treats response.incomplete with max_output_tokens as a length-limited completion", async () => {
    const client = clientWith(() => sse([
      { type: "response.output_text.delta", item_id: "msg_1", delta: "cut off" },
      {
        type: "response.incomplete",
        response: {
          incomplete_details: { reason: "max_output_tokens" },
          usage: { input_tokens: 1, output_tokens: 2 },
        },
      },
    ]));
    const events = await collect(client);
    expect(events.filter((event) => event.type === "text_delta").map((event) => event.delta))
      .toEqual(["cut off"]);
    expect(events.find((event) => event.type === "complete")!.stopReason).toBe("max_tokens");
  });

  it("does not treat a content-filter incomplete as a normal completion", async () => {
    const client = clientWith(() => sse([
      {
        type: "response.incomplete",
        response: { incomplete_details: { reason: "content_filter" } },
      },
    ]));
    await expect(collect(client)).rejects.toMatchObject({
      name: "ModelRequestFailure",
      info: { kind: "protocol", retryable: false },
    });
  });

  it("marks malformed tool arguments for correction without failing the model stream", async () => {
    const client = clientWith(() => sse([
      {
        type: "response.output_item.done",
        item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "Read", arguments: "{" },
      },
      { type: "response.completed", response: { usage: { input_tokens: 0, output_tokens: 0 } } },
    ]));
    const events = await collect(client);
    expect(events.find((event) => event.type === "tool_use_start")).toMatchObject({
      toolUse: { id: "call_1", name: "Read", inputError: { reason: "invalid_json" } },
    });
    expect(events.at(-1)).toMatchObject({ type: "complete", stopReason: "tool_use" });
  });

  it("surfaces an invalid request as a non-retryable failure", async () => {
    const client = clientWith(() => sse([
      { type: "response.failed", error: { code: "invalid_request", message: "bad" } },
    ]));
    await expect(collect(client)).rejects.toMatchObject({
      name: "ModelRequestFailure",
      info: { kind: "invalid_request", retryable: false },
    });
  });
});

describe("CodexSubscriptionClient native image input", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends ordered text and image input blocks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oh-codex-image-"));
    try {
      const imagePath = join(dir, "cached.png");
      const original = await sharp({
        create: { width: 2400, height: 1200, channels: 3, background: "yellow" },
      }).png().toBuffer();
      await writeFile(imagePath, original);
      let requestBody: any;
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body));
        return new Response(
          `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }));
      const client = new CodexSubscriptionClient({
        apiKey: jwt({
          "https://api.openai.com/auth": { chatgpt_account_id: "acct_123" },
        }),
      });
      for await (const _ of client.streamMessage({
        model: "gpt-test",
        messages: [{
          type: "user",
          content: [
            { type: "text", text: "describe" },
            { type: "image", source: { type: "file", mediaType: "image/png", path: imagePath } },
          ],
        }],
      })) {}

      expect(requestBody.input[0].content[0]).toEqual({ type: "input_text", text: "describe" });
      const url = requestBody.input[0].content[1].image_url as string;
      expect(url).toMatch(/^data:image\/png;base64,/);
      expect(url).not.toContain(original.toString("base64"));
      expect(await sharp(Buffer.from(url.slice(url.indexOf(",") + 1), "base64")).metadata())
        .toMatchObject({ width: 2000, height: 1000 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("prepares image metadata while preserving the source path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oh-codex-image-"));
    try {
      const imagePath = join(dir, "large.png");
      await sharp({
        create: { width: 2100, height: 700, channels: 3, background: "black" },
      }).png().toFile(imagePath);
      const client = new CodexSubscriptionClient({
        apiKey: jwt({
          "https://api.openai.com/auth": { chatgpt_account_id: "acct_123" },
        }),
      });

      const prepared = await client.prepareUserContent!([{
        type: "image",
        source: { type: "file", mediaType: "image/png", path: imagePath },
      }]);

      expect((prepared as any[])[0].source).toMatchObject({
        path: imagePath,
        prepared: { width: 2000, height: 667, mediaType: "image/png" },
      });
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("sends tool-result images as function call output content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oh-codex-tool-image-"));
    try {
      const imagePath = join(dir, "screenshot.png");
      const image = await sharp({
        create: { width: 10, height: 10, channels: 3, background: "green" },
      }).png().toBuffer();
      await writeFile(imagePath, image);
      let requestBody: any;
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body));
        return new Response(
          `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }));
      const client = new CodexSubscriptionClient({
        apiKey: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_123" } }),
      });

      for await (const _ of client.streamMessage({
        model: "gpt-test",
        messages: [{
          type: "tool_result",
          toolUseId: "t1",
          content: [
            { type: "text", text: "page inspected" },
            { type: "image", source: { type: "file", mediaType: "image/png", path: imagePath } },
          ],
        }],
      })) {}

      expect(requestBody.input[0]).toEqual({
        type: "function_call_output",
        call_id: "t1",
        output: [
          { type: "input_text", text: "page inspected" },
          {
            type: "input_image",
            image_url: `data:image/png;base64,${image.toString("base64")}`,
          },
        ],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
