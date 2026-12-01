import { createHash } from "node:crypto";
import { ORDINARY_PROMPT_ID_PATTERN, parseAdmitPromptRequest, stringifyCanonicalJson } from "@vykor/protocol";
import type { SessionInteractionService } from "../../application/session/interactions/session-interaction-service.js";
import type { SessionAccess } from "../control/session-access.js";
import { applicationErrorResponse, errorResponse, jsonResponse, protocolValidationErrorResponse, sessionMutationErrorStatus } from "../support.js";

const fields = new Set(["id", "libraryID", "items", "delivery", "expectedActiveRunId", "outputSchema"]);

class PromptAdmissionStopped extends Error {
  constructor(readonly response: Response) { super(); }
}

export function ordinaryPromptRoute(
  access: SessionAccess,
  facts: {
    libraryId: string;
    receipt(id: string): { sessionId: string; fingerprint: string; runId: string | null } | undefined;
    hasInput(id: string): boolean;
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
    if (input.items.some(item => item.type !== "text"))
      return errorResponse(400, "This connection supports ordinary text items");
    if (input.delivery === "steer" && !input.expectedActiveRunId)
      return errorResponse(400, "Steer delivery requires its active Run ID");
    if (input.delivery === "steer" && reconcileId === undefined && !access.writeOperations(request).includes("prompt.steer"))
      return errorResponse(403, "Session credential does not allow steering");

    const fingerprint = createHash("sha256")
      .update(stringifyCanonicalJson({ ...input, delivery: input.delivery ?? "queue" })).digest("hex");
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

    try {
      await interactions.admitPrompt(sessionId, {
        ...input, traceId, ordinaryAdmission: {
          fingerprint,
          assertCurrent() {
            const rejected = access.checkTarget(request, sessionId) ?? findReceipt();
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
