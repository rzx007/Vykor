import { z } from "zod"
const string = z.string()
const item = z.union([
  z.object({ type: z.literal("text"), text: string }),
  z.object({
    type: z.literal("mention"),
    name: string,
    path: string,
    displayName: string.optional(),
  }),
  z.object({
    type: z.literal("skill"),
    name: string,
    path: string,
    displayName: string.optional(),
    source: z.enum(["bundled", "user", "project", "plugin"]).optional(),
  }),
  z.object({
    type: z.literal("context"),
    kind: z.literal("conversation"),
    id: string,
    displayName: string,
  }),
  z.object({
    type: z.literal("capability"),
    kind: z.literal("plugin"),
    pluginId: string,
    displayName: string,
  }),
  z.object({
    type: z.literal("capability"),
    kind: z.literal("plugin_agent"),
    pluginId: string,
    agentId: string,
    displayName: string,
  }),
])
const document = z.object({ version: z.literal(1), items: z.array(item) })
export const composerAttachmentSchema = z.object({
  draftId: string,
  taskId: string,
  displayName: string,
  declaredMediaType: string,
  sizeBytes: z.number().nonnegative(),
  bytesUploaded: z.number().nonnegative(),
  progress: z.number().nullable(),
  status: z.enum(["uploading", "ready", "failed", "cancelled"]),
  assetId: string.optional(),
  mediaType: string.optional(),
  pastedText: string.optional(),
  error: z.object({ code: string, message: string, retryable: z.boolean() }).optional(),
})
export const composerDraftSchema = z.object({
  document,
  attachments: z.array(composerAttachmentSchema),
  textSelections: z.array(z.object({ id: string, text: string })).optional(),
  browserAnnotations: z
    .array(
      z.object({
        id: string,
        pageUrl: string,
        target: string,
        selector: string,
        locatorKind: z.enum(["unique-id", "semantic", "path"]),
        tagName: string,
        role: string,
        name: string,
        comment: string,
      })
    )
    .optional(),
})
export const ordinarySessionCreationSchema = z.object({
  sessionID: string.min(1),
  libraryID: string.min(1).optional(),
  recovery: string.min(1).optional(),
  projectId: string.min(1).optional(),
  location: z.enum(["current", "worktree"]),
  model: string.min(1).optional(),
  provider: string.min(1).optional(),
  effort: string.optional(),
  permissionMode: z.enum(["ask", "auto_review", "full_access"]).optional(),
  workMode: z.enum(["plan", "execute"]).optional(),
})

export const composerSubmissionSchema = z.object({
  recovery: string.min(1).optional(),
  clientID: string.min(1).optional(),
  libraryID: string.min(1).optional(),
  creation: ordinarySessionCreationSchema.optional(),
  interactiveUiEnabled: z.literal(true).optional(),
  requireComputer: z.literal(true).optional(),
  delivery: z.enum(["queue", "steer"]).optional(),
  expectedActiveRunId: string.min(1).optional(),
  browserAnnotationContext: string.nullable().optional(),
  id: string.min(1),
  sessionId: string.min(1),
  items: z.array(item),
  attachments: z.array(
    z.object({
      assetId: string.min(1),
      intent: z.enum(["auto", "vision", "ocr", "document", "tool_resource", "workspace_reference"]),
      displayName: string,
      mediaType: string,
      sizeBytes: z.number().nonnegative(),
    })
  ),
  createdAt: z.number(),
  placement: z.enum(["transcript", "queue"]),
  error: string.optional(),
  dismissed: z.boolean().optional(),
  pluginAppContextIds: z.array(string).optional(),
  draftDocument: document.optional(),
  draftAttachmentIds: z.array(string).optional(),
})

export const composerRecoverySchema = z.object({
  version: z.literal(1),
  drafts: z.record(string, composerDraftSchema),
  submissions: z.array(composerSubmissionSchema),
  pendingForks: z
    .record(
      string,
      z.union([
        z.string().regex(/^fork-[0-9a-f-]{36}$/),
        z.object({ forkID: string.min(1), recovery: string.min(1) }),
      ])
    )
    .optional(),
  goalRequests: z
    .record(
      string,
      z.object({
        mode: z.boolean(),
        maxAutoTurns: z.number().int().nonnegative(),
        tokenBudget: string.optional(),
        editingGoal: z
          .object({ id: string.min(1), revision: z.number().int().nonnegative() })
          .optional(),
        createdSessionId: string.min(1).optional(),
        creation: ordinarySessionCreationSchema.optional(),
        request: z.object({
          id: string.min(1),
          fingerprint: string,
          libraryID: string.min(1).optional(),
          recovery: string.min(1).optional(),
        }),
      })
    )
    .optional(),
})
export const noteRecoverySchema = z.object({
  version: z.literal(1),
  drafts: z.array(
    z.object({
      draftId: string.trim().min(1),
      noteId: string.trim().min(1).nullable(),
      baseRevision: z.number().int().positive().nullable(),
      content: string,
      updatedAt: z.number().finite(),
    })
  ),
})
export const imageRegionsSchema = z
  .array(
    z.object({
      id: string.min(1),
      x: z.number().finite().nonnegative(),
      y: z.number().finite().nonnegative(),
      width: z.number().finite().positive(),
      height: z.number().finite().positive(),
      comment: string.max(2000),
    })
  )
  .max(100)
  .refine((values) => new Set(values.map((value) => value.id)).size === values.length)
export const businessDataKeySchema = z.union([
  z.object({ kind: z.enum(["composer", "notes", "quick-notes"]) }).strict(),
  z
    .object({ kind: z.literal("image-annotations"), imageKey: string.regex(/^[a-f0-9]{64}$/) })
    .strict(),
])
export const businessSchemas = {
  composer: composerRecoverySchema,
  notes: noteRecoverySchema,
  "quick-notes": noteRecoverySchema,
  "image-annotations": imageRegionsSchema,
}
