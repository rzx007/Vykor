import { normalizeApprovalMode, type ApprovalMode } from "@rzx/client";

export function resolveRuntimeModes(
  options: { permissionMode?: string; dangerouslySkipPermissions?: boolean },
  permissionMode: unknown,
): { approvalMode: ApprovalMode } {
  const legacyMode = options.permissionMode ?? permissionMode;
  return {
    approvalMode: options.dangerouslySkipPermissions ? "full_access" : normalizeApprovalMode(legacyMode) ?? "ask",
  };
}
