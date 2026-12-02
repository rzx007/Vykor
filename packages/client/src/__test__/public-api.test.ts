import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import * as clientModule from "../index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../../../");
const contractPath = resolve(repoRoot, "scripts/client-public-api-contract.json");
const contract = JSON.parse(readFileSync(contractPath, "utf8"));
const entries = contract.entries;
const resourceNames = ["attachments", "auth", "channels", "desktopExtensions", "development", "events", "file", "files", "jobs", "knowledge", "maintenance", "mcp", "permissions", "pluginApps", "plugins", "projects", "protocol", "providers", "runtime", "schedule", "session", "sessionAccess", "sessions", "skills", "system", "terminal"].sort();

describe("Public API Contract Verification", () => {
  it("contains only current export and Resource entries", () => {
    expect(existsSync(resolve(repoRoot, "scripts/client-public-api-contract.schema.json"))).toBe(true);
    expect(new Set(entries.map((entry: { kind: string; name: string }) => `${entry.kind}:${entry.name}`)).size).toBe(entries.length);
    expect(new Set(entries.map((entry: { kind: string }) => entry.kind))).toEqual(
      new Set(["runtime-export", "type-export", "client-resource"]),
    );
    for (const entry of entries) expect(Object.keys(entry).sort()).toEqual(["kind", "name"]);
    expect(entries.filter((entry: { kind: string }) => entry.kind === "client-resource").map((entry: { name: string }) => entry.name).sort()).toEqual(resourceNames);
    expect(contract.resourceMethods).toBeDefined();
    expect(Object.keys(contract.resourceMethods).sort()).toEqual(resourceNames);
  });

  it("matches all runtime exports against contract json", () => {
    const expected = entries.filter((entry: { kind: string }) => entry.kind === "runtime-export").map((entry: { name: string }) => entry.name).sort();
    expect(Object.keys(clientModule).sort()).toEqual(expected);
  });

  it("exposes only current Resources directly on VykorClient", () => {
    const client = new clientModule.VykorClient({
      baseUrl: "http://127.0.0.1:4000",
      fetch: async () => new Response(),
    });
    expect(Object.keys(client).sort()).toEqual(resourceNames);
    expect(Object.getOwnPropertyNames(clientModule.VykorClient.prototype)).toEqual(["constructor"]);
  });

  it("uses TypeChecker to verify exports and public Resource methods match contract", () => {
    const clientTsconfig = resolve(repoRoot, "packages/client/tsconfig.json");
    const configFile = ts.readConfigFile(clientTsconfig, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dirname(clientTsconfig));
    const program = ts.createProgram(parsed.fileNames, parsed.options);
    const checker = program.getTypeChecker();
    const sourceFile = program.getSourceFile(resolve(repoRoot, "packages/client/src/index.ts"));
    expect(sourceFile).toBeDefined();
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile!);
    expect(moduleSymbol).toBeDefined();

    const actualRuntimeNames = new Set<string>();
    const actualTypeNames = new Set<string>();
    for (const exported of checker.getExportsOfModule(moduleSymbol!)) {
      const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      ((symbol.flags & ts.SymbolFlags.Value) !== 0 ? actualRuntimeNames : actualTypeNames).add(exported.name);
    }
    const expectedRuntimeNames = entries.filter((entry: { kind: string }) => entry.kind === "runtime-export").map((entry: { name: string }) => entry.name).sort();
    const expectedTypeNames = entries.filter((entry: { kind: string }) => entry.kind === "type-export").map((entry: { name: string }) => entry.name).sort();
    expect([...actualRuntimeNames].sort()).toEqual(expectedRuntimeNames);
    expect([...actualTypeNames].sort()).toEqual(expectedTypeNames);

    const clientExport = checker.getExportsOfModule(moduleSymbol!).find(symbol => symbol.name === "VykorClient")!;
    const clientType = checker.getDeclaredTypeOfSymbol(checker.getAliasedSymbol(clientExport));
    for (const name of resourceNames) {
      const resource = checker.getPropertyOfType(clientType, name)!;
      const resourceType = checker.getTypeOfSymbolAtLocation(resource, resource.valueDeclaration!);
      const methods = checker.getPropertiesOfType(resourceType).filter(member => {
        const declaration = member.valueDeclaration!;
        const memberName = (declaration as ts.NamedDeclaration).name;
        return !(ts.getCombinedModifierFlags(declaration) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected))
          && (!memberName || !ts.isPrivateIdentifier(memberName));
      }).map(member => member.name).sort();
      expect(methods, `public methods on client.${name}`).toEqual(contract.resourceMethods[name]);
    }
  });
});
