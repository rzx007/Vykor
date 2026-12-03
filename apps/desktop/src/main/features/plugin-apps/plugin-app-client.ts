import type { VykorClient } from "@rzx/client"

export type PluginAppClient = Pick<VykorClient, "protocol" | "pluginApps">
