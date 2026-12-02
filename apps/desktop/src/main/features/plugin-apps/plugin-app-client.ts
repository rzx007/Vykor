import type { VykorClient } from "@rzx/client"

export type PluginAppClient = Pick<VykorClient, "protocol" | "sessions" | "runtime" | "pluginApps"> & {
  system: Pick<VykorClient["system"], "getSettings">
}
