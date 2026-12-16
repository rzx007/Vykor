import { Hono } from "hono";
import {
  PersonalTextSaveError,
  readGlobalInstructions,
  readPersonalMemory,
  saveGlobalInstructions,
  savePersonalMemory,
} from "@vykor/prompts";
import { applicationErrorResponse, errorResponse, jsonResponse, readJson } from "../support.js";

export function createPersonalTextRoutes(access: (request: Request) => Response | undefined): Hono {
  const routes = new Hono();
  for (const [path, load, save] of [
    ["/global-instructions", readGlobalInstructions, saveGlobalInstructions],
    ["/personal-memory", readPersonalMemory, savePersonalMemory],
  ] as const) {
    routes.use(path, async (c, next) => {
      await next();
      c.res.headers.set("cache-control", "no-store");
    });
    routes.get(path, async c => {
      const denied = access(c.req.raw);
      if (denied) return denied;
      try {
        const snapshot = await load();
        return access(c.req.raw) ?? jsonResponse(snapshot);
      } catch (error) {
        return applicationErrorResponse(error, 500);
      }
    });
    routes.patch(path, async c => {
      const denied = access(c.req.raw);
      if (denied) return denied;
      try {
        const { content, expectedRevision } = await readJson(c);
        if (typeof content !== "string" || typeof expectedRevision !== "string" || !expectedRevision) {
          return errorResponse(400, "保存需要正文和读取时的版本。");
        }
        const snapshot = await save(content, expectedRevision, () => {
          const rejected = access(c.req.raw);
          if (rejected) throw rejected;
        });
        return jsonResponse(snapshot);
      } catch (error) {
        if (error instanceof Response) return error;
        if (error instanceof PersonalTextSaveError) {
          return error.code === "conflict"
            ? errorResponse(409, "内容已变化。请重新读取后再保存。")
            : errorResponse(400, error.message);
        }
        return applicationErrorResponse(error, 400);
      }
    });
  }
  return routes;
}
