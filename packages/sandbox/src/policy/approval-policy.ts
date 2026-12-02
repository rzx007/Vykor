import type { ApprovalMode } from "@vykor/agent-contracts/permissions";
import type { Settings } from "@vykor/host-config";

// Symbol.for survives the runtime bundle boundary without serializing the baseline.
const baselineKey = Symbol.for("@vykor/approval-baseline-settings");
type SessionSettings = Settings & { [baselineKey]?: Settings };

/** A session-owned copy; narrowing permissions restores the original sandbox. */
export function settingsForApprovalMode(settings: Settings, mode: ApprovalMode | undefined): Settings {
  const baseline = (settings as SessionSettings)[baselineKey] ?? settings;
  if (mode !== "full_access") return baseline;
  if (baseline !== settings) return settings;
  const copy: Settings = {
    ...baseline,
    sandbox: {
      ...baseline.sandbox,
      enabled: false,
      network: { ...baseline.sandbox?.network, mode: "host" },
    },
  };
  Object.defineProperty(copy, baselineKey, { value: baseline });
  return copy;
}

/** Extend only the filesystem policy for the shell about to launch. */
export function settingsForExecutionDirectory(settings: Settings, approvedCwd?: string): Settings {
  if (!approvedCwd || !settings.sandbox?.enabled) return settings;
  const filesystem = settings.sandbox.filesystem;
  return {
    ...settings,
    sandbox: { ...settings.sandbox, filesystem: {
      ...filesystem,
      extraAllowedRoots: [...(filesystem?.extraAllowedRoots ?? []), approvedCwd],
    } },
  };
}
