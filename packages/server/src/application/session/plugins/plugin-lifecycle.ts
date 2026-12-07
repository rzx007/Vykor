export type PluginLifecycleScope =
  | { kind: "global"; pluginId?: string }
  | { kind: "cwd"; cwd: string }
  | { kind: "session"; cwd: string; sessionId: string };
export interface PluginLifecycle {
  tryWithMaintenance<T>(scope: PluginLifecycleScope, work: () => Promise<T>): Promise<T | undefined>;
}
