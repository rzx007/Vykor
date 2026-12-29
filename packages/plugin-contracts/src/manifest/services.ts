/** Author declarations are data only. The host resolves schema paths and computes fingerprints. */
export type ServiceField = "boolean" | "string" | "visibleMessage";
export interface ServiceMethod {
  input: Record<string, ServiceField>;
  output: "boolean" | "string" | Record<string, "boolean" | "string">;
}

export interface ServiceDeclaration {
  contract: string;
  schema?: string;
}
export interface ServiceDependency extends ServiceDeclaration {
  methods: string[];
  optional?: boolean;
}
/** Normalized host entry. The manifest parser expands platform service strings before resolution. */
export interface PluginEntry {
  inject?: Record<string, ServiceDependency>;
  provides?: Record<string, ServiceDeclaration>;
}
export interface BackgroundService extends PluginEntry {
  entry: string;
  activation?: "lazy" | "startup";
  keepAlive?: boolean;
  /** A matching format permits rollback after failed activation. */
  dataVersion?: number;
}
