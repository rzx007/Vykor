import { describe, expect, it } from "vitest"

import type { DesktopModel } from "../../../shared/session-types"
import {
  resolveBootstrapRuntimeSelection,
  resolveDesktopRuntimeSnapshot,
} from "./runtime-selection"
import { resolveProviderForModel } from "./session-operations"

const models: DesktopModel[] = [
  {
    id: "gpt-5.3-codex-spark",
    label: "GPT-5.3 Codex Spark",
    provider: "Codex Subscription",
    providerName: "codex",
  },
  {
    id: "gemini-2.5-pro",
    label: "Gemini 2.5 Pro",
    provider: "Gemini",
    providerName: "gemini",
  },
  {
    id: "gpt-5.4",
    label: "GPT-5.4",
    provider: "OpenAI",
    providerName: "openai",
  },
]

it("does not use settings provider to disambiguate a session model", async () => {
  const client = {
    runtime: { listModels: async () => [
      { name: "one", models: [{ id: "shared", providerName: "one" }] },
      { name: "two", models: [{ id: "shared", providerName: "two" }] },
    ] },
    system: { getSettings: async () => ({ provider: "two" }) },
  }
  await expect(resolveProviderForModel(client as never, "shared", undefined))
    .rejects.toThrow(/明确指定 provider/)
})

describe("resolveBootstrapRuntimeSelection", () => {
  it("prefers the configured provider and switches to one of its models when the saved model belongs elsewhere", () => {
    expect(resolveBootstrapRuntimeSelection(models, "gpt-5.3-codex-spark", "gemini")).toEqual({
      model: "gemini-2.5-pro",
      provider: "gemini",
    })
  })

  it("keeps the saved provider/model pair when they still match", () => {
    expect(resolveBootstrapRuntimeSelection(models, "gemini-2.5-pro", "gemini")).toEqual({
      model: "gemini-2.5-pro",
      provider: "gemini",
    })
  })

  it("derives the provider from the saved model when no provider is configured", () => {
    expect(resolveBootstrapRuntimeSelection(models, "gpt-5.4", undefined)).toEqual({
      model: "gpt-5.4",
      provider: "openai",
    })
  })

  it("falls back to the first available model when there is no saved runtime selection", () => {
    expect(resolveBootstrapRuntimeSelection(models, undefined, undefined)).toEqual({
      model: "gpt-5.3-codex-spark",
      provider: "codex",
    })
  })
})

describe("resolveDesktopRuntimeSnapshot", () => {
  it("returns a fallback model and provider without changing settings", () => {
    expect(
      resolveDesktopRuntimeSnapshot(models, {
        model: "gpt-5.3-codex-spark",
        provider: "gemini",
      })
    ).toMatchObject({
      defaultModel: "gemini-2.5-pro",
      defaultProvider: "gemini",
      configuredModel: "gpt-5.3-codex-spark",
      configuredProvider: "gemini",
    })
  })

  it("keeps a configured model visible when it is no longer in the loaded catalog", () => {
    const snapshot = resolveDesktopRuntimeSnapshot(models, {
      model: "legacy-model",
      provider: undefined,
    })

    expect(snapshot.defaultModel).toBe("legacy-model")
    expect(snapshot.models[0]).toMatchObject({
      id: "legacy-model",
      label: "legacy-model",
      providerName: "Configured",
    })
  })
})
