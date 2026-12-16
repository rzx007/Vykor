import type { SessionUserInputItem } from "./items.js";
import { sessionUserInputText } from "./validation.js";

type SkillInstallRequest = { scope: "personal" | "project" } &
  ({ source: "attachment" } | { source: "path"; path: string });

const SCOPE_PREFIX = /^(?:到|至|在)(当前项目|个人范围)[ \t]+/u;
const SCOPE_SUFFIX = /[ \t]*(?:并)?(?:安装)?(?:到|至|在)(当前项目|个人范围)$/u;

/** Recognizes a complete installation instruction without consulting the filesystem. */
export function readSkillInstallRequest(items: readonly SessionUserInputItem[]): SkillInstallRequest | undefined {
  if (items.some(item => item.type !== "text")) return;
  const text = sessionUserInputText(items).trim().replace(/[。！!]$/u, "");
  const command = /^(?:请[ \t]*)?安装[ \t]*(.+)$/u.exec(text)?.[1];
  if (!command || /[\r\n\0]/u.test(command)) return;
  const prefix = SCOPE_PREFIX.exec(command);
  const suffix = SCOPE_SUFFIX.exec(command);
  if (prefix && suffix) return;
  const scope = (prefix?.[1] ?? suffix?.[1]) === "当前项目" ? "project" : "personal";
  const source = command.replace(SCOPE_PREFIX, "").replace(SCOPE_SUFFIX, "").trim();
  if (/^(?:这[个份](?:技能|ZIP)(?:包)?|(?:这个)?附件(?:里的技能)?)$/iu.test(source)) {
    return { scope, source: "attachment" };
  }
  const path = /^(?:"([^"]+)"|'([^']+)'|`([^`]+)`|“([^”]+)”)$/u.exec(source)?.slice(1).find(Boolean) ?? source;
  if (/^(?:\/(?!\/)|[a-z]:[\\/])[^:]*\.zip$/iu.test(path)) return { scope, source: "path", path };
  return undefined;
}
