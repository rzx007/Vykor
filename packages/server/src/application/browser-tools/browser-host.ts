export const BROWSER_KEYS = [
  "Enter", "Escape", "Tab", "Space", "Backspace", "Delete",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
] as const;
export type BrowserKey = (typeof BROWSER_KEYS)[number];

/** 一次观察里可以连续执行的页面动作。 */
export type BrowserStep =
  | { action: "click"; elementId: string }
  | { action: "type"; elementId: string; text: string }
  | { action: "press"; elementId: string; key: BrowserKey };
export const MAX_BROWSER_STEPS = 10;

export type BrowserAction =
  | { action: "inspect" }
  | { action: "navigate"; url: string }
  | BrowserStep
  | { action: "steps"; steps: BrowserStep[] }
  | { action: "scroll"; direction: "up" | "down"; amount?: number };

export interface BrowserObservation {
  url: string;
  title: string;
  pageText: string;
  elements?: Array<{
    id: string;
    role: string;
    name: string;
    href?: string;
    value?: string;
    requiresConfirmation?: boolean;
  }>;
  screenshotBytes?: Uint8Array;
  annotations?: Array<{ target: string; comment: string; selector: string }>;
}

/** The only developer inspections the agent may request. Never a raw CDP method. */
export type BrowserDeveloperAction =
  | { action: "inspect_dom"; selector?: string }
  | { action: "inspect_styles"; selector: string }
  | { action: "start_diagnostics" }
  | { action: "read_diagnostics" }
  | { action: "stop_diagnostics" };

export interface BrowserDeveloperResult {
  action: BrowserDeveloperAction["action"];
  url: string;
  data: unknown;
  truncated?: boolean;
}

export interface BrowserDeveloperExecuteInput {
  action: BrowserDeveloperAction;
  sessionId: string;
  cwd: string;
  /** Ordinary, reusable-or-not site approval under the existing Browser tool name. */
  approveOrigin: BrowserApproval;
  /** Permission for this inspection; ordinary approval modes require a separate, once-only decision. */
  approveDeveloper: BrowserApproval;
  signal?: AbortSignal;
  deadlineAt?: number;
}

export type BrowserApproval = (reason: string, signal?: AbortSignal) => Promise<boolean>;

export interface BrowserHost {
  execute(input: {
    action: BrowserAction;
    sessionId: string;
    cwd: string;
    includeScreenshot: boolean;
    approve: BrowserApproval;
    signal?: AbortSignal;
    deadlineAt?: number;
  }): Promise<BrowserObservation>;
  /**
   * The daemon offers developer inspection only when the host supplies this
   * operation and its configuration explicitly enables it.
   */
  executeDeveloper?(input: BrowserDeveloperExecuteInput): Promise<BrowserDeveloperResult>;
}
