import type { DaemonControlService } from "../../control/daemon-control-service.js";

export type PluginLifecycleScope =
  | { kind: "global"; pluginId?: string }
  | { kind: "cwd"; cwd: string }
  | { kind: "session"; cwd: string; sessionId: string };
export interface PluginLifecycle {
  tryWithMaintenance<T>(scope: PluginLifecycleScope, work: () => Promise<T>): Promise<T | undefined>;
}

export function createExclusivePluginLifecycle(
  control: Pick<DaemonControlService, "acquireCwdMutation" | "acquireGlobalMutation">,
): PluginLifecycle {
  return {
    async tryWithMaintenance(scope, work) {
      const lease = scope.kind === "cwd" ? control.acquireCwdMutation(scope.cwd) : control.acquireGlobalMutation();
      if (!lease) return;
      try {
        return await work();
      } finally {
        lease.release();
      }
    },
  };
}
