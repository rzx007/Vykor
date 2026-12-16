import { createHash } from "node:crypto";
import { extname } from "node:path";
import {
  indexDesktopSlots,
  type DesktopContributionDescription,
  type DesktopContributionDiagnostic,
  type DesktopContributionResource,
  type DesktopSettingField,
} from "@vykor/plugin-contracts/desktop";
import {
  PLUGIN_APP_MANIFEST_LIMITS,
  PLUGIN_APP_RESOURCE_LIMITS,
} from "@vykor/plugin-contracts/limits";
import type { ValidatedNativePlugin } from "../shared/types.js";
import type { PluginAppMcpDeclaration, PluginAppNativeDeclaration, PluginAppPlacement } from "@vykor/plugin-contracts/manifest";
import { loadPluginAppResource, type PluginAppResourceMetadata } from "./app-resources.js";
import { DESKTOP_SLOT_SCHEMAS } from "./desktop-slot-schemas.js";
import { readPluginFileBytes } from "./safe-files.js";

export interface DesktopFileMetadata {
  descriptor: DesktopContributionResource;
  declaredPath: string;
  resolvedPath: string;
}
export interface LoadedDesktopContributions {
  contributions: DesktopContributionDescription[];
  appPages: DesktopAppPage[];
  settings?: DesktopSettingField[];
  resources: Map<string, DesktopFileMetadata>;
  diagnostics: DesktopContributionDiagnostic[];
}

type DesktopAppPage = { id: string; title: string; placement: PluginAppPlacement } & (
  | { mcpApp: PluginAppNativeDeclaration; resource: PluginAppResourceMetadata }
  | { mcpApp: PluginAppMcpDeclaration; resource?: never }
);

/** Walk GIF data blocks without decoding pixels, so a cover can prove it has one frame. */
function gifFrameCount(bytes: Buffer): number {
  if (bytes.length < 13 || !/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6)))
    return 0;
  let offset = 13;
  let frames = 0;
  const paletteBytes = (flags: number) =>
    flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0;
  offset += paletteBytes(bytes[10]!);
  while (offset < bytes.length) {
    const type = bytes[offset++];
    if (type === 0x3b) return frames;
    if (type === 0x2c && offset + 9 <= bytes.length) {
      frames++;
      offset += 10 + paletteBytes(bytes[offset + 8]!); // descriptor, local palette and LZW code size
    } else if (type === 0x21) {
      offset++; // extension label
    } else return 0;
    while (offset < bytes.length) {
      const length = bytes[offset++]!;
      if (!length) break;
      offset += length;
    }
  }
  return 0;
}

function imageType(
  bytes: Buffer,
  declaredPath: string,
  use: "visual" | "cover" | "brand",
): DesktopContributionResource["mimeType"] {
  const suffix = extname(declaredPath).toLowerCase();
  if (suffix === ".gif" && use !== "brand") {
    const frames = gifFrameCount(bytes);
    if (frames > 0 && (use !== "cover" || frames === 1)) return "image/gif";
  }
  // Walk chunk boundaries so compressed pixels containing the letters "acTL" or "ANIM" are harmless.
  const png =
    suffix === ".png" &&
    bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
  const webp =
    suffix === ".webp" &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP";
  if (png || webp) {
    let offset = png ? 8 : 12;
    let hasImage = false;
    while (offset < bytes.length) {
      if (offset + (png ? 12 : 8) > bytes.length) break;
      const type = bytes.toString(
        "latin1",
        offset + (png ? 4 : 0),
        offset + (png ? 8 : 4),
      );
      const length = png
        ? bytes.readUInt32BE(offset)
        : bytes.readUInt32LE(offset + 4);
      if (
        use === "cover" &&
        (["acTL", "fcTL", "fdAT", "ANIM", "ANMF"].includes(type) ||
          (type === "VP8X" && (bytes[offset + 8] ?? 0) & 2))
      )
        throw new Error("animated_image");
      if (png ? type === "IDAT" : ["VP8 ", "VP8L", "ANMF"].includes(type))
        hasImage = true;
      offset += length + (png ? 12 : 8 + (length % 2));
    }
    if (offset === bytes.length && hasImage)
      return png ? "image/png" : "image/webp";
  }
  throw new Error("desktop_image_invalid");
}

async function loadFile(
  root: string,
  id: string,
  role: "html" | "image" | "cover" | "component",
  declaredPath: string,
  brand: boolean,
): Promise<DesktopFileMetadata> {
  if (role === "html" && !/\.html?$/i.test(declaredPath))
    throw new Error("desktop_html_invalid");
  const textType = role === "html" ? "text/html" : role === "component" ? "text/javascript" : undefined;
  const file = await readPluginFileBytes(
    root,
    declaredPath,
    PLUGIN_APP_RESOURCE_LIMITS.htmlBytes,
    textType ? "utf8" : "binary",
  );
  if (!file.bytes.length) throw new Error("desktop_resource_empty");
  const mimeType = textType ?? imageType(
    file.bytes,
    declaredPath,
    brand ? "brand" : role === "cover" ? "cover" : "visual",
  );
  return {
    declaredPath,
    resolvedPath: file.path,
    descriptor: {
      resourceId: `${id}:${role}`,
      mimeType,
      sha256: createHash("sha256").update(file.bytes).digest("hex"),
    },
  };
}

export async function loadDesktopContributions(
  plugin: Pick<ValidatedNativePlugin, "manifest" | "root">,
): Promise<LoadedDesktopContributions> {
  const { root, manifest } = plugin;
  const result: LoadedDesktopContributions = {
    contributions: [],
    appPages: [],
    resources: new Map(),
    diagnostics: [],
  };
  if (!manifest.components.desktop) return result;
  let parsed;
  try {
    const file = await readPluginFileBytes(
      root,
      manifest.components.desktop,
      PLUGIN_APP_MANIFEST_LIMITS.manifestBytes,
    );
    parsed = indexDesktopSlots(JSON.parse(file.bytes.toString("utf8")));
  } catch {
    result.diagnostics.push({
      pluginId: manifest.id,
      code: "desktop_manifest_unreadable",
      message: "Desktop manifest is unavailable or invalid JSON.",
    });
    return result;
  }
  result.diagnostics.push(
    ...parsed.diagnostics.map((issue) => ({ ...issue, pluginId: manifest.id })),
  );
  if (parsed.settings?.length) result.settings = parsed.settings;
  for (const { placement, declaration, id } of parsed.candidates) {
    const location = { pluginId: manifest.id, placement, id };
    const checked = DESKTOP_SLOT_SCHEMAS[placement].safeParse(declaration);
    if (!checked.success) {
      result.diagnostics.push({
        ...location,
        code: Object.hasOwn(declaration, "mcpApp") ? "plugin_app_invalid_definition" : "desktop_entry_invalid",
        message: "Invalid fields for this desktop contribution.",
      });
      continue;
    }
    const entry = checked.data;
    const mcpApp = "mcpApp" in entry ? entry.mcpApp : undefined;
    const capabilities = "component" in entry
      ? ["nativeComponent" as const, ...(manifest.permissions?.desktop ?? []).filter(cap => cap === "composer.insert")]
      : entry.capabilities ?? [];
    if (capabilities.some((cap) => !manifest.permissions?.desktop?.includes(cap))) {
      result.diagnostics.push({
        ...location,
        code: mcpApp ? "plugin_app_invalid_definition" : "desktop_capability_undeclared",
        message:
          "Declare explicit contribution capabilities in permissions.desktop.",
      });
      continue;
    }
    const requiredCapabilities = [
      ...new Set([
        "desktop:render",
        ...capabilities.map((cap) => "desktop:" + cap),
      ]),
    ];
    const contribution: DesktopContributionDescription = {
      id,
      placement,
      title: entry.title,
      requiredCapabilities,
    };
    if (mcpApp && (placement === "conversation.view" || placement === "tools.panel")) {
      try {
        const page = { id, title: entry.title, placement };
        if ("tools" in mcpApp && "html" in entry && entry.html) {
          const resource = await loadPluginAppResource(root, {
            uri: `ui://${manifest.id}/${id}.html`, entry: entry.html,
          });
          result.appPages.push({ ...page, mcpApp, resource });
        } else if ("server" in mcpApp) {
          result.appPages.push({ ...page, mcpApp });
        }
        result.contributions.push({ ...contribution, mcpApp: true, requiredCapabilities: ["ui:render"] });
      } catch {
        result.diagnostics.push({
          ...location,
          code: "plugin_app_invalid_definition",
          message: "MCP App HTML is unavailable or invalid.",
        });
      }
      continue;
    }
    const files: DesktopFileMetadata[] = [];
    try {
      for (const role of ["html", "image", "cover", "component"] as const) {
        const declaredPath = (entry as Partial<Record<typeof role, string>>)[
          role
        ];
        if (!declaredPath) continue;
        const file = await loadFile(
          root,
          id,
          role,
          declaredPath,
          placement === "shell.brand",
        );
        contribution[role] = file.descriptor;
        files.push(file);
      }
    } catch {
      result.diagnostics.push({
        ...location,
        code: "desktop_resource_invalid",
        message:
          "Desktop resource is unavailable, exceeds the byte limit, or has an unsupported format.",
      });
      continue;
    }
    for (const key of [
      "name",
      "colors",
      "uiFont",
      "codeFont",
      "stateVersion",
      "supportsReducedMotion",
      "defaultSize",
      "followSession",
      "targetId",
      "icon",
      "navigation",
    ] as const) {
      if (key in entry)
        Object.assign(contribution, { [key]: Reflect.get(entry, key) });
    }
    result.contributions.push(contribution);
    for (const file of files)
      result.resources.set(file.descriptor.resourceId, file);
  }
  const validTargets = new Set(
    result.contributions
      .filter(
        (entry) =>
          entry.placement === "conversation.view" ||
          entry.placement === "tools.panel",
      )
      .map((entry) => entry.id),
  );
  result.contributions = result.contributions.filter((entry) => {
    if (!entry.targetId || validTargets.has(entry.targetId)) return true;
    result.diagnostics.push({
      pluginId: manifest.id,
      placement: entry.placement,
      id: entry.id,
      code: "desktop_action_target_invalid",
      message:
        "A desktop action must open a valid conversation view or tool panel from this plugin.",
    });
    return false;
  });
  return result;
}

export async function readDesktopContributionBytes(
  root: string,
  metadata: DesktopFileMetadata,
): Promise<Buffer> {
  const file = await readPluginFileBytes(
    root,
    metadata.declaredPath,
    PLUGIN_APP_RESOURCE_LIMITS.htmlBytes,
    metadata.descriptor.mimeType.startsWith("text/") ? "utf8" : "binary",
  );
  if (
    file.path !== metadata.resolvedPath ||
    createHash("sha256").update(file.bytes).digest("hex") !==
      metadata.descriptor.sha256
  ) {
    throw new Error("desktop_resource_changed");
  }
  return file.bytes;
}
