/// <reference lib="dom" />

/** JSON values accepted by plugin state. */
export type DesktopJson =
  | null
  | boolean
  | number
  | string
  | DesktopJson[]
  | { [key: string]: DesktopJson };
export type DesktopWindowContext = {
  theme: "light" | "dark";
  reducedMotion: boolean;
  page: string;
  session?: { active: true } | null;
};
export type DesktopSurface = {
  width: number;
  height: number;
  pixelRatio: number;
  visible: boolean;
  seed: string;
};
export interface DesktopSessionSummary {
  title: string;
  status: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  cursor: number;
}
export interface DesktopSessionMessage {
  id: string;
  seq: number;
  role: "user" | "assistant";
  text: string;
  tools: { partId: string; name: string; status: string }[];
  truncated: boolean;
}
export interface DesktopSessionMessages {
  messages: DesktopSessionMessage[];
  nextCursor: string | null;
}
export interface DesktopSessionTool {
  messageId: string;
  partId: string;
  name: string;
  status: string;
  input?: DesktopJson;
  output?: DesktopJson;
  truncated: boolean;
}
export interface DesktopSessionChange {
  cursor: number | null;
}
export type DesktopSettingValue = string | boolean | number;

type Listener<T> = (value: T) => void;
type Subscription<T> = {
  read(): Promise<T>;
  subscribe(listener: Listener<T>): Promise<() => void>;
};

/** The typed desktop API returned by the shared plugin page connection. */
export interface DesktopPluginHost {
  host: { describe(): Promise<Record<string, DesktopJson>> };
  context: Subscription<DesktopWindowContext>;
  surface: Subscription<DesktopSurface>;
  session: {
    readSummary(): Promise<DesktopSessionSummary | null>;
    readMessages(options?: { cursor?: string; limit?: number }): Promise<DesktopSessionMessages>;
    readTool(tool: { messageId: string; partId: string }): Promise<DesktopSessionTool>;
    subscribe: Subscription<DesktopSessionChange>["subscribe"];
  };
  navigation: { revealMessage(target: { messageId: string }): Promise<void> };
  /** Resolves once the host accepts a file for the native save chooser, not when it is saved. */
  files: { download(input: { filename: string; blob: Blob }): Promise<boolean> };
  composer: { insert(draft: { text: string }): Promise<void> };
  settings: {
    read(): Promise<Record<string, DesktopSettingValue>>;
    write(update: { id: string; value: DesktopSettingValue }): Promise<void>;
  };
  view: { open(id: string): Promise<void>; close(): Promise<void> };
  state: { read(): Promise<DesktopJson>; write(value: DesktopJson): Promise<void> };
}

export interface PluginModelService {
  generate(input: { instruction: string; input: string }, options?: { signal?: AbortSignal }): Promise<string>;
}

export interface PluginAssistantService {
  ask(input: { thread: string; context: string; input: string }, options?: { signal?: AbortSignal }): Promise<string>;
  reset(input: { thread: string }, options?: { signal?: AbortSignal }): Promise<boolean>;
}

export type PluginAIService = {
  generate?: PluginModelService["generate"];
  ask?: PluginAssistantService["ask"];
  reset?: PluginAssistantService["reset"];
};

export interface PluginPageDependencies {
  [alias: string]: PluginAIService | undefined;
}

/** The host connection is local to one trusted plugin page and ends when that page closes or is revoked. */
export interface PluginPageConnection {
  desktop: DesktopPluginHost;
  provide(alias: string, implementation: Record<string, (input: unknown, options: { signal: AbortSignal }) => unknown>): Promise<void>;
  activation: { subscribe(listener: (action: { actionId: string; message: string; signal: AbortSignal }) => void): () => void };
  deps: PluginPageDependencies;
  signal: AbortSignal;
  onDispose(fn: () => void): void;
}

declare global {
  interface Window {
    vykor: { connect(): Promise<PluginPageConnection> };
  }
}

/** Return the typed desktop API from the page's shared runtime connection. */
export async function connectDesktopHost(): Promise<DesktopPluginHost> {
  const connection = await window.vykor.connect();
  return connection.desktop;
}
