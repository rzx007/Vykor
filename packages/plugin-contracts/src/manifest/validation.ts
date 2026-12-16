import { PLUGIN_APP_RESOURCE_LIMITS, type PluginAppResourceLimits } from "./limits.js";
import { MCP_APP_HTML_MIME_TYPE } from "@vykor/agent-contracts/tool-data";

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; code: string; field?: string };

export function isPluginAppResourceUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try { const uri = new URL(value); return uri.protocol === "ui:" && !!uri.host && !uri.username && !uri.password && !uri.search && !uri.hash; }
  catch { return false; }
}
/** Validate decoded aggregate resource bytes without using Node or opening a resource. */
export function validatePluginAppResourceContents<T extends { contents: Array<{ uri: string; mimeType?: string; text?: unknown; blob?: unknown }> }>(
  result: T, requestedUri: string, limits: PluginAppResourceLimits,
): ValidationResult<T> {
  const html = result.contents.length === 1 && result.contents[0]?.mimeType === MCP_APP_HTML_MIME_TYPE;
  if (![limits.htmlBytes, limits.resourceBytes].every(limit => Number.isSafeInteger(limit) && limit >= 0)) return { ok: false, code: "plugin_app_resource_invalid_limit" };
  const limit = html ? Math.min(limits.htmlBytes, PLUGIN_APP_RESOURCE_LIMITS.htmlBytes)
    : Math.min(limits.resourceBytes, PLUGIN_APP_RESOURCE_LIMITS.resourceBytes);
  let decodedBytes = 0;
  for (const content of result.contents) {
    if (content.uri !== requestedUri) return { ok: false, code: "plugin_app_resource_uri_mismatch" };
    if (typeof content.text === "string") decodedBytes += new TextEncoder().encode(content.text).byteLength;
    else if (typeof content.blob === "string") {
      const blob = content.blob;
      if (blob.length > Math.ceil((limit - decodedBytes) / 3) * 4) return { ok: false, code: "plugin_app_resource_too_large" };
      const padding = blob.endsWith("==") ? 2 : blob.endsWith("=") ? 1 : 0;
      const body = blob.slice(0, blob.length - padding);
      // Character and trailing-bit checks avoid recursive regexp groups on multi-MiB input.
      if (blob.length % 4 || /[^A-Za-z0-9+/]/.test(body)
        || (padding === 2 && (body.length % 4 !== 2 || !/[AQgw]$/.test(body)))
        || (padding === 1 && (body.length % 4 !== 3 || !/[AEIMQUYcgkosw048]$/.test(body)))) return { ok: false, code: "plugin_app_resource_invalid_blob" };
      decodedBytes += blob.length / 4 * 3 - padding;
    } else return { ok: false, code: "plugin_app_resource_invalid_content" };
    if (decodedBytes > limit) return { ok: false, code: "plugin_app_resource_too_large" };
  }
  return { ok: true, value: result };
}
