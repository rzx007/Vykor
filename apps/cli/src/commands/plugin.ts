import { resolve } from "node:path";
import { VykorClient, type PluginInfo } from "@rzx/client";
import { resolvePluginPermissionApproval, validateNativePlugin } from "@vykor/plugins";
import { Command } from "commander";
import { ensureLocalDaemon } from "../ensure-daemon.js";

async function client(): Promise<VykorClient> {
  const daemon = await ensureLocalDaemon();
  return new VykorClient({ baseUrl: daemon.url, token: daemon.token });
}
const collect = (value: string, previous: string[]) => [...previous, value];

type PluginListResult = { plugins: PluginInfo[]; warnings: string[] };

const activationLabels: Record<PluginInfo["activation"], string> = {
  inactive: "inactive",
  active: "active",
  partial: "partial",
  "reload-required": "reload required",
};

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, column) =>
    Math.max(...rows.map((row) => displayWidth(row[column] ?? ""))),
  );
  return rows
    .map((row, rowIndex) =>
      row
        .map((value, column) =>
          column === row.length - 1
            ? value
            : `${value}${" ".repeat(widths[column]! - displayWidth(value))}`,
        )
        .join("  "),
    )
    .map((line, index) =>
      index === 0
        ? `${line}\n${widths.map((width) => "─".repeat(width)).join("  ")}`
        : line,
    )
    .join("\n");
}

function displayWidth(value: string): number {
  return [...value].reduce((width, character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return width + (codePoint >= 0x1100 ? 2 : 1);
  }, 0);
}

export function formatPluginList(
  result: PluginListResult,
  verbose = false,
): string {
  if (!result.plugins.length) return "No Native Plugins installed.";
  const rows = [
    ["PLUGIN", "VERSION", "SCOPE", "STATUS", "ACTIVATION", "TOOLS"],
    ...result.plugins.map((plugin) => [
      plugin.identity.displayName ?? plugin.identity.name ?? plugin.identity.id,
      plugin.identity.version,
      plugin.scope,
      plugin.enabled ? "enabled" : "disabled",
      activationLabels[plugin.activation],
      plugin.toolRuntime
        ? `${plugin.toolRuntime.registeredToolCount}/${plugin.toolRuntime.declaredEntries}`
        : String(plugin.inventory.tools ?? 0),
    ]),
  ];
  const sections = [table(rows)];
  if (verbose) {
    sections.push(
      result.plugins
        .map((plugin) => {
          const runtime = plugin.toolRuntime;
          const details = [
            `${plugin.identity.id}@${plugin.identity.version}`,
            `  installation ${plugin.installation}`,
            `  permissions  ${plugin.permissions.approved.length}/${plugin.permissions.requested.length} approved`,
            `  contributions ${
              Object.entries(plugin.inventory)
                .map(([name, count]) => `${name}=${count}`)
                .join(", ") || "none"
            }`,
          ];
          if (runtime) {
            details.push(
              `  tool runtime ${runtime.state}; hosts=${runtime.hostCount}; registered=${runtime.registeredToolCount}`,
            );
          }
          if (plugin.permissions.missing.length) {
            details.push(
              `  missing       ${plugin.permissions.missing.join(", ")}`,
            );
          }
          for (const diagnostic of plugin.diagnostics) {
            details.push(
              `  ${diagnostic.severity.padEnd(13)} ${diagnostic.code}: ${diagnostic.message}`,
            );
          }
          return details.join("\n");
        })
        .join("\n\n"),
    );
  }
  if (result.warnings.length) {
    sections.push(
      result.warnings.map((warning) => `warning: ${warning}`).join("\n"),
    );
  }
  return sections.join("\n\n");
}

export function createPluginCommand(): Command {
  const cmd = new Command("plugin").description("Manage Native Plugins");
  cmd
    .command("list")
    .option("--cwd <path>")
    .option(
      "--verbose",
      "show permissions, contributions, runtime, and diagnostics",
    )
    .option("--json", "print the complete machine-readable response")
    .action(async (options) => {
      const c = await client();
      const result = await c.plugins.list({ cwd: resolve(options.cwd ?? process.cwd()) });
      console.log(
        options.json
          ? JSON.stringify(result, null, 2)
          : formatPluginList(result, options.verbose),
      );
    });
  cmd.command("validate").argument("<path>").action(async (path) => {
    const result = await validateNativePlugin(resolve(path), { allowKernel: true });
    for (const item of result.diagnostics) {
      if (item.severity === "warning") console.warn(`warning [${item.code}] ${item.message}`);
      else if (item.severity === "error") console.error(`${item.code}: ${item.message}`);
    }
    if (result.status === "valid") {
      const { manifest, kernel } = result.plugin!;
      console.log(`Valid Native Plugin: ${manifest.id}@${manifest.version}`);
      if (kernel) console.log(`packageDigest ${kernel.digest}`);
    } else process.exitCode = 1;
  });
  for (const [name, link] of [["install-local", false], ["link", true]] as const) {
    cmd.command(name).argument("<path>")
      .option("--cwd <path>").option("--approve <permission>", "approve a requested permission", collect, [])
      .option("--allow-source-change", "replace a plugin previously installed from another source")
      .action(async (path, options) => {
        const cwd = resolve(options.cwd ?? process.cwd());
        const sourcePath = resolve(path);
        const c = await client();
        const preview = await c.plugins.previewLocal({ cwd, sourcePath });
        const { approved, missing } = resolvePluginPermissionApproval(preview.requestedPermissions, options.approve as string[]);
        if (missing.length) throw new Error(`Explicit approval required: ${missing.join(", ")}`);
        if (preview.replacementRequired && !options.allowSourceChange) throw new Error("Changing plugin source requires --allow-source-change");
        const result = await c.plugins.installLocal({
          cwd, sourcePath, scope: "user", approvedPermissions: approved, link,
          expectedSourceDigest: preview.sourceDigest,
          ...(options.allowSourceChange ? { allowSourceChange: true } : {}),
        });
        console.log(result.message);
      });
  }
  for (const action of ["enable", "disable"] as const) cmd.command(action).argument("<id>").option("--cwd <path>").action(async (id, options) => {
    const c = await client(); const input = { cwd: resolve(options.cwd ?? process.cwd()) };
    console.log((action === "enable" ? await c.plugins.enable(id, input) : await c.plugins.disable(id, input)).message);
  });
  cmd.command("uninstall").argument("<id>").option("--cwd <path>").action(async (id, options) => {
    const c = await client();
    console.log((await c.plugins.uninstall(id, { cwd: resolve(options.cwd ?? process.cwd()) })).message);
  });
  cmd.command("details").argument("<id>").option("--cwd <path>").action(async (id, options) => {
    const c = await client();
    const listed = await c.plugins.list({ cwd: resolve(options.cwd ?? process.cwd()) });
    const plugin = listed.plugins.find((item) => item.identity.id === id);
    if (!plugin) throw new Error(`Plugin not found: ${id}`);
    console.log(JSON.stringify(plugin, null, 2));
  });
  return cmd;
}
