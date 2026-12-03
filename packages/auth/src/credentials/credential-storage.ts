import { readFile, writeFile, mkdir, access, rename, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { getCredentialsFilePath } from "@vykor/host-config/paths";
import { withSettingsFileLock } from "@vykor/host-config";
import { StoreLifecycle } from "./store-lifecycle.js";

export interface CredentialData {
  [provider: string]: {
    [key: string]: string;
  };
}

export class CredentialConflictError extends Error {
  constructor() {
    super("Stored credentials changed before they could be cleared");
    this.name = "CredentialConflictError";
  }
}

export class CredentialStorage {
  private readonly filePath: string;
  private readonly lifecycle = new StoreLifecycle();
  private cache: CredentialData | null = null;

  constructor(filePath?: string) {
    this.filePath = filePath ?? getCredentialsFilePath();
  }

  async storeCredential(provider: string, key: string, value: string): Promise<void> {
    await this.updateCredentials(provider, { [key]: value });
  }

  async loadCredential(provider: string, key: string): Promise<string | undefined> {
    return this.lifecycle.run(async () => {
      const data = await this.load();
      return Object.hasOwn(data, provider) && Object.hasOwn(data[provider]!, key) ? data[provider]![key] : undefined;
    });
  }

  async clearProviderCredentials(provider: string, expectedRevision?: string): Promise<void> {
    return this.withWriteLock(async () => {
      if (expectedRevision !== undefined && await this.revision() !== expectedRevision)
        throw new CredentialConflictError();
      const data = await this.load(true);
      if (Object.hasOwn(data, provider)) {
        delete data[provider];
        await this.save(data);
      }
    });
  }

  async updateCredentials(provider: string, values: Record<string, string | null>): Promise<void> {
    return this.withWriteLock(async () => {
      const data = await this.load(true);
      const entries: Record<string, string> = Object.assign(Object.create(null), Object.hasOwn(data, provider) ? data[provider] : {});
      for (const [key, value] of Object.entries(values)) {
        if (value === null) delete entries[key]; else entries[key] = value;
      }
      if (Object.keys(entries).length) Object.defineProperty(data, provider, { value: entries, configurable: true, writable: true, enumerable: true }); else delete data[provider];
      await this.save(data);
    });
  }

  async listStoredProviders(): Promise<string[]> {
    return this.lifecycle.run(async () => {
      const data = await this.load();
      return Object.keys(data);
    });
  }

  async loadApiKey(provider: string): Promise<string | undefined> {
    return this.loadCredential(provider, "api_key");
  }

  async storeApiKey(provider: string, apiKey: string): Promise<void> {
    await this.storeCredential(provider, "api_key", apiKey);
  }

  getFilePath(): string {
    return this.filePath;
  }

  /** Metadata changes on atomic replacement; credential contents never enter the revision. */
  async revision(): Promise<string> {
    try {
      const info = await stat(this.filePath, { bigint: true });
      return [info.dev, info.ino, info.mtimeNs, info.ctimeNs, info.size].join(":");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.lifecycle.close();
    this.cache = null;
  }

  private withWriteLock<T>(write: () => Promise<T>): Promise<T> {
    return this.lifecycle.run(() => withSettingsFileLock(write, { lockPath: `${this.filePath}.write.lock` }));
  }

  private async load(refresh = false): Promise<CredentialData> {
    if (this.cache && !refresh) return this.cache;
    try {
      await access(this.filePath);
      const raw = await readFile(this.filePath, "utf-8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.values(parsed).some(entries => !entries || typeof entries !== "object" || Array.isArray(entries) || Object.values(entries).some(value => typeof value !== "string"))) throw new Error("Credential file has an invalid format");
      this.cache = parsed as CredentialData;
      return this.cache;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.cache = {};
      return this.cache;
    }
  }

  private async save(data: CredentialData): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      await rename(temporary, this.filePath);
      this.cache = data;
    } catch (error) {
      this.cache = null;
      await rm(temporary, { force: true });
      throw error;
    }
  }
}
