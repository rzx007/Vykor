import type { InstalledPluginRecord, PreparePluginPublication } from "@vykor/plugins";

type PluginAction = "install" | "enable" | "disable" | "uninstall";

export class PluginInUseError extends Error {
  constructor() {
    super("插件运行环境正在使用，请等当前任务结束后重试。");
  }
}

export interface PluginInstallLifecycle {
  beforePublish?(input: {
    action: PluginAction;
    pluginId: string;
    previous: InstalledPluginRecord | undefined;
    verifyCurrent: () => Promise<void>;
  }): Promise<{ release(): void } | undefined>;
  onAdded?(): void | Promise<void>;
}

/** Notify after a durable commit unless releasing the maintenance lease already does so. */
export async function publishPluginMutation<T>(
  action: PluginAction,
  lifecycle: PluginInstallLifecycle | undefined,
  commit: (beforePublish?: PreparePluginPublication) => Promise<T>,
): Promise<{ result: T; notification?: { error: unknown } }> {
  const prepare = lifecycle?.beforePublish;
  let hasLease = false;
  const result = await commit(prepare && (async (previous, pluginId, verifyCurrent) => {
    const lease = await prepare.call(lifecycle, { action, pluginId, previous, verifyCurrent });
    hasLease = lease !== undefined;
    return lease;
  }));
  try {
    if (!hasLease) await lifecycle?.onAdded?.();
    return { result };
  } catch (error) {
    return { result, notification: { error } };
  }
}
