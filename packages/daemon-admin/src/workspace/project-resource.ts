import type { HttpTransport } from "@rzx/client";
import type { ProjectRecord } from "@vykor/protocol";

export class ProjectResource {
  constructor(protected readonly transport: HttpTransport) {}

  /** `GET /projects` */
  async list(
    options: { includeArchived?: boolean; signal?: AbortSignal } = {},
  ): Promise<ProjectRecord[]> {
    const { signal, ...query } = options;
    const response = await this.transport.request<{ projects: ProjectRecord[] }>(
      this.transport.path("/projects", query),
      { signal },
    );
    return response.projects;
  }

  /** `POST /project/init` */
  async init(
    input: { cwd: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<string> {
    const response = await this.transport.request<{ report: string }>("/project/init", {
      method: "POST",
      body: input,
      signal: options.signal,
    });
    return response.report;
  }
}
