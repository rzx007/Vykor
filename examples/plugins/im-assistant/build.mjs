import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const pagePath = join(root, "ui", "assistant.html");
const template = await readFile(join(root, "ui", "assistant.template.html"), "utf8");
const controller = (await readFile(join(root, "ui", "conversation.mjs"), "utf8")).replace(/^export /gm, "");
const page = await readFile(join(root, "ui", "assistant-page.mjs"), "utf8");
const marker = "/*__INLINE_PLUGIN_CODE__*/";
if (template.split(marker).length !== 2) throw new Error("Expected one inline script marker");
await writeFile(pagePath, template.replace(marker, `${controller}\n${page}`));
process.stdout.write(`Built ${pagePath}\n`);
