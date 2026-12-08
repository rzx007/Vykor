export interface PersonalTextSnapshot {
  path: string;
  content: string;
  revision: string;
}

export interface GlobalInstructionsSnapshot extends PersonalTextSnapshot {
  source: "global" | "legacy" | "missing";
  legacy: { path: string; content: string } | null;
}

export interface SavePersonalTextInput {
  content: string;
  expectedRevision: string;
}
