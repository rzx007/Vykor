import type { IsolationSettings, PermissionSettingsRules } from "./environment-settings.js";

type AutoReviewMode = "off" | "risk_based";

export interface SettingsPreferences {
  systemPrompt: string;
  showReasoning: boolean;
  autoReview: { mode: AutoReviewMode };
  maxTurns: number | null;
  maxTurnsEditable: boolean;
  maxTurnsReason?: string;
}

export type UpdateSettingsPreferences =
  | { systemPrompt: string }
  | { showReasoning: boolean }
  | { autoReview: { mode: AutoReviewMode }; expectedAutoReviewMode: AutoReviewMode }
  | { maxTurns: number; expectedMaxTurns: number }
  | { permission: PermissionSettingsRules; expectedPermission: PermissionSettingsRules }
  | { sandbox: IsolationSettings; expectedSandbox: IsolationSettings };
