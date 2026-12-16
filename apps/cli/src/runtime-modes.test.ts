import { describe, expect, it } from "vitest";
import { resolveRuntimeModes } from "./runtime-modes.js";

describe("CLI runtime modes", () => {
  it.each([["plan", "ask"], ["default", "ask"], ["full_auto", "auto_review"]])("reads legacy %s as an approval setting only", (legacy, approvalMode) => {
    expect(resolveRuntimeModes({}, legacy)).toEqual({ approvalMode });
  });

  it("prioritizes the explicit approval setting and skip-permissions flag", () => {
    expect(resolveRuntimeModes({ permissionMode: "auto_review" }, "ask")).toEqual({ approvalMode: "auto_review" });
    expect(resolveRuntimeModes({ permissionMode: "ask", dangerouslySkipPermissions: true }, "ask")).toEqual({ approvalMode: "full_access" });
  });
});
