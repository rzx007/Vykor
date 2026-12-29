import { ExecutionRuntimeOwner } from "@vykor/execution-node";
import { ChannelConfigStore } from "@vykor/auth";
import { loadSettings, loadProjectSettings, mergeAgentEnvironmentSettings } from "@vykor/host-config";

import {
  createDefaultApplicationServices,
  type DaemonSettingsRef,
} from "../application/default-application-services.js";
import { createDefaultCommandCatalog } from "../commands/default-command-catalog.js";
import {
  startVykorServer,
  type VykorServerOptions,
} from "../http/server.js";

import { pluginHostOptions } from "./plugin-host.js";

export type VykorDaemonOptions = Pick<
  VykorServerOptions,
  | "allowedOrigins"
  | "channelConfigStore"
  | "host"
  | "logger"
  | "outsideProjectWorkspaceRoot"
  | "channelsWorkspaceRoot"
  | "port"
  | "store"
  | "storePath"
  | "storeFileMustExist"
  | "token"
  | "hostToken"
  | "version"
  | "executionSurface"
  | "browserHost"
  | "enableDesktopBrowser"
  | "enableBrowserDeveloper"
  | "desktopComputerToken"
  | "deferBackgroundActivation"
  | "prepareEventStorage"
  | "pluginKernel"
> & { pluginWorker?: string | URL };

/** Starts the opinionated daemon application with all standard resource services installed. */
export async function startVykorDaemon(
  options: VykorDaemonOptions = {},
) {
  const settingsRef: DaemonSettingsRef = {
    current: await loadSettings({}),
    async reload() {
      return await loadSettings({});
    },
  };
  const { pluginKernel: host } = await pluginHostOptions(options);
  const pluginKernel = {
    ...host,
    pageBridge: () => settingsRef.current.plugins?.uiEnabled !== false && host.pageBridge(),
  };
  const startupAgentEnvironment = settingsRef.current.agentEnvironment;
  const kindOverride = process.env.VYKOR_AGENT_ENVIRONMENT === "native" || process.env.VYKOR_AGENT_ENVIRONMENT === "wsl" ? process.env.VYKOR_AGENT_ENVIRONMENT : undefined;
  const getSettingsForCwd = async (cwd: string) => {
    const effective = await loadSettings(undefined, {
      includeProject: true,
      projectRoot: cwd,
    });
    const project = (await loadProjectSettings(cwd))?.agentEnvironment;
    return { ...effective, agentEnvironment: mergeAgentEnvironmentSettings(startupAgentEnvironment,
      project, kindOverride ? { kind: kindOverride } : undefined) };
  };
  const executionOwner = new ExecutionRuntimeOwner();
  try {
    return await startVykorServer({
      executionOwner,
      ...options,
      pluginKernel,
      executionSurface: options.executionSurface ?? "desktop_managed",
      channelConfigStore: options.channelConfigStore ?? new ChannelConfigStore(),
      settings: settingsRef.current,
      getSettings: () => settingsRef.current,
      getSettingsForCwd,
      services: {
        commandCatalog: createDefaultCommandCatalog(getSettingsForCwd),
        ...createDefaultApplicationServices(settingsRef, startupAgentEnvironment, executionOwner, options.version, getSettingsForCwd, pluginKernel.pageBridge),
      },
    });
  } catch (error) {
    await executionOwner.close();
    throw error;
  }
}
