export interface GitDetection {
  environment: "native" | "wsl";
  distribution?: string;
  available: boolean;
  version?: string;
  executable?: string;
  error?: string;
}

export interface GitIdentity {
  name: { value: string; source: string };
  email: { value: string; source: string };
  configuredName: string;
  configuredEmail: string;
}

export interface GitIdentityEdit {
  name: string;
  email: string;
  expectedName: string;
  expectedEmail: string;
}

export interface ProjectGitSettingsInput {
  projectId?: string;
  environment: "native" | "wsl";
}

export interface UpdateProjectGitIdentityInput extends ProjectGitSettingsInput, GitIdentityEdit {
  target: string;
  scope: "global" | "project";
}

export interface ProjectGitSettings {
  target: string;
  agentGit: GitDetection;
  agentEnvironmentSource: string;
  projectPath?: string;
  repository: boolean;
  identityEnvironment: "native" | "wsl";
  globalIdentity: GitIdentity | null;
  projectIdentity: GitIdentity | null;
  errors: string[];
}
