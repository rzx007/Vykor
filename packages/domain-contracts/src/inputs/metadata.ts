import { DomainValidationError } from "../validation-error.js";
/** Ordinary Prompt inputs cannot claim host-created UI instances or action Runs. */
export function withoutHostPluginMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const { pluginUi: _ui, uiAction: _action, pluginUiSubmission: _submission,
    pluginAppAction: _appAction, pluginAppSubmission: _appSubmission, pluginAppSource: _appSource, ...ordinary } = metadata;
  return ordinary;
}

export function assertPromptMetadataAllowed(input: {
  metadata?: unknown;
  runMetadata?: unknown;
}, options: { allowGoalMetadata?: true } = {}): void {
  for (const namespace of ["metadata", "runMetadata"] as const) {
    const metadata = input[namespace];
    if (!metadata || typeof metadata !== "object") continue;
    if (Object.hasOwn(metadata, "outputSchema")) {
      const field = `${namespace}.outputSchema`;
      throw new DomainValidationError(`${field} is a stored snapshot; use explicit outputSchema`, field);
    }
    for (const name of ["pluginUi", "uiAction", "pluginUiSubmission", "pluginAppAction", "pluginAppSubmission", "pluginAppSource", "sessionObservationGrant", "sessionLookupAllowed", "sessionHandoffAllowed", "nativeImageChat", "skillArchiveChat", "appliedInputState", "steerTargetRunId", "promotion", "scheduledTaskId", "scheduledRunId", "scheduledFor"]) {
      if (Object.hasOwn(metadata, name)) {
        const field = `${namespace}.${name}`;
        throw new DomainValidationError(
          `${field} is reserved for the host`,
          field,
        );
      }
    }
    if (!options.allowGoalMetadata) {
      for (const name of ["goalId", "goalObjectiveVersion", "goalRunKind", "goalSettled", "goalUpdate", "goalWaitSource", "goalProgress"]) {
        const field = `${namespace}.${name}`;
        if (Object.hasOwn(metadata, name)) throw new DomainValidationError(`${field} is reserved for the host`, field);
      }
    }
  }
}

/** Optional Input.metadata.replyPresentation value and its Markdown fence language. */
export const INTERACTIVE_UI_REPLY_FORMAT = "vykor-ui-v1";
