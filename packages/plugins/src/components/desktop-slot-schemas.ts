import { z } from "zod";
import {
  DESKTOP_CAPABILITIES,
  DESKTOP_CODE_FONTS,
  DESKTOP_ID,
  DESKTOP_SIDEBAR_ICONS,
  DESKTOP_UI_FONTS,
} from "@vykor/plugin-contracts/desktop";
import { PLUGIN_APP_DATA_LIMITS } from "@vykor/plugin-contracts/limits";
import { isPluginAppResourceUri } from "@vykor/plugin-contracts/validation";

const path = z.string().startsWith("./").max(1024);
const title = z.string().trim().min(1).max(160);
const dimension = z.number().int().positive().max(16384);
const stateVersion = z.number().int().positive().max(0x7fffffff).optional();
const common = z.strictObject({
  id: z.string(),
  title,
  capabilities: z.array(z.literal("render")).max(1).optional(),
});
const sessionCapabilities = z
  .array(z.enum(DESKTOP_CAPABILITIES))
  .max(DESKTOP_CAPABILITIES.length)
  .refine(
    (list) =>
      new Set(list).size === list.length &&
      (!list.includes("navigation.revealMessage") || list.includes("session.readContent")),
  )
  .optional();
const page = common.extend({ html: path, stateVersion });
const toolPolicy = z.strictObject({
  tool: z.string().min(1).max(256),
  authorization: z.literal("plugin-data-write").optional(),
  maxArgumentsBytes: z.number().int().positive().max(PLUGIN_APP_DATA_LIMITS.maxArgsBytes).optional(),
});
const nativeAppTool = toolPolicy.extend({
  visibility: z.array(z.enum(["model", "app"])).min(1).max(2),
  showResult: z.boolean().optional(),
}).refine(({ visibility, showResult, authorization, maxArgumentsBytes }) =>
  new Set(visibility).size === visibility.length &&
  (!showResult || visibility.includes("model")) &&
  (!authorization || (visibility.includes("app") && !visibility.includes("model"))) &&
  (maxArgumentsBytes === undefined || visibility.includes("app")));
const sessionView = z.union([
  page.extend({ capabilities: sessionCapabilities, mcpApp: z.never().optional() }),
  common.extend({ html: path, mcpApp: z.strictObject({ tools: z.array(nativeAppTool).max(256) }) }),
  common.extend({ html: z.never().optional(), mcpApp: z.strictObject({
    server: z.string().min(1).max(256),
    resourceUri: z.string().refine(isPluginAppResourceUri),
    toolPolicies: z.array(toolPolicy).max(256).optional(),
  }) }),
]);
const action = common.extend({
  icon: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/),
  targetId: z.string().regex(DESKTOP_ID),
});
const composerItem = z.union([
  action,
  z.strictObject({ id: z.string(), title, component: path.regex(/\.m?js$/i) }),
]);
const visual = common.extend({
  cover: path.optional(),
  supportsReducedMotion: z.boolean().optional(),
  stateVersion,
});
const floating = page.extend({
  defaultSize: z.strictObject({ width: dimension, height: dimension }).optional(),
});
const color = z.string()
  .regex(/^#?[0-9a-f]{6}$/i)
  .transform((value) => `#${value.replace(/^#/, "").toUpperCase()}` as const);
const palette = z
  .strictObject({ background: color.optional(), foreground: color.optional() })
  .refine((value) => Object.keys(value).length > 0);
const theme = common.extend({
  colors: z
    .strictObject({ light: palette.optional(), dark: palette.optional() })
    .refine((value) => Object.keys(value).length > 0)
    .optional(),
  uiFont: z.enum(DESKTOP_UI_FONTS).optional(),
  codeFont: z.enum(DESKTOP_CODE_FONTS).optional(),
}).refine((entry) => !!(entry.colors || entry.uiFont || entry.codeFont));
const navigation = z.strictObject({
  position: z.literal("sidebar"),
  icon: z.enum(DESKTOP_SIDEBAR_ICONS),
});

export const DESKTOP_SLOT_SCHEMAS = {
  "start.visual": z.union([
    visual.extend({ image: path, html: z.never().optional() }),
    visual.extend({ html: path, image: z.never().optional() }),
  ]),
  "shell.floating": z.discriminatedUnion("followSession", [
    floating.extend({ followSession: z.literal(false).optional() }),
    floating.extend({ followSession: z.literal(true), capabilities: sessionCapabilities }),
  ]),
  "appearance.theme": theme,
  "shell.brand": common.extend({ name: title.optional(), image: path.optional() })
    .refine((entry) => !!(entry.name || entry.image)),
  "conversation.view": sessionView,
  "tools.panel": sessionView,
  "conversation.header.actions": action,
  "composer.above": composerItem,
  "composer.toolbar.left": composerItem,
  "composer.toolbar.right": composerItem,
  "settings.extension": page,
  "main.page": page.extend({
    navigation,
    capabilities: z.array(z.enum(["render", "files.download"])).max(2)
      .refine(list => new Set(list).size === list.length).optional(),
  }),
};
