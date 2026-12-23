import { createHash } from "node:crypto";
import { INTERACTIVE_UI_REPLY_FORMAT, isUuid, ORDINARY_PROMPT_ID_PATTERN, parseAdmitPromptRequest, stringifyCanonicalJson } from "@vykor/protocol";
import type { SessionInteractionService } from "../../application/session/interactions/session-interaction-service.js";
import type { SessionAccess } from "../control/session-access.js";
import type { SessionHandoffService } from "../../application/session/session-handoff.js";
import { validDraftId } from "./attachment.js";
import type { ordinaryAppContexts } from "./ordinary-app-context.js";
import { applicationErrorResponse, errorResponse, jsonResponse, protocolValidationErrorResponse, sessionMutationErrorStatus } from "../support.js";

const fields = new Set(["id", "libraryID", "items", "delivery", "expectedActiveRunId", "outputSchema", "interactiveUiEnabled",
  "attachments", "attachmentDraftIDs", "appContextIDs", "appContextCaptureID"]);

class PromptAdmissionStopped extends Error {
  constructor(readonly response: Response) { super(); }
}

export function ordinaryPromptRoute(
  access: SessionAccess,
  facts: {
    libraryId: string;
    receipt(id: string): { sessionId: string; fingerprint: string; runId: string | null } | undefined;
    hasInput(id: string): boolean;
    ownsAttachmentDraft(request: Request, draftId: string, assetId: string): boolean;
    appContexts: ReturnType<typeof ordinaryAppContexts>["resolve"];
    bindHandoff?: SessionHandoffService["bindSource"];
    personalMemorySource?(request: Request, sessionId: string, operation: "prompt"): (() => void) | undefined;
  },
  interactions: Pick<SessionInteractionService, "admitPrompt">,
) {
  return async function handle(request: Request, sessionId: string, body: Record<string, unknown>, traceId?: string, reconcileId?: string) {
    const denied = access.checkTarget(request, sessionId);
    if (denied) return denied;
    if (body.libraryID !== facts.libraryId) return errorResponse(409, "Session library has changed");
    if (Object.keys(body).some(key => !fields.has(key))) return errorResponse(400, "Unsupported ordinary prompt field");
    let input;
    try {
      input = parseAdmitPromptRequest(body);
    } catch (error) {
      return protocolValidationErrorResponse(error);
    }
    const id = input.id;
    if (!id || !ORDINARY_PROMPT_ID_PATTERN.test(id) || (reconcileId !== undefined && reconcileId !== id))
      return errorResponse(400, "A valid ordinary input ID is required");
    if (body.interactiveUiEnabled !== undefined && (body.interactiveUiEnabled !== true || input.delivery === "steer"))
      return errorResponse(400, "Interactive presentation requires a queued Run");
    const attachmentDraftIDs = body.attachmentDraftIDs ?? [];
    const attachments = input.attachments ?? [];
    if (!Array.isArray(attachmentDraftIDs) || attachmentDraftIDs.length !== attachments.length ||
        !attachmentDraftIDs.every(validDraftId) || (input.delivery === "steer" && attachments.length))
      return errorResponse(400, "Queued attachments require the original upload draft IDs");
    const appContextIDs = body.appContextIDs ?? [];
    if (!Array.isArray(appContextIDs) || appContextIDs.length > 8 || !appContextIDs.every(validDraftId) ||
        new Set(appContextIDs).size !== appContextIDs.length || (input.delivery === "steer" && appContextIDs.length))
      return errorResponse(400, "Invalid App context references");
    const captureID = isUuid(body.appContextCaptureID) ? body.appContextCaptureID : undefined;
    if (body.appContextCaptureID !== undefined && (!captureID || !appContextIDs.length))
      return errorResponse(400, "Invalid App context capture identity");
    if (input.delivery === "steer" && !input.expectedActiveRunId)
      return errorResponse(400, "Steer delivery requires its active Run ID");
    if (input.delivery === "steer" && reconcileId === undefined && !access.writeOperations(request).includes("prompt.steer"))
      return errorResponse(403, "Session credential does not allow steering");

    const fingerprint = createHash("sha256")
      .update(stringifyCanonicalJson({ ...input, delivery: input.delivery ?? "queue",
        ...(body.interactiveUiEnabled === true ? { interactiveUiEnabled: true } : {}),
        ...(attachmentDraftIDs.length ? { attachmentDraftIDs } : {}),
        ...(appContextIDs.length ? { appContextIDs } : {}),
      })).digest("hex");
    const findReceipt = () => {
      const row = facts.receipt(id);
      if (!row) return;
      if (row.sessionId !== sessionId || row.fingerprint !== fingerprint)
        return errorResponse(409, "This input ID is already in use");
      return jsonResponse({
        status: "admitted", sessionID: sessionId, inputID: id, ...(row.runId ? { runID: row.runId } : {}),
      }, reconcileId === undefined ? 202 : 200);
    };
    const existing = findReceipt();
    if (existing) return existing;
    if (reconcileId !== undefined)
      return jsonResponse({ status: facts.hasInput(id) ? "unknown" : "not_admitted" });

    const contexts = appContextIDs.length ? facts.appContexts(request, sessionId, id, captureID, appContextIDs) : undefined;
    const verifyTargets = () => {
      const denied = access.checkTarget(request, sessionId);
      if (denied) return denied;
      request.signal.throwIfAborted();
      if (appContextIDs.length && (!contexts || facts.appContexts(request, sessionId, id, captureID, appContextIDs) !== contexts))
        return errorResponse(403, "App context is outside this prompt or has expired");
      if (attachments.some((attachment, index) =>
        !facts.ownsAttachmentDraft(request, attachmentDraftIDs[index]!, attachment.assetId)))
        return errorResponse(403, "Attachment is outside the current upload draft");
      for (const item of input.items) {
        if (item.type !== "context") continue;
        const denied = access.checkTarget(request, item.id);
        if (denied) return denied;
      }
    };
    try {
      const denied = verifyTargets();
      if (denied) return denied;
      const assertPersonalMemorySource = input.delivery !== "steer"
        ? facts.personalMemorySource?.(request, sessionId, "prompt") : undefined;
      await interactions.admitPrompt(sessionId, {
        ...input, traceId, interactiveChat: true,
        ...(assertPersonalMemorySource ? { assertPersonalMemorySource } : {}),
        ...(contexts ? { pluginAppContexts: contexts } : {}),
        ...(body.interactiveUiEnabled === true ? { metadata: { replyPresentation: INTERACTIVE_UI_REPLY_FORMAT } } : {}),
        ordinaryAdmission: {
          fingerprint,
          ...(input.delivery !== "steer" && facts.bindHandoff && access.handoffProjects(request, sessionId).length ? {
            bindHandoff: (runId: string) => facts.bindHandoff?.({ sessionId, inputId: id, runId },
              () => access.handoffProjects(request, sessionId), access.scopeSignal(request)),
          } : {}),
          assertCurrent() {
            const rejected = verifyTargets() ?? findReceipt();
            if (rejected) throw new PromptAdmissionStopped(rejected);
          },
        },
      });
      return findReceipt() ?? errorResponse(500, "Admission receipt is unavailable");
    } catch (error) {
      if (error instanceof PromptAdmissionStopped) return error.response;
      return applicationErrorResponse(error, sessionMutationErrorStatus(error));
    }
  };
}
