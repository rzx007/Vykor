export interface OutputStyleInfo {
  name: string;
  content: string;
  source: "builtin" | "user";
}

export interface PortableSettings {
  version: 1;
  groups: Partial<Record<"general" | "permission" | "memory" | "model" | "environment", Record<string, unknown>>>;
}

export interface PortableSettingsPreview {
  libraryID: string;
  value: PortableSettings;
  baseline: PortableSettings;
}

export interface PortableSettingsApplyInput {
  libraryID: string;
  value: PortableSettings;
  expected: PortableSettings;
  categories: string[];
}
