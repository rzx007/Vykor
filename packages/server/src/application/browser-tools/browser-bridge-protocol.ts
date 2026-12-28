import { BROWSER_KEYS, MAX_BROWSER_STEPS, type BrowserAction, type BrowserDeveloperAction, type BrowserStep } from "./browser-host.js";

export const BROWSER_DEVELOPER_MAX_RESULT_BYTES = 48 * 1024;
export const BROWSER_BRIDGE_MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
export const BROWSER_MAX_TYPED_TEXT_LENGTH = 4_000;

interface BrowserBridgeCommandBase {
  type: "command";
  requestId: string;
  sessionId: string;
  cwd: string;
  deadlineAt: number;
}

export type BrowserBridgeCommand = BrowserBridgeCommandBase & (
  | { kind: "browser"; action: BrowserAction; includeScreenshot: boolean }
  | { kind: "developer"; action: BrowserDeveloperAction }
);

export type BrowserBridgeEvent = BrowserBridgeCommand
  | { type: "hello"; connectionId: string }
  | { type: "cancel"; requestId: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseBrowserAction(input: Record<string, unknown>): BrowserAction | null {
  switch (input.action) {
    case "inspect": return { action: "inspect" };
    case "navigate":
      return typeof input.url === "string" && input.url.trim()
        ? { action: "navigate", url: input.url.trim() }
        : null;
    case "click":
    case "type":
    case "press": return parseStep(input);
    case "steps": {
      if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > MAX_BROWSER_STEPS) return null;
      const steps = input.steps.map((step) => isRecord(step) ? parseStep(step) : null);
      return steps.every((step) => step !== null) ? { action: "steps", steps } : null;
    }
    case "scroll":
      return input.direction === "up" || input.direction === "down"
        ? {
            action: "scroll",
            direction: input.direction,
            ...(typeof input.amount === "number" && Number.isFinite(input.amount) ? { amount: input.amount } : {}),
          }
        : null;
    default: return null;
  }
}

function parseStep(input: Record<string, unknown>): BrowserStep | null {
  const elementId = typeof input.elementId === "string" ? input.elementId.trim() : "";
  if (!elementId || elementId.length > 40) return null;
  if (input.action === "click") return { action: "click", elementId };
  if (input.action === "type") return typeof input.text === "string" && input.text.length <= BROWSER_MAX_TYPED_TEXT_LENGTH ? { action: "type", elementId, text: input.text } : null;
  const key = BROWSER_KEYS.find((item) => item === input.key);
  return input.action === "press" && key ? { action: "press", elementId, key } : null;
}

function isDeveloperAction(value: Record<string, unknown>): boolean {
  switch (value.action) {
    case "inspect_dom": return value.selector === undefined || typeof value.selector === "string";
    case "inspect_styles": return typeof value.selector === "string";
    case "start_diagnostics":
    case "read_diagnostics":
    case "stop_diagnostics": return true;
    default: return false;
  }
}

export function parseBrowserBridgeEvent(value: unknown): BrowserBridgeEvent {
  if (isRecord(value)) {
    if (value.type === "hello" && typeof value.connectionId === "string") {
      return { type: value.type, connectionId: value.connectionId };
    }
    if (value.type === "cancel" && typeof value.requestId === "string") {
      return { type: value.type, requestId: value.requestId };
    }
    if (value.type === "command" && typeof value.requestId === "string"
      && typeof value.sessionId === "string" && typeof value.cwd === "string"
      && Number.isSafeInteger(value.deadlineAt) && isRecord(value.action)) {
      if (value.kind === "browser" && typeof value.includeScreenshot === "boolean") {
        const action = parseBrowserAction(value.action);
        if (action) return { ...value, action } as BrowserBridgeCommand;
      }
      if (value.kind === "developer" && isDeveloperAction(value.action)) return value as unknown as BrowserBridgeCommand;
    }
  }
  throw new Error("Invalid browser host event.");
}
