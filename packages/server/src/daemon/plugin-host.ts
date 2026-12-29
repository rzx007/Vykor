import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getConfigDir } from "@vykor/host-config";
import { z } from "zod";
import type { VykorDaemonOptions } from "./default-daemon.js";

const policy = z.object({
  services: z.boolean().optional(),
  collaboration: z.boolean().optional(),
  pageBridge: z.boolean().optional(),
}).strict();

// Host policy never comes from project settings, the portable config or an HTTP request.
export async function pluginHostOptions(options: VykorDaemonOptions) {
  const path = join(getConfigDir(), "plugin-host.json");
  const raw = await readFile(path, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return "{}";
  });
  const parsed = JSON.parse(raw);
  if (parsed?.ai !== undefined) throw new Error("请移除 plugin-host.json 中的 ai 字段，改在插件管理页配置 AI 授权。");
  const config = policy.parse(parsed);
  const kernel = options.pluginKernel;
  const worker = config.services === false ? undefined : kernel?.worker ?? options.pluginWorker;
  return {
    pluginKernel: {
      ...kernel, worker,
      collaboration: config.collaboration !== false && kernel?.collaboration !== false,
      pageBridge: () => config.pageBridge !== false && (kernel?.pageBridge?.() ?? true),
    },
  };
}
