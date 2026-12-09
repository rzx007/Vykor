import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { getConfigDir } from "@vykor/host-config";

import bundledCatalog from "./api.json";
import {
  CODEX_DEFAULT_MODEL,
  SPECIAL_PROVIDER_CATALOG,
} from "./special-provider-catalog";

export interface ModelsDevCost {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
}

export interface ModelsDevReasoningOption {
  type?: string;
  values?: Array<string | null>;
  min?: number;
  max?: number;
}

export interface ModelsDevModel {
  id?: string;
  name?: string;
  family?: string;
  release_date?: string;
  attachment?: boolean;
  reasoning?: boolean;
  reasoning_options?: ModelsDevReasoningOption[];
  temperature?: boolean;
  tool_call?: boolean;
  cost?: ModelsDevCost;
  limit?: {
    context?: number;
    input?: number;
    output?: number;
  };
  modalities?: {
    input?: string[];
    output?: string[];
  };
  status?: "alpha" | "beta" | "deprecated";
}

export interface ModelsDevProvider {
  id?: string;
  name?: string;
  env?: string[];
  api?: string;
  npm?: string;
  models?: Record<string, ModelsDevModel>;
}

export type ModelsDevCatalog = Record<string, ModelsDevProvider>;

const DEFAULT_MODELS_URL = "https://models.dev/api.json";

export { CODEX_DEFAULT_MODEL };

const BUNDLED_FALLBACK_CATALOG = bundledCatalog as ModelsDevCatalog;

function modelsCachePath(): string {
  return join(getConfigDir(), "cache", "models-dev.json");
}

function modelsUrl(): string {
  return process.env.VYKOR_MODELS_URL?.trim() || DEFAULT_MODELS_URL;
}

function configuredCatalogPath(): string | undefined {
  return process.env.VYKOR_MODELS_PATH?.trim() || undefined;
}

async function readJsonFile(
  path: string,
): Promise<ModelsDevCatalog | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as ModelsDevCatalog;
  } catch {
    return undefined;
  }
}

function isUsableCatalog(
  value: ModelsDevCatalog | undefined,
): value is ModelsDevCatalog {
  return !!value && Object.keys(value).length > 0;
}

function withSpecialProviders(catalog: ModelsDevCatalog): ModelsDevCatalog {
  return { ...catalog, ...SPECIAL_PROVIDER_CATALOG };
}

export class ModelCatalogService {
  private loaded: ModelsDevCatalog | undefined;
  private pending: {
    local: ReturnType<ModelCatalogService["readLocal"]>;
    latest: Promise<ModelsDevCatalog>;
  } | undefined;

  async load(options: { refresh?: boolean; preferLocal?: boolean } = {}): Promise<ModelsDevCatalog> {
    const preferLocal = options.preferLocal && !options.refresh;
    if (this.loaded && !options.refresh && (!this.pending || preferLocal)) return this.loaded;
    if (!this.pending) {
      const local = this.readLocal();
      const latest = local
        .then(({ catalog, online }) => online ? this.loadRemote(this.loaded ?? catalog) : catalog)
        .then(catalog => this.loaded = catalog)
        .finally(() => { this.pending = undefined; });
      this.pending = { local, latest };
    }
    return preferLocal ? (await this.pending.local).catalog : this.pending.latest;
  }

  private async readLocal(): Promise<{ catalog: ModelsDevCatalog; online: boolean }> {
    const configuredPath = configuredCatalogPath();
    if (configuredPath) {
      const configured = await readJsonFile(configuredPath);
      if (isUsableCatalog(configured)) {
        return { catalog: withSpecialProviders(configured), online: false };
      }
    }

    if (process.env.VYKOR_DISABLE_MODELS_FETCH) {
      return { catalog: withSpecialProviders(BUNDLED_FALLBACK_CATALOG), online: false };
    }

    const cached = await readJsonFile(modelsCachePath());
    return {
      catalog: withSpecialProviders(isUsableCatalog(cached) ? cached : BUNDLED_FALLBACK_CATALOG),
      online: true,
    };
  }

  private async loadRemote(fallback: ModelsDevCatalog): Promise<ModelsDevCatalog> {
    try {
      const response = await fetch(modelsUrl(), {
        headers: { "User-Agent": "vykor/models-catalog" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok)
        throw new Error(`Models.dev request failed: ${response.status}`);
      const text = await response.text();
      const parsed = JSON.parse(text) as ModelsDevCatalog;
      if (!isUsableCatalog(parsed))
        throw new Error("Models.dev returned an empty catalog");
      await mkdir(dirname(modelsCachePath()), { recursive: true });
      await writeFile(
        modelsCachePath(),
        JSON.stringify(parsed, null, 2) + "\n",
        "utf-8",
      );
      return withSpecialProviders(parsed);
    } catch {
      return fallback;
    }
  }
}

const catalogServices = new Map<string, ModelCatalogService>();

export function createModelCatalogService(): ModelCatalogService {
  const key = JSON.stringify([
    getConfigDir(), configuredCatalogPath(), modelsUrl(), !!process.env.VYKOR_DISABLE_MODELS_FETCH,
  ]);
  let service = catalogServices.get(key);
  if (!service) {
    service = new ModelCatalogService();
    catalogServices.set(key, service);
  }
  return service;
}
