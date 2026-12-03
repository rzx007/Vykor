export interface PermissionDecision {
  action: "allow" | "deny" | "ask";
  reason?: string;
}

export interface RuntimeEnvironmentConfig {
  kind: "native" | "wsl";
  distribution?: string;
  shell?: { executable: string; args: string[] };
  env?: Record<string, string>;
  secretEnv?: string[];
}

export interface RuntimeEnvironmentSettingsSnapshot {
  userConfig: RuntimeEnvironmentConfig;
  projectConfig: RuntimeEnvironmentConfig | null;
  activeDefault: RuntimeEnvironmentConfig;
  effective: RuntimeEnvironmentConfig;
  source: string;
  restartRequired: boolean;
  wslSupported: boolean;
  inheritedVariableNames: string[];
  distributions: string[];
  secretRevision: string;
}

export interface SaveRuntimeEnvironmentInput {
  cwd?: string;
  config: RuntimeEnvironmentConfig | null;
  expected: RuntimeEnvironmentConfig | null;
  secrets?: Record<string, string | null>;
  expectedSecretRevision?: string;
}

export interface CheckRuntimeEnvironmentInput {
  cwd: string;
  config: RuntimeEnvironmentConfig;
}

export interface RuntimeEnvironmentCheck {
  name: string;
  status: "ok" | "warning" | "failed";
  detail: string;
}

export interface PermissionSettingsRules {
  mode: "ask" | "auto_review" | "full_access";
  allowedTools?: string[];
  deniedTools?: string[];
  autoApproveTools?: string[];
  deniedCommands?: string[];
  pathRules?: Array<{ pattern: string; allow: boolean }>;
}

export interface IsolationSettings {
  enabled: boolean;
  failIfUnavailable: boolean;
  enabledPlatforms: Array<"linux" | "wsl" | "macos">;
  filesystem: {
    allowRead: string[];
    denyRead: string[];
    allowWrite: string[];
    denyWrite: string[];
    extraAllowedRoots: string[];
  };
  network: {
    mode: "none" | "bridge" | "host" | "proxy";
    allowedDomains: string[];
    deniedDomains: string[];
    strictDomainPolicy: boolean;
  };
  srt: { runtimeCommand: string };
}

export interface PermissionSettingsSnapshot {
  permission: PermissionSettingsRules;
  sandbox: IsolationSettings;
  isolationAvailable: boolean;
  isolationReason: string | null;
  environment: "native" | "wsl";
}

export interface CheckPermissionSettingsInput {
  permission: PermissionSettingsRules;
  toolName: string;
  path?: string;
  command?: string;
  cwd: string;
}

export interface SavedApprovalSummary {
  id: string;
  sessionId: string;
  toolName: string;
  updatedAt: number;
}
