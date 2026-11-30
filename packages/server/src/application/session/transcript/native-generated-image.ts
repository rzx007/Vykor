import { isValidGeneratedPng, MAX_GENERATED_IMAGE_BYTES } from "@vykor/api";
import { readModelGenerationMetadata, type SessionMessagePartRecord } from "@vykor/domain-contracts/sessions";

export function readGeneratedImage(part: SessionMessagePartRecord): string | undefined {
  if (part.type !== "text" || part.metadata.generatedImage !== true ||
      part.status !== "completed" || part.mediaType !== "image/png" ||
      typeof part.sizeBytes !== "number" || !Number.isSafeInteger(part.sizeBytes) ||
      part.sizeBytes < 45 || part.sizeBytes > MAX_GENERATED_IMAGE_BYTES ||
      typeof part.output !== "string" || part.output.length !== Math.ceil(part.sizeBytes / 3) * 4) return;
  const generation = readModelGenerationMetadata(part.metadata);
  if (generation?.committed !== true || generation.superseded === true) return;
  const bytes = Buffer.from(part.output, "base64");
  if (bytes.byteLength === part.sizeBytes && isValidGeneratedPng(bytes) && bytes.toString("base64") === part.output) return part.output;
}
