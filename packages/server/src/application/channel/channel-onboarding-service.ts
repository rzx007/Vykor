import { randomUUID } from "node:crypto";
import type { ChannelConfigStore, FeishuChannelConfig } from "@vykor/auth";
import type {
  FeishuRegistrationCredentials,
  FeishuRegistrationStatus,
} from "@vykor/channels";
import type { ChannelDomain, FeishuChannelSnapshot, FeishuRegistrationRequestResult, FeishuRegistrationSnapshot } from "./query-models.js";

import type { ObservabilityEvent } from "../../shared/observability.js";

export interface RegistrationLike {
  start(options?: { domain?: "feishu" | "lark" }): FeishuRegistrationStatus;
  status(): FeishuRegistrationStatus;
  cancel(): FeishuRegistrationStatus;
}

export interface ChannelOnboardingServiceOptions {
  config: ChannelConfigStore;
  onConfigChanged(connector: string): Promise<void> | void;
  createRegistration?(
    onCredentials: (credentials: FeishuRegistrationCredentials) => Promise<void>,
  ): RegistrationLike | Promise<RegistrationLike>;
  verify?(input: {
    appId: string;
    appSecret: string;
    domain: "feishu" | "lark";
  }): Promise<{ name?: string }>;
  readBotName?(): string | undefined;
  logger?(event: ObservabilityEvent): void;
}

export type ChannelOnboardingErrorCode =
  | "registration_changed"
  | "not_configured"
  | "verify_failed"
  | "invalid_input";

export class ChannelOnboardingError extends Error {
  constructor(readonly code: ChannelOnboardingErrorCode, message: string) {
    super(message);
    this.name = "ChannelOnboardingError";
  }
}

const CONNECTOR = "feishu";
const MISSING_OPEN_ID_WARNING =
  "未获取到扫码者 open_id，白名单为空，所有消息都会被拒绝";
const UNSAFE_ALLOW_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_REGISTRATION_REQUESTS = 128;

type RegistrationTarget = { instanceId: string; expectedAttempt: number };
type RegistrationRequest = RegistrationTarget & { requestId: string };
type TrackedRegistration = {
  expectedAttempt: number;
  domain: ChannelDomain;
  progress: { attempt?: number };
  result: Promise<FeishuRegistrationSnapshot>;
};

/**
 * daemon 侧唯一写 channel-credentials.json 的入口：接入、校验、白名单、启停。
 *
 * 所有读-改-写都走 `ChannelConfigStore.updateFeishu`，在文件锁内完成，
 * 避免并发请求互相覆盖。
 */
export class ChannelOnboardingService {
  private registration: RegistrationLike | undefined;
  private registrationPromise: Promise<RegistrationLike> | null = null;
  private registrationWarning: string | undefined;
  private lastAttempt = 0;
  private lastDomain: "feishu" | "lark" = "feishu";
  private readonly registrationInstanceId = randomUUID();
  private readonly registrationRequests = new Map<string, TrackedRegistration>();

  constructor(private readonly options: ChannelOnboardingServiceOptions) {}

  async snapshot(): Promise<FeishuChannelSnapshot> {
    return this.toSnapshot(await this.options.config.getFeishu());
  }

  async connectManual(input: {
    appId: string;
    appSecret: string;
    domain?: "feishu" | "lark";
  }): Promise<FeishuChannelSnapshot> {
    const domain = input.domain ?? "feishu";
    try {
      await this.verify({ appId: input.appId, appSecret: input.appSecret, domain });
    } catch (error) {
      throw new ChannelOnboardingError("verify_failed", messageOf(error));
    }
    const next = await this.options.config.updateFeishu((current) => {
      const sameApp = current?.appId === input.appId;
      return {
        enabled: true,
        appId: input.appId,
        appSecret: input.appSecret,
        domain,
        allowFrom: sameApp ? { ...current?.allowFrom } : {},
        ...(current?.replyAtBotNames
          ? { replyAtBotNames: current.replyAtBotNames }
          : {}),
        ...(current?.sendProgress !== undefined
          ? { sendProgress: current.sendProgress }
          : {}),
        ...(current?.sendToolHints !== undefined
          ? { sendToolHints: current.sendToolHints }
          : {}),
      };
    });
    await this.notifyConfigChanged();
    return this.toSnapshot(next);
  }

  async patch(input: {
    enabled?: boolean;
    sendProgress?: boolean;
    sendToolHints?: boolean;
  }): Promise<FeishuChannelSnapshot> {
    const next = await this.options.config.updateFeishu((current) => {
      if (!current) throw new ChannelOnboardingError("not_configured", "渠道未配置");
      return {
        ...current,
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.sendProgress !== undefined ? { sendProgress: input.sendProgress } : {}),
        ...(input.sendToolHints !== undefined ? { sendToolHints: input.sendToolHints } : {}),
      };
    });
    await this.notifyConfigChanged();
    return this.toSnapshot(next);
  }

  async remove(): Promise<FeishuChannelSnapshot> {
    await this.options.config.deleteFeishu();
    await this.notifyConfigChanged();
    return this.toSnapshot(undefined);
  }

  async allowAdd(input: { id: string; name?: string }): Promise<FeishuChannelSnapshot> {
    const key = requireAllowKey(input.name?.trim() || input.id);
    const next = await this.options.config.updateFeishu((current) => {
      if (!current) throw new ChannelOnboardingError("not_configured", "渠道未配置");
      return { ...current, allowFrom: { ...current.allowFrom, [key]: input.id } };
    });
    await this.notifyConfigChanged();
    return this.toSnapshot(next);
  }

  async allowRemove(key: string): Promise<FeishuChannelSnapshot> {
    const next = await this.options.config.updateFeishu((current) => {
      if (!current) throw new ChannelOnboardingError("not_configured", "渠道未配置");
      const allowFrom = { ...current.allowFrom };
      delete allowFrom[key];
      return { ...current, allowFrom };
    });
    await this.notifyConfigChanged();
    return this.toSnapshot(next);
  }

  async startRegistration(
    input: RegistrationRequest & { domain?: ChannelDomain },
  ): Promise<FeishuRegistrationSnapshot> {
    const current = this.checkInstance(input.instanceId);
    const domain = input.domain ?? "feishu";
    const existing = this.registrationRequests.get(input.requestId);
    if (existing) {
      if (existing.expectedAttempt !== input.expectedAttempt || existing.domain !== domain ||
        (existing.progress.attempt !== undefined && existing.progress.attempt !== current.attempt)) throw registrationChanged();
      return existing.progress.attempt === undefined ? existing.result : current;
    }
    if (current.attempt !== input.expectedAttempt) throw registrationChanged();
    if (this.registrationRequests.size >= MAX_REGISTRATION_REQUESTS) {
      const old = [...this.registrationRequests].find(([, request]) =>
        request.progress.attempt !== undefined && request.progress.attempt !== current.attempt);
      if (old) this.registrationRequests.delete(old[0]);
      else throw registrationChanged();
    }
    const progress: TrackedRegistration["progress"] = {};
    const result = (async () => {
      const registration = await this.ensureRegistration();
      if (this.registrationSnapshot().attempt !== input.expectedAttempt) throw registrationChanged();
      this.registrationWarning = undefined;
      registration.start({ domain });
      const state = this.registrationSnapshot();
      progress.attempt = state.attempt;
      return state;
    })();
    this.registrationRequests.set(input.requestId, { expectedAttempt: input.expectedAttempt, domain, progress, result });
    try {
      return await result;
    } catch (error) {
      this.registrationRequests.delete(input.requestId);
      throw error;
    }
  }

  registrationStatus(): FeishuRegistrationSnapshot {
    return this.registrationSnapshot();
  }

  registrationRequest(input: RegistrationRequest): FeishuRegistrationRequestResult {
    const current = this.checkInstance(input.instanceId);
    const request = this.registrationRequests.get(input.requestId);
    if (!request) return { status: current.attempt === input.expectedAttempt ? "not_received" : "unknown" };
    if (request.expectedAttempt !== input.expectedAttempt) throw registrationChanged();
    if (request.progress.attempt === undefined) return { status: "pending" };
    return request.progress.attempt === current.attempt ? { status: "accepted", registration: current } : { status: "replaced" };
  }

  cancelRegistration(input: RegistrationTarget): FeishuRegistrationSnapshot {
    if (this.checkInstance(input.instanceId).attempt !== input.expectedAttempt) throw registrationChanged();
    this.registration?.cancel();
    return this.registrationSnapshot();
  }

  private checkInstance(instanceId: string): FeishuRegistrationSnapshot {
    if (instanceId !== this.registrationInstanceId) throw registrationChanged();
    return this.registrationSnapshot();
  }

  // ---------------------------------------------------------------------------

  private async ensureRegistration(): Promise<RegistrationLike> {
    if (this.registration) return this.registration;
    this.registrationPromise ??= (async () => {
      const create =
        this.options.createRegistration ??
        (async (onCredentials: (credentials: FeishuRegistrationCredentials) => Promise<void>) => {
          const { FeishuRegistration } = await import("@vykor/channels");
          return new FeishuRegistration({ onCredentials });
        });
      return await create((credentials) => this.onCredentials(credentials));
    })();
    try {
      this.registration = await this.registrationPromise;
      return this.registration;
    } catch (error) {
      this.registrationPromise = null;
      throw error;
    }
  }

  private async onCredentials(
    credentials: FeishuRegistrationCredentials,
  ): Promise<void> {
    const allowFrom: Record<string, string> = {};
    if (credentials.userId) allowFrom[credentials.userId] = credentials.userId;
    this.registrationWarning = credentials.userId ? undefined : MISSING_OPEN_ID_WARNING;
    // 扫码走 createOnly，appId 必然变化：清空旧应用白名单，只保留扫码者本人。
    await this.options.config.updateFeishu((current) => ({
      enabled: true,
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      domain: credentials.domain,
      allowFrom,
      ...(current?.replyAtBotNames ? { replyAtBotNames: current.replyAtBotNames } : {}),
      ...(current?.sendProgress !== undefined ? { sendProgress: current.sendProgress } : {}),
      ...(current?.sendToolHints !== undefined
        ? { sendToolHints: current.sendToolHints }
        : {}),
    }));
    await this.notifyConfigChanged();
  }

  private async notifyConfigChanged(): Promise<void> {
    try {
      await this.options.onConfigChanged(CONNECTOR);
    } catch (error) {
      this.options.logger?.({
        level: "warn",
        event: "channel.onboarding.config_changed_failed",
        error: messageOf(error),
      });
    }
  }

  private async verify(input: {
    appId: string;
    appSecret: string;
    domain: "feishu" | "lark";
  }): Promise<{ name?: string }> {
    if (this.options.verify) return this.options.verify(input);
    const { verifyFeishuCredentials } = await import("@vykor/channels");
    return verifyFeishuCredentials(input);
  }

  private registrationSnapshot(): FeishuRegistrationSnapshot {
    if (!this.registration) {
      return { instanceId: this.registrationInstanceId, state: "idle", attempt: this.lastAttempt, domain: this.lastDomain };
    }
    const status = this.registration.status();
    this.lastAttempt = status.attempt;
    this.lastDomain = status.domain;
    return {
      instanceId: this.registrationInstanceId,
      state: status.state,
      attempt: status.attempt,
      domain: status.domain,
      ...(status.qrUrl ? { qrUrl: status.qrUrl } : {}),
      ...(status.expiresAt !== undefined ? { expiresAt: status.expiresAt } : {}),
      ...(status.remainingSeconds !== undefined
        ? { remainingSeconds: status.remainingSeconds }
        : {}),
      ...(status.pollIntervalMs !== undefined
        ? { pollIntervalMs: status.pollIntervalMs }
        : {}),
      ...(status.error ? { error: status.error } : {}),
      ...(this.registrationWarning ? { warning: this.registrationWarning } : {}),
    };
  }

  private toSnapshot(config: FeishuChannelConfig | undefined): FeishuChannelSnapshot {
    const botName = this.options.readBotName?.();
    if (!config) {
      return { configured: false, enabled: false, allowFrom: [] };
    }
    return {
      configured: true,
      enabled: config.enabled,
      appId: config.appId,
      domain: config.domain,
      ...(botName ? { botName } : {}),
      allowFrom: Object.entries(config.allowFrom).map(([name, id]) => ({ name, id })),
      ...(config.replyAtBotNames ? { replyAtBotNames: config.replyAtBotNames } : {}),
      ...(config.sendProgress !== undefined ? { sendProgress: config.sendProgress } : {}),
      ...(config.sendToolHints !== undefined ? { sendToolHints: config.sendToolHints } : {}),
    };
  }
}

function registrationChanged(): ChannelOnboardingError {
  return new ChannelOnboardingError("registration_changed", "飞书扫码登记已变化，请重新读取原登记状态。");
}

function requireAllowKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed || UNSAFE_ALLOW_KEYS.has(trimmed)) {
    throw new ChannelOnboardingError("invalid_input", "白名单备注名无效");
  }
  return trimmed;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
