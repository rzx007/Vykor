/** Remote daemon client. Constructing it never starts or changes a daemon. */
import type { VykorClientOptions } from "../types/index.js";
import { HttpTransport } from "./http-transport.js";
import { SseTransport } from "./sse-transport.js";
import { ProtocolClient } from "../protocol/index.js";
import { RuntimeResource, SessionResource, AttachmentResource, PermissionResource, JobResource, EventResource, FilesResource, ScheduleResource, SystemResource } from "../resources/index.js";
import { SessionReadResource } from "../resources/session/session-read-resource.js";
import { SessionAccessResource } from "../resources/session/session-access-resource.js";
import { MaintenanceResource } from "../resources/runtime/maintenance-resource.js";
import { FileReadResource } from "../resources/files/files-resource.js";
import { DesktopExtensionResource } from "../resources/extensions/desktop-extension-resource.js";
import { PluginAppResource } from "../resources/extensions/plugin-app-resource.js";
import { TerminalResource } from "../resources/terminal/terminal-resource.js";
import { AuthResource, ProviderResource } from "../resources/index.js";
import { ChannelResource, DevelopmentResource, KnowledgeResource, McpResource, PluginResource, ProjectResource, SkillResource } from "../resources/index.js";

export class VykorClient {
  readonly protocol: ProtocolClient;
  readonly runtime: RuntimeResource;
  readonly sessions: SessionResource;
  readonly session: SessionReadResource;
  readonly sessionAccess: SessionAccessResource;
  readonly maintenance: MaintenanceResource;
  readonly attachments: AttachmentResource;
  readonly permissions: PermissionResource;
  readonly jobs: JobResource;
  readonly events: EventResource;
  readonly files: FilesResource;
  readonly file: FileReadResource;
  readonly desktopExtensions: DesktopExtensionResource;
  readonly pluginApps: PluginAppResource;
  readonly schedule: ScheduleResource;
  readonly system: SystemResource;
  readonly terminal: TerminalResource;
  readonly auth: AuthResource;
  readonly providers: ProviderResource;
  readonly knowledge: KnowledgeResource;
  readonly projects: ProjectResource;
  readonly development: DevelopmentResource;
  readonly channels: ChannelResource;
  readonly mcp: McpResource;
  readonly plugins: PluginResource;
  readonly skills: SkillResource;

  constructor(options: VykorClientOptions) {
    const transport = new HttpTransport(options);
    const sse = new SseTransport(transport);
    this.protocol = new ProtocolClient(transport);
    this.runtime = new RuntimeResource(transport);
    this.sessions = new SessionResource(transport);
    this.sessionAccess = new SessionAccessResource(transport);
    this.maintenance = new MaintenanceResource(transport);
    this.attachments = new AttachmentResource(transport);
    this.permissions = new PermissionResource(transport);
    this.jobs = new JobResource(transport);
    this.events = new EventResource(transport, sse);
    this.session = new SessionReadResource(this.sessions, transport, this.events, this.permissions, sse);
    this.files = new FilesResource(transport);
    this.file = new FileReadResource(this.files);
    this.desktopExtensions = new DesktopExtensionResource(transport, sse);
    this.pluginApps = new PluginAppResource(transport);
    this.schedule = new ScheduleResource(transport, options => this.session.library(options), sse);
    this.system = new SystemResource(transport);
    this.terminal = new TerminalResource(transport, sse);
    this.auth = new AuthResource(transport);
    this.providers = new ProviderResource(transport);
    this.knowledge = new KnowledgeResource(transport);
    this.projects = new ProjectResource(transport);
    this.development = new DevelopmentResource(transport);
    this.channels = new ChannelResource(transport);
    this.mcp = new McpResource(transport);
    this.plugins = new PluginResource(transport);
    this.skills = new SkillResource(transport);
  }
}
