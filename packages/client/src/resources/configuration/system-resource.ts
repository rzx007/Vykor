import type {
  CheckPermissionSettingsInput, CheckRuntimeEnvironmentInput, OutputStyleInfo, PermissionDecision,
  PermissionSettingsSnapshot, PersonalizationManagementSnapshot, PortableSettings, PortableSettingsApplyInput, PortableSettingsPreview,
  RuntimeEnvironmentCheck, RuntimeEnvironmentSettingsSnapshot, SaveRuntimeEnvironmentInput, UpdatePersonalizationInput,
  SettingsPreferences, UpdateSettingsPreferences,
  GlobalInstructionsSnapshot, PersonalTextSnapshot, SavePersonalTextInput,
} from "@vykor/protocol";
import type { HttpTransport } from "../../transport/http-transport.js";

type RequestOptions = { signal?: AbortSignal };

export class SystemResource {
  constructor(private readonly transport: HttpTransport) {}

  async getSettings(options: RequestOptions = {}): Promise<Record<string, unknown>> {
    const { settings } = await this.transport.request<{ settings: Record<string, unknown> }>(
      "/settings", { signal: options.signal },
    );
    return settings;
  }

  async patchSettings(
    patch: Record<string, unknown>,
    options: RequestOptions = {},
  ): Promise<Record<string, unknown>> {
    const { settings } = await this.transport.request<{ settings: Record<string, unknown> }>(
      "/settings", { method: "PATCH", body: patch, signal: options.signal },
    );
    return settings;
  }

  preferences(options: RequestOptions = {}): Promise<SettingsPreferences> {
    return this.transport.request("/settings/preferences", options);
  }

  updatePreferences(input: UpdateSettingsPreferences, options: RequestOptions = {}): Promise<SettingsPreferences> {
    return this.transport.request("/settings/preferences", { ...options, method: "PATCH", body: input });
  }

  async getProfileStatus(options: RequestOptions = {}): Promise<string> {
    const { report } = await this.transport.request<{ report: string }>(
      "/profile", { signal: options.signal },
    );
    return report;
  }

  async initProfile(options: RequestOptions = {}): Promise<string> {
    const { report } = await this.transport.request<{ report: string }>(
      "/profile/init", { method: "POST", signal: options.signal },
    );
    return report;
  }

  async listOutputStyles(options: RequestOptions = {}): Promise<OutputStyleInfo[]> {
    const { styles } = await this.transport.request<{ styles: OutputStyleInfo[] }>(
      "/output-styles", { signal: options.signal },
    );
    return styles;
  }

  runtimeEnvironment(
    { cwd }: { cwd?: string } = {},
    options: RequestOptions = {},
  ): Promise<RuntimeEnvironmentSettingsSnapshot> {
    return this.transport.request("/settings/runtime-environment", { query: { cwd }, signal: options.signal });
  }

  saveRuntimeEnvironment(
    input: SaveRuntimeEnvironmentInput,
    options: RequestOptions = {},
  ): Promise<RuntimeEnvironmentSettingsSnapshot> {
    return this.transport.request("/settings/runtime-environment", {
      method: "PATCH", body: input, signal: options.signal,
    });
  }

  checkRuntimeEnvironment(
    input: CheckRuntimeEnvironmentInput,
    options: RequestOptions = {},
  ): Promise<RuntimeEnvironmentCheck[]> {
    return this.transport.request("/settings/runtime-environment/check", {
      method: "POST", body: input, signal: options.signal,
    });
  }

  permissionSettings(
    { cwd }: { cwd?: string } = {},
    options: RequestOptions = {},
  ): Promise<PermissionSettingsSnapshot> {
    return this.transport.request("/settings/permissions", { query: { cwd }, signal: options.signal });
  }

  checkPermissionSettings(
    input: CheckPermissionSettingsInput,
    options: RequestOptions = {},
  ): Promise<PermissionDecision> {
    return this.transport.request("/settings/permissions/check", {
      method: "POST", body: input, signal: options.signal,
    });
  }

  exportPortable(options: RequestOptions = {}): Promise<PortableSettings> {
    return this.transport.request("/settings/portable", { signal: options.signal });
  }

  previewPortable(value: unknown, options: RequestOptions = {}): Promise<PortableSettingsPreview> {
    return this.transport.request("/settings/portable/preview", {
      method: "POST", body: value, signal: options.signal,
    });
  }

  async applyPortable(input: PortableSettingsApplyInput, options: RequestOptions = {}): Promise<Record<string, unknown>> {
    const { settings } = await this.transport.request<{ settings: Record<string, unknown> }>("/settings/portable", {
      method: "PATCH", body: input, signal: options.signal,
    });
    return settings;
  }

  personalization(
    { projectId }: { projectId?: string } = {},
    options: RequestOptions = {},
  ): Promise<PersonalizationManagementSnapshot> {
    return this.transport.request("/settings/personalization", { query: { projectId }, signal: options.signal });
  }

  updatePersonalization(
    input: UpdatePersonalizationInput,
    options: RequestOptions = {},
  ): Promise<PersonalizationManagementSnapshot> {
    return this.transport.request("/settings/personalization", {
      method: "PATCH", body: input, signal: options.signal,
    });
  }

  globalInstructions(options: RequestOptions = {}): Promise<GlobalInstructionsSnapshot> {
    return this.transport.request("/settings/global-instructions", options);
  }

  saveGlobalInstructions(input: SavePersonalTextInput, options: RequestOptions = {}): Promise<GlobalInstructionsSnapshot> {
    return this.transport.request("/settings/global-instructions", { ...options, method: "PATCH", body: input });
  }

  personalMemory(options: RequestOptions = {}): Promise<PersonalTextSnapshot> {
    return this.transport.request("/settings/personal-memory", options);
  }

  savePersonalMemory(input: SavePersonalTextInput, options: RequestOptions = {}): Promise<PersonalTextSnapshot> {
    return this.transport.request("/settings/personal-memory", { ...options, method: "PATCH", body: input });
  }
}
