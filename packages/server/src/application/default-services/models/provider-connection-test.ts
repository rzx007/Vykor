import { createHash } from "node:crypto";
import { CredentialStorage } from "@vykor/auth";
import { findByName } from "@vykor/api";
import type { ProviderConnectionTestResult } from "@vykor/domain-contracts/sessions";
import { readCurrentSettings, type DaemonSettingsRef } from "../shared.js";
import { validateProviderCredential } from "./credential-validation.js";

async function connection(ref: DaemonSettingsRef, provider: string) {
  const settings = await readCurrentSettings(ref);
  const storage = new CredentialStorage();
  const custom = settings.customProviders?.find((item) => item.id === provider);
  const spec = findByName(provider);
  if (!custom && !spec) throw new Error("供应商不存在，请重新检测。");
  const envKey = custom ? undefined : spec?.envKey;
  // Several gateways list OPENAI_API_KEY, which does not identify a gateway credential.
  const envApiKey = envKey && (envKey !== "OPENAI_API_KEY" || provider === "openai") ? process.env[envKey] : undefined;
  const apiKey = (await storage.loadApiKey(provider)) || envApiKey || "";
  const headers = { ...custom?.headers };
  for (const name of custom?.secretHeaderNames ?? []) {
    const value = await storage.loadCredential(provider, `header:${name.toLowerCase()}`);
    if (value === undefined) throw new Error(`机密请求头 ${name} 不可用，请重新配置。`);
    headers[name] = value;
  }
  const credentials = { apiKey, providerName: provider, providerDisplayName: custom?.displayName ?? spec!.displayName,
    baseUrl: custom?.baseUrl ?? (settings.provider === provider ? settings.baseUrl : undefined) ?? spec?.defaultBaseURL,
    backendType: custom ? "openai_compat" as const : spec!.backendType, headers };
  const fingerprint = createHash("sha256").update(JSON.stringify([credentials, custom?.models])).digest("hex");
  return { credentials, fingerprint, allowKeyless: custom ? custom.source !== "models.dev" : spec?.isLocal === true };
}

const failureDetails = {
  authentication: "密钥无效、不可读取或不具备访问权限。",
  address: "验证接口不可用，请检查 Base URL 或服务兼容性。",
  network: "无法连接模型列表接口，请检查网络或代理设置。",
  model: "服务未列出所选模型，或没有返回可识别的模型列表。",
  unsupported: "该供应商没有独立的模型列表验证接口。",
  service: "模型列表验证失败，请检查供应商配置或稍后重试。",
};

function failureCategory(error: unknown): keyof typeof failureDetails {
  const message = error instanceof Error ? error.message : "";
  if (/密钥|访问权限|机密请求头/.test(message)) return "authentication";
  if (/模型不支持/.test(message)) return "model";
  if (/无法连接/.test(message)) return "network";
  if (/Base URL|验证接口.*不可用/.test(message)) return "address";
  return "service";
}

type VerifiedConnection = { fingerprint: string; model: string; checkedAt: number };
type ConnectionCheck = { verified?: VerifiedConnection };

export function createProviderConnectionChecks(ref: DaemonSettingsRef) {
  const checks = new Map<string, ConnectionCheck>();
  return {
    invalidateConnectionChecks(provider?: string) {
      if (provider === undefined) checks.clear();
      else checks.delete(provider);
    },
    async listVerifiedConnections() {
      const current: Array<[string, ConnectionCheck, VerifiedConnection]> = [];
      for (const [provider, state] of [...checks]) {
        const entry = state.verified;
        if (!entry) continue;
        const snapshot = await connection(ref, provider).catch(() => undefined);
        if (checks.get(provider) !== state || state.verified !== entry) continue;
        if (snapshot?.fingerprint === entry.fingerprint)
          current.push([provider, state, entry]);
        else delete state.verified;
      }
      return Object.fromEntries(current
        .filter(([provider, state, entry]) => checks.get(provider) === state && state.verified === entry)
        .map(([provider, , { model, checkedAt }]) => [provider, { model, checkedAt }]));
    },
    async testConnection({ provider, model }: { provider: string; model: string }, signal?: AbortSignal): Promise<ProviderConnectionTestResult> {
      const state = checks.get(provider) ?? {};
      checks.set(provider, state);
      const previous = state.verified;
      const fail = (category: keyof typeof failureDetails, detail = failureDetails[category]): ProviderConnectionTestResult => {
        if (state.verified === previous) delete state.verified;
        return { status: "failed", category, detail, checkedAt: Date.now() };
      };
      try {
        signal?.throwIfAborted();
        const { credentials, fingerprint, allowKeyless } = await connection(ref, provider);
        const { backendType } = credentials;
        if (backendType !== "openai_compat" && backendType !== "anthropic") return fail("unsupported");
        if (!credentials.apiKey && !allowKeyless) return fail("authentication");
        const timeout = AbortSignal.timeout(15_000);
        await validateProviderCredential({ ...credentials, backendType, model,
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
        const current = await connection(ref, provider);
        signal?.throwIfAborted();
        if (checks.get(provider) !== state || current.fingerprint !== fingerprint)
          return fail("service", "供应商连接配置已变化，请重新检测。");
        const checkedAt = Date.now();
        state.verified = { fingerprint, model, checkedAt };
        return { status: "verified", checkedAt, detail: "模型列表接口验证通过。此结果不代表模型生成请求一定成功；修改凭据或连接信息后失效。" };
      } catch (error) {
        signal?.throwIfAborted();
        return fail(failureCategory(error));
      }
    },
  };
}
