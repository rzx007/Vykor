import type { RegisteredHookExecutor as IHookExecutor } from "@vykor/host-config";
import type { MutableToolRegistry as IToolRegistry } from "@vykor/agent-contracts";
import type { LoadedNativePlugin, PluginDiagnostic } from "@vykor/plugins";
import { activateNativePluginTools, type NativeToolActivationResult } from "./native-tools/activate.js";

export interface ActivateDiscoveredPluginsOptions {
  plugins: readonly LoadedNativePlugin[];
  cwd: string;
  settings?: import("@vykor/host-config").Settings;
  environmentKind?: "local" | "wsl";
  toolRegistry: IToolRegistry;
  hookExecutor: IHookExecutor;
  addCleanup(cleanup: () => Promise<void> | void, cleanupSync?: () => void): void;
  stageHooks?(register: () => void): void;
  onLog?: (message: string) => void;
  onDiagnostic?: (diagnostic: PluginDiagnostic, plugin: LoadedNativePlugin) => void;
}

export async function activateDiscoveredPlugins(
  options: ActivateDiscoveredPluginsOptions,
): Promise<NativeToolActivationResult[]> {
  const activations: NativeToolActivationResult[] = [];
  for (const plugin of options.plugins) {
    const hooks = plugin.components.hooks?.value ?? [];
    if (hooks.length) {
      const register = () => {
        const registered: string[] = [];
        const unregister = () => {
          for (const id of registered.reverse()) options.hookExecutor.unregister?.(id);
        };
        try {
          for (const hook of hooks) {
            options.hookExecutor.register(hook);
            registered.push(hook.id);
          }
        } catch (error) {
          unregister();
          throw error;
        }
        if (options.hookExecutor.unregister) options.addCleanup(unregister);
      };
      if (options.stageHooks) options.stageHooks(register);
      else register();
    }

    const activation = await activateNativePluginTools(plugin, {
      cwd: options.cwd,
      settings:options.settings,
      environmentKind: options.environmentKind,
      toolRegistry: options.toolRegistry,
      addCleanup: options.addCleanup,
      onLog: options.onLog,
    });
    activations.push(activation);
    for (const diagnostic of activation.diagnostics) options.onDiagnostic?.(diagnostic, plugin);
  }
  return activations;
}
