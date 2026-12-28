import { describe, expect, it, vi } from "vitest";

import { createBrowserTool } from "../browser-tool.js";

describe("Browser permissions", () => {
  it("does not turn a user-question callback into an approval capability", async () => {
    let started = false;
    const tool = createBrowserTool({ execute: async ({ approve }) => {
      if (await approve("Allow this site?")) started = true;
      return { url: "https://example.test", title: "Fixture", pageText: "" };
    } }, async () => "unused.png", async () => ({}));
    expect(await tool.execute({ action: "inspect" }, {
      cwd: ".", sessionId: "session", askUserPrompt: async () => "yes",
    })).toMatchObject({ isError: true });
    expect(started).toBe(false);
  });

  it("uses the runtime permission callback instead of a text answer", async () => {
    const requestPermission = vi.fn(async () => ({ status: "approved" as const }));
    const tool = createBrowserTool({
      execute: async ({ approve }) => {
        expect(await approve("Allow localhost?")).toBe(true);
        return { url: "http://127.0.0.1:8000", title: "Test", pageText: "" };
      },
    }, async () => "unused.png", async () => ({}));

    const result = await tool.execute({ action: "inspect" }, {
      cwd: ".",
      sessionId: "session-1",
      requestPermission,
    });

    expect(result.isError).toBeUndefined();
    expect(requestPermission).toHaveBeenCalledWith({
      toolName: "Browser",
      reason: "Allow localhost?",
      input: { action: "inspect" },
    });
  });
});

it("returns saved annotation selectors as data without adding tool actions", async () => {
  const annotations = [{ target: "button: 提交", comment: "增加留白", selector: "#target" }];
  const tool = createBrowserTool({ execute: async () => ({
    url: "http://localhost/fixture", title: "Fixture", pageText: "提交", annotations,
  }) }, async () => "unused.png", async () => ({}));
  const result = await tool.execute({ action: "inspect" }, {
    cwd: ".", sessionId: "s1", requestPermission: async () => ({ status: "approved" }),
  });
  const block = result.content.find(item => item.type === "text")!;
  expect(JSON.parse(block.text).annotations).toEqual([{ target: "button: 提交", comment: "增加留白", selector: "#target" }]);
  expect(tool.inputSchema).toMatchObject({ properties: { action: { enum: ["inspect", "navigate", "click", "type", "press", "steps", "scroll"] } } });
});

describe("Browser screenshot capability", () => {
  it("loads catalog capabilities only when the browser is used", async () => {
    const loadCatalog = vi.fn(async () => ({
      openai: { models: { "vision-test": { modalities: { input: ["text", "image"] } } } },
    }));
    const execute = vi.fn(async ({ includeScreenshot }: { includeScreenshot: boolean }) => ({
      url: "http://localhost", title: "Test", pageText: "Ready",
      ...(includeScreenshot ? { screenshotBytes: new Uint8Array([1]) } : {}),
    }));
    const tool = createBrowserTool({ execute }, async () => "screenshot.png", loadCatalog);
    expect(loadCatalog).not.toHaveBeenCalled();
    const result = await tool.execute({ action: "inspect" }, {
      cwd: ".", sessionId: "s1",
      requestConfiguration: { provider: "openai", model: "vision-test", apiFormat: "openai" },
      requestPermission: async () => ({ status: "approved" }),
    });
    expect(result.isError).not.toBe(true);
    expect(result.content.map((block) => block.type)).toEqual(["text", "image"]);
    expect(loadCatalog).toHaveBeenCalledOnce();
  });

  it("does not capture or persist a screenshot when the request model is not visual", async () => {
    const execute = vi.fn(async ({ includeScreenshot }: { includeScreenshot: boolean }) => ({
      url: "http://127.0.0.1:8000",
      title: "Test",
      pageText: "Page text",
      ...(includeScreenshot ? { screenshotBytes: new Uint8Array([1, 2, 3]) } : {}),
    }));
    const storeScreenshot = vi.fn(async () => "screenshot.png");
    const tool = createBrowserTool({ execute }, storeScreenshot, async () => ({}));

    const result = await tool.execute({ action: "inspect" }, {
      cwd: ".",
      sessionId: "session-1",
      settings: {
        provider: "custom-local",
        customProviders: [{
          id: "custom-local",
          displayName: "Local",
          baseUrl: "http://localhost",
          apiFormat: "openai",
          models: [{ id: "text-model", displayName: "Text", imageInputSupport: "unsupported" }],
        }],
      } as never,
      requestConfiguration: { model: "text-model", provider: "custom-local", apiFormat: "openai" },
      requestPermission: async () => ({ status: "approved" }),
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ includeScreenshot: false }));
    expect(storeScreenshot).not.toHaveBeenCalled();
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("Page text") }]);
  });

  it("captures and returns a screenshot when the request model has native image input", async () => {
    const execute = vi.fn(async ({ includeScreenshot }: { includeScreenshot: boolean }) => ({
      url: "http://127.0.0.1:8000",
      title: "Test",
      pageText: "Page text",
      ...(includeScreenshot ? { screenshotBytes: new Uint8Array([1, 2, 3]) } : {}),
    }));
    const storeScreenshot = vi.fn(async () => "screenshot.png");
    const tool = createBrowserTool({ execute }, storeScreenshot, async () => ({}));

    const result = await tool.execute({ action: "inspect" }, {
      cwd: ".",
      sessionId: "session-1",
      settings: {
        provider: "custom-local",
        customProviders: [{
          id: "custom-local",
          displayName: "Local",
          baseUrl: "http://localhost",
          apiFormat: "openai",
          models: [{ id: "vision-model", displayName: "Vision", imageInputSupport: "native" }],
        }],
      } as never,
      requestConfiguration: { model: "vision-model", provider: "custom-local", apiFormat: "openai" },
      requestPermission: async () => ({ status: "approved" }),
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ includeScreenshot: true }));
    expect(storeScreenshot).toHaveBeenCalledOnce();
    expect(result.content.map((block) => block.type)).toEqual(["text", "image"]);
  });
});

describe("Browser steps", () => {
  const run = async (steps: unknown) => {
    const execute = vi.fn(async (_input: { action: unknown }) => ({ url: "http://localhost", title: "t", pageText: "" }));
    const tool = createBrowserTool({ execute }, async () => "unused.png", async () => ({}));
    const result = await tool.execute({ action: "steps", steps }, {
      cwd: ".", sessionId: "s1", requestPermission: async () => ({ status: "approved" }),
    });
    return { result, execute };
  };

  it("passes click, type and press steps to the host", async () => {
    const steps = [
      { action: "type", elementId: "e1-0", text: "a" },
      { action: "click", elementId: "e1-1" },
      { action: "press", elementId: "e1-0", key: "Enter" },
    ];
    const { execute } = await run(steps);
    expect(execute.mock.calls[0]![0].action).toEqual({ action: "steps", steps });
  });

  it.each([
    [[]],
    [[{ action: "navigate", url: "http://localhost" }]],
    [[{ action: "click" }]],
    [Array.from({ length: 11 }, () => ({ action: "click", elementId: "e1-0" }))],
  ])("rejects invalid steps without touching the browser", async (steps) => {
    const { result, execute } = await run(steps);
    expect(result.isError).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });
});

it("takes a custom provider's image support from the session settings", async () => {
  const execute = vi.fn(async (_input: { includeScreenshot: boolean }) => ({ url: "http://localhost", title: "t", pageText: "" }));
  const settings = { provider: "gateway", customProviders: [{ id: "gateway", models: [{ id: "vision", imageInputSupport: "native" }] }] };
  const loadSettings = vi.fn(async () => settings as never);
  const tool = createBrowserTool({ execute }, async () => "unused.png", async () => ({}), loadSettings);
  await tool.execute({ action: "inspect" }, {
    cwd: ".", sessionId: "s1", requestConfiguration: { provider: "gateway", model: "vision" } as never,
    requestPermission: async () => ({ status: "approved" }),
  });
  expect(loadSettings).toHaveBeenCalledWith("s1");
  expect(execute.mock.calls[0]![0].includeScreenshot).toBe(true);
});
