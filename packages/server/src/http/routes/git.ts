import { Hono } from "hono";

import { errorResponse, jsonResponse, readJson } from "../support.js";
import type { GitService } from "../../application/index.js";
import type { GitReviewChangesOptions, GitReviewFileDiffOptions } from "@vykor/protocol";
import type { GitReviewService } from "../../application/default-services/projects/git-review-service.js";

export interface GitRoutesContext {
  gitService?: GitService;
  sessionReview?(sessionId: string): Promise<{ cwd: string; git: GitReviewService } | undefined>;
}

export function createGitRoutes(context: GitRoutesContext): Hono {
  const review = async (
    sessionId: string | undefined,
    read: (git: GitReviewService, cwd: string) => Promise<unknown>,
  ): Promise<Response> => {
    if (!sessionId) return errorResponse(400, "sessionId is required");
    if (!context.sessionReview) return errorResponse(501, "Session Git review is not configured");
    try {
      const target = await context.sessionReview(sessionId);
      if (!target) return errorResponse(404, "Session not found");
      return jsonResponse(await read(target.git, target.cwd));
    } catch (error) {
      return errorResponse(400, error instanceof Error ? error.message : String(error));
    }
  };
  return new Hono()
    .get("/workspace", (c) => review(c.req.query("sessionId"), (git, path) => git.isRepository({ path })))
    .get("/changes", (c) => review(c.req.query("sessionId"), async (git, cwd) => {
      const { rootPath } = await git.isRepository({ path: cwd });
      if (!rootPath) throw new Error("会话工作目录不在 Git 仓库中。");
      return git.changes({ rootPath, ...reviewOptions(c.req.query()) });
    }))
    .get("/file-diff", (c) => review(c.req.query("sessionId"), async (git, cwd) => {
      const path = c.req.query("path");
      if (!path) throw new Error("path is required");
      const { rootPath } = await git.isRepository({ path: cwd });
      if (!rootPath) throw new Error("会话工作目录不在 Git 仓库中。");
      return git.fileDiff({
        rootPath, path, status: c.req.query("status") as GitReviewFileDiffOptions["status"],
        ...reviewOptions(c.req.query()),
      });
    }))
    .get("/diff", async (c) => {
      if (!context.gitService) return errorResponse(501, "Git service is not configured");
      const cwd = c.req.query("cwd") ?? undefined;
      if (!cwd) return errorResponse(400, "cwd is required");
      const full = c.req.query("full") === "true" || c.req.query("full") === "1";
      try {
        return jsonResponse(await context.gitService.diff({ cwd, full }));
      } catch (error) {
        return errorResponse(500, error instanceof Error ? error.message : String(error));
      }
    })
    .get("/branch", async (c) => {
      if (!context.gitService) return errorResponse(501, "Git service is not configured");
      const cwd = c.req.query("cwd") ?? undefined;
      if (!cwd) return errorResponse(400, "cwd is required");
      const list = c.req.query("list") === "true" || c.req.query("list") === "1";
      try {
        return jsonResponse(await context.gitService.branch({ cwd, list }));
      } catch (error) {
        return errorResponse(500, error instanceof Error ? error.message : String(error));
      }
    })
    .get("/status", async (c) => {
      if (!context.gitService) return errorResponse(501, "Git service is not configured");
      const cwd = c.req.query("cwd") ?? undefined;
      if (!cwd) return errorResponse(400, "cwd is required");
      try {
        return jsonResponse(await context.gitService.status({ cwd }));
      } catch (error) {
        return errorResponse(500, error instanceof Error ? error.message : String(error));
      }
    })
    .post("/commit", async (c) => {
      if (!context.gitService) return errorResponse(501, "Git service is not configured");
      const body = await readJson(c);
      const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (!cwd) return errorResponse(400, "cwd is required");
      if (!message) return errorResponse(400, "message is required");
      try {
        return jsonResponse(await context.gitService.commit({ cwd, message }));
      } catch (error) {
        return errorResponse(400, error instanceof Error ? error.message : String(error));
      }
    });
}

function reviewOptions(query: Record<string, string>): GitReviewChangesOptions {
  return {
    scope: query.scope as GitReviewChangesOptions["scope"],
    ignoreWhitespace: query.ignoreWhitespace === "true",
  };
}
