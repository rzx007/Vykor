import {
  VykorClient,
  readSessionRuntimeConfig,
  type SessionRecord,
  type ApprovalMode,
  type WorkMode,
} from "@rzx/client";

import type { FrontendConfig } from "../../types";
import type { SessionCommandAdmin } from "../commands/session-commands";

export interface DefaultRuntimeSettings {
  model: string;
  approvalMode?: ApprovalMode;
  workMode?: WorkMode;
  pluginsEnabled?: boolean;
  provider?: string;
  baseUrl?: string;
  apiFormat?: "anthropic" | "openai";
}

export function normalizeSessionMode(value: unknown): "coordinator" | null {
  return value === "coordinator" ? "coordinator" : null;
}

export function statusSessionMode(value: unknown): "coordinator" | "direct" {
  return normalizeSessionMode(value) ?? "direct";
}

export function shouldAutoActivateSession(
  session: SessionRecord,
  defaultModel: string,
  pluginsEnabled: boolean | undefined | null,
): boolean {
  const runtime = readSessionRuntimeConfig(session);
  return runtime.model === defaultModel
    && (runtime.pluginsEnabled ?? true) === (pluginsEnabled ?? true);
}

export type TuiDaemonAdmin = SessionCommandAdmin;

export function createDaemonConnection(daemon: FrontendConfig["daemon"]) {
  if (!daemon?.url) return null;
  const options = {
    baseUrl: daemon.url,
    token: daemon.token ?? undefined,
  };
  const client = new VykorClient(options);
  return {
    client,
    getAdmin: (): TuiDaemonAdmin => client,
  };
}
