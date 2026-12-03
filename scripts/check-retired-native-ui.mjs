import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const retiredSdk = /ui-sdk|ui-styles/;
const retiredPaths = [
  "apps/desktop/scripts/build-plugin-ui-backend.mjs",
  "apps/desktop/scripts/test-plugin-ui-electron.mjs",
  "apps/desktop/src/main/features/plugin-ui",
  "apps/desktop/src/main/features/session/read-tool-image-preview.ts",
  "apps/desktop/src/renderer/src/components/desktop/conversation-page/plugin-ui",
  "apps/desktop/src/shared/plugin-ui-types.ts",
  "apps/desktop/tests/plugin-ui-electron",
  "packages/client/src/resources/plugin-ui-resource.ts",
  "packages/plugins/src/components/ui-schema.ts",
  "packages/plugins/src/components/ui.ts",
  "packages/plugins/src/ui-sdk.ts",
  "packages/plugins/src/ui-styles.css",
  "packages/plugins/tsconfig.ui-sdk.json",
  "packages/protocol/src/plugin-ui-appearance.ts",
  "packages/protocol/src/plugin-ui-bridge.ts",
  "packages/protocol/src/plugin-ui-conversation.ts",
  "packages/protocol/src/plugin-ui-requests.ts",
  "packages/protocol/src/plugin-ui.ts",
  "packages/server/src/application/session/session-plugin-ui-action-executor.ts",
  "packages/server/src/application/session/session-plugin-ui-conversation-service.ts",
  "packages/server/src/application/session/session-plugin-ui-current.ts",
  "packages/server/src/application/session/session-plugin-ui-service.ts",
  "packages/server/src/http/routes/session-plugin-ui-conversation.ts",
  "packages/server/src/http/routes/session-plugin-ui.ts",
  "tests/browser-plugin-ui-sdk/index.html",
  "tests/browser-plugin-ui-sdk/main.ts",
  "tests/browser-plugin-ui-sdk/vite.config.ts",
];

const errors = [];
for (const path of retiredPaths) {
  if (existsSync(join(root, path))) errors.push(`Retired implementation exists: ${path}`);
}

const { exports } = JSON.parse(readFileSync(join(root, "packages/plugins/package.json"), "utf8"));
for (const key of Object.keys(exports)) {
  if (retiredSdk.test(key)) errors.push(`Retired SDK export: ${key}`);
}
for (const [path, forbiddenFile] of [
  ["packages/plugins/dist", retiredSdk],
  ["tests/browser-plugin-ui-sdk/dist", /ui-sdk|ui-styles|\.(?:js|html)$/],
]) {
  const dist = join(root, path);
  if (!existsSync(dist)) continue;
  for (const name of readdirSync(dist, { recursive: true })) {
    if (forbiddenFile.test(name)) errors.push(`Retired generated artifact: ${path}/${name}`);
  }
}

// The compatibility readers can only interpret saved records.
const historyImports = {
  "packages/protocol/src/extensions/plugin-ui-history.ts": [
    "@vykor/domain-contracts/plugin-apps/history",
    "../serialization/json.js",
    "../requests/requests.js",
    "../requests/domain-validation.js",
  ],
  "packages/domain-contracts/src/plugin-apps/history.ts": [
    "@vykor/json-data/json",
    "../validation-error.js",
  ],
  "packages/server/src/application/session/plugins/plugin-ui-history-service.ts": [
    "node:crypto",
    "@vykor/domain-contracts/sessions",
    "@vykor/domain-contracts/plugin-apps/history",
    "@vykor/json-data/json",
    "@vykor/services",
    "../../../shared/application-error.js",
  ],
};
for (const [path, allowed] of Object.entries(historyImports)) {
  const source = readFileSync(join(root, path), "utf8");
  for (const [, specifier] of source.matchAll(/\b(?:from\s*|import\s*\(?\s*|require\s*\(\s*)["']([^"']+)["']/g)) {
    if (!allowed.includes(specifier)) errors.push(`Non-history dependency: ${path} -> ${specifier}`);
  }
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else {
  console.log("Retired UI checks passed.");
}
