import { describe, expect, it } from "vitest";
import { resolveRuntimeModes } from "./runtime-modes.js";

describe("CLI runtime modes", () => {
  it("does not enter plan mode from a retired settings value", () => {
    expect(resolveRuntimeModes({}, "plan")).toEqual({ approvalMode: "ask", workMode: "execute" });
  });

  it.each(["ask", "auto_review", "full_access"])("keeps %s authorization for execution", (permissionMode) => {
    expect(resolveRuntimeModes({ permissionMode }, "ask")).toEqual({
      approvalMode: permissionMode, workMode: "execute",
    });
  });

  it("migrates legacy plan and full_auto inputs", () => {
    expect(resolveRuntimeModes({ permissionMode: "plan" }, "full_auto")).toEqual({
      approvalMode: "ask", workMode: "execute",
    });
    expect(resolveRuntimeModes({}, "full_auto")).toEqual({
      approvalMode: "auto_review", workMode: "execute",
    });
  });

  it("maps skip-permissions to full access", () => {
    expect(resolveRuntimeModes({ permissionMode: "auto_review", dangerouslySkipPermissions: true }, "ask")).toEqual({
      approvalMode: "full_access", workMode: "execute",
    });
  });
});
