import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  readForbiddenSurfaces,
  scanForbiddenSurfaces,
} from "./forbidden-compatibility-surfaces.mjs";

test("the frozen Client method set is complete and unique", () => {
  const surfaces = readForbiddenSurfaces();
  assert.equal(surfaces.clientMethods.length, 118);
  assert.equal(new Set(surfaces.clientMethods).size, 118);
});

test("the compile-time negative fixture checks every removed method exactly once", () => {
  const surfaces = readForbiddenSurfaces();
  const fixture = readFileSync(new URL("../tests/client-public-api/consumer.ts", import.meta.url), "utf8");
  for (const name of surfaces.clientMethods) {
    assert.equal(fixture.match(new RegExp(`\\bclient\\.${name}\\b`, "g"))?.length, 1, name);
  }
});

test("reports a removed Client method in source and ignores Desktop build output", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vykor-forbidden-"));
  try {
    const sourceFiles = ["apps/desktop/src/demo.ts", "apps/desktop/src/__test__/demo.test.ts"];
    for (const file of [...sourceFiles, "apps/desktop/out/main/demo.js"]) {
      const target = join(cwd, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, 'await client.getSession("s1");\n');
    }
    const errors = scanForbiddenSurfaces({
      cwd,
      surfaces: {
        version: 1,
        clientMethods: ["getSession"],
        runtimeExports: [],
        httpRoutes: [],
        cliCommands: [],
        cliOptions: [],
        environmentVariables: [],
        configFields: [],
        enumValues: [],
        schemaNames: [],
      },
    });
    assert.deepEqual(
      errors.map(({ file, surface }) => ({ file, surface })).sort((left, right) => left.file.localeCompare(right.file)),
      sourceFiles.sort((left, right) => left.localeCompare(right)).map((file) => ({ file, surface: "client-method/getSession" })),
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("reports optional-chain and bracket access to removed Client methods", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vykor-forbidden-"));
  try {
    mkdirSync(join(cwd, "src"));
    writeFileSync(
      join(cwd, "src", "demo.ts"),
      'client?.getSession("s1");\nclient["getSession"]("s1");\nclient?.["getSession"]("s1");\n',
    );
    const errors = scanForbiddenSurfaces({
      cwd,
      roots: ["src"],
      surfaces: {
        version: 1,
        clientMethods: ["getSession"],
        runtimeExports: [],
        httpRoutes: [],
        cliCommands: [],
        cliOptions: [],
        environmentVariables: [],
        configFields: [],
        enumValues: [],
        schemaNames: [],
      },
    });
    assert.equal(errors.length, 3);
    assert.deepEqual(errors.map((error) => error.line), [1, 2, 3]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("reports aliases and destructuring of removed Client methods", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vykor-forbidden-"));
  try {
    mkdirSync(join(cwd, "src"));
    writeFileSync(
      join(cwd, "src", "demo.ts"),
      'const daemon = client;\ndaemon.getSession("s1");\nconst { getSession: readSession } = client;\n',
    );
    const errors = scanForbiddenSurfaces({
      cwd,
      roots: ["src"],
      surfaces: {
        version: 1,
        clientMethods: ["getSession"],
        runtimeExports: [],
        httpRoutes: [],
        cliCommands: [],
        cliOptions: [],
        environmentVariables: [],
        configFields: [],
        enumValues: [],
        schemaNames: [],
      },
    });
    assert.equal(errors.length, 2);
    assert.deepEqual(errors.map((error) => error.line), [2, 3]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("does not report current Resource methods", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vykor-forbidden-"));
  try {
    mkdirSync(join(cwd, "src"));
    writeFileSync(
      join(cwd, "src", "demo.ts"),
      'client.sessions.get("s1");\nclient.sessions.admitPrompt("s1", {});\nclient.protocol.capabilities();\n',
    );
    const errors = scanForbiddenSurfaces({
      cwd,
      roots: ["src"],
      surfaces: {
        version: 1,
        clientMethods: ["getSession", "admitPrompt", "capabilities"],
        runtimeExports: [],
        httpRoutes: [],
        cliCommands: [],
        cliOptions: [],
        environmentVariables: [],
        configFields: [],
        enumValues: [],
        schemaNames: [],
      },
    });
    assert.deepEqual(errors, []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("does not scan the forbidden manifest itself", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vykor-forbidden-"));
  try {
    mkdirSync(join(cwd, "scripts"));
    writeFileSync(
      join(cwd, "scripts", "forbidden-compatibility-surfaces.json"),
      JSON.stringify({ clientMethods: ["getSession"] }),
    );
    const errors = scanForbiddenSurfaces({
      cwd,
      roots: ["scripts"],
      surfaces: {
        version: 1,
        clientMethods: ["getSession"],
        runtimeExports: [],
        httpRoutes: [],
        cliCommands: [],
        cliOptions: [],
        environmentVariables: [],
        configFields: [],
        enumValues: [],
        schemaNames: [],
      },
    });
    assert.deepEqual(errors, []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("reports removed Server application facades in current code and docs", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vykor-forbidden-server-"));
  try {
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "current.ts"), "class SessionApplicationService {}\nconst path = 'session-application-service';\nwithSessionOperation();\n");
    const errors = scanForbiddenSurfaces({
      cwd,
      roots: ["src"],
      surfaces: {
        version: 1, clientMethods: [], runtimeExports: [], httpRoutes: [], cliCommands: [],
        cliOptions: [], environmentVariables: [], configFields: [], enumValues: [],
        schemaNames: ["SessionApplicationService", "session-application-service", "withSessionOperation"],
      },
    });
    assert.deepEqual(errors.map((error) => error.surface), [
      "schema-name/SessionApplicationService",
      "schema-name/session-application-service",
      "schema-name/withSessionOperation",
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("reports terminal create payload aliases without flagging terminal session info", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vykor-forbidden-"));
  try {
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "terminal.ts"), [
      "interface TerminalCreateRequest { projectId?: string; scope: unknown }",
      "interface TerminalSessionInfo { projectId?: string; sessionId?: string }",
      'client.terminals.create({ sessionId: "s1", runtime: "local", cols: 80, rows: 24 });',
    ].join("\n"));
    const errors = scanForbiddenSurfaces({
      cwd,
      roots: ["src"],
      surfaces: {
        version: 1,
        clientMethods: [],
        runtimeExports: [],
        httpRoutes: [],
        cliCommands: [],
        cliOptions: [],
        environmentVariables: [],
        configFields: ["projectId", "sessionId"],
        enumValues: [],
        schemaNames: [],
      },
    });
    assert.deepEqual(errors.map((error) => error.surface), [
      "config-field/projectId",
      "config-field/sessionId",
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
