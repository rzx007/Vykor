export * from "./shared/diagnostics.js";
export { pluginId, pluginManifestSchema, type VykorPluginManifest, type PluginManifest } from "./manifest/schema.js";
export * from "./manifest/validate.js";
export * from "./installation/paths.js";
export * from "./shared/types.js";
export * from "./components/agents.js";
export * from "./components/hooks.js";
export * from "./components/mcp.js";
export * from "./components/skills.js";
export * from "./components/tools.js";
export * from "./loading/load-native-plugin.js";
export * from "./installation/cache.js";
export * from "./installation/installer.js";
export * from "./installation/store.js";
export * from "./installation/verify.js";
export * from "./installation/relocation.js";
export * from "./activation/activate.js";

export * from "./components/apps.js";
export * from "./components/app-resources.js";
export * from "./components/desktop.js";
export { PluginKernel, type KernelEvent } from "./kernel/dispatcher.js";
export { processRuntime } from "./kernel/process.js";
export { fault, errorCode, type BuiltinContext, type ProxyMethod, type Runtime, type StateFrame } from "./kernel/context.js";
export { assertCompatible, platformContract, type VerifiedPackage } from "./manifest/services.js";

export { isOptionalPluginPermission } from "@vykor/plugin-contracts/desktop";
