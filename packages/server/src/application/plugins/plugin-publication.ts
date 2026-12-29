import type { InstalledPluginRecord, PreparePluginPublication, PublishPluginInstall } from "@vykor/plugins";

type PluginAction = "install" | "enable" | "disable" | "uninstall";

export class PluginInUseError extends Error {
  constructor() {
    super("插件运行环境正在使用，请等当前任务结束后重试。");
  }
}

export interface PluginInstallLifecycle {
  publishInstallation?: PublishPluginInstall;
  beforePublish?(input: {
    action: PluginAction;
    pluginId: string;
    previous: InstalledPluginRecord | undefined;
    verifyCurrent: () => Promise<void>;
  }): Promise<{ release(): void } | undefined>;
  onAdded?(): void | Promise<void>;
}

export function preparePluginPublication(lifecycle: PluginInstallLifecycle, action: PluginAction): PreparePluginPublication {
  return async (previous, pluginId, verifyCurrent) => {
    const lease = await lifecycle.beforePublish?.({ action, pluginId, previous, verifyCurrent });
    return lifecycle.publishInstallation
      ? { release: lease && (() => lease.release()), publishInstallation: lifecycle.publishInstallation }
      : lease;
  };
}

/** Notify after a durable commit unless releasing the maintenance lease already does so. */
export async function publishPluginMutation<T>(
  action: PluginAction,
  lifecycle: PluginInstallLifecycle | undefined,
  commit: (beforePublish?: PreparePluginPublication) => Promise<T>,
): Promise<{ result: T; notification?: { error: unknown } }> {
  const prepare = lifecycle && preparePluginPublication(lifecycle, action);
  let hasLease = false;
  const result = await commit(prepare && (async (...args) => {
    const prepared = await prepare(...args);
    hasLease = !!prepared?.release;
    return prepared;
  }));
  try {
    if (!hasLease) await lifecycle?.onAdded?.();
    return { result };
  } catch (error) {
    return { result, notification: { error } };
  }
}
