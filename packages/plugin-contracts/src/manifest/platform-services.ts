import type { ServiceMethod } from "./services.js";

/** These identities stay reserved even when the host does not load the corresponding services. */
export const BUILTIN_PLUGIN_IDS = {
  storage: "vykor.storage", model: "vykor.model", assistant: "vykor.assistant",
  agent: "vykor.agent", chat: "vykor.chat", development: "vykor.development", feishu: "vykor.feishu",
} as const;

/** Platform-owned services available to a trusted Native Plugin v3 package. */
export const PLATFORM_SERVICE_CONTRACTS = {
  "vykor.storage@1": {
    has: { input: { key: "string" }, output: "boolean" },
  },
  "vykor.model@1": {
    generate: { input: { instruction: "string", input: "string" }, output: "string" },
  },
  "vykor.assistant@1": {
    ask: { input: { thread: "string", context: "string", input: "string" }, output: "string" },
    reset: { input: { thread: "string" }, output: "boolean" },
  },
} satisfies Record<string, Record<string, ServiceMethod>>;

export type PlatformServiceContract = keyof typeof PLATFORM_SERVICE_CONTRACTS;

export function platformAIService(contract: string) {
  if (contract === "vykor.model@1") return "model";
  if (contract === "vykor.assistant@1") return "assistant";
  return undefined;
}
