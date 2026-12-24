import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { AGENT_MODEL_CUSTOM_PROVIDER } from "../../core/agent-model-config";
import type { ScannedAgentModelImports } from "../../core/agent-model-imports";
import { probePoolAccountQuotas, type PoolQuotaProbeTarget } from "../../core/pool-account-quota";
import type { GatewaySnapshot } from "../../shared/ipc/model-gateway";
import type { SavedProvider } from "../../shared/ipc/providers";
import type { PoolAccountQuotaSnapshot } from "../../shared/ipc/quota";

export interface PoolQuotaCollectorDependencies {
  userDataPath?: string;
  getGatewaySnapshot: () => Promise<GatewaySnapshot | null>;
  getGatewayApiKey: (providerId: string) => Promise<string>;
  listSavedProviders: () => Promise<SavedProvider[]>;
  readSavedProvider: (id: string) => Promise<SavedProvider>;
  scanModelImports: () => Promise<ScannedAgentModelImports>;
  fetchImpl?: typeof fetch;
}

let cachedKeySalt: string | null = null;

export async function resolvePersistedKeySalt(userDataPath?: string): Promise<string> {
  if (cachedKeySalt) return cachedKeySalt;
  if (!userDataPath) {
    cachedKeySalt = randomBytes(24).toString("hex");
    return cachedKeySalt;
  }
  const saltPath = path.join(userDataPath, "pool-key-salt.txt");
  try {
    const existing = (await readFile(saltPath, "utf8")).trim();
    if (existing.length >= 32) {
      cachedKeySalt = existing;
      return existing;
    }
  } catch {
    // Generate once on first run.
  }
  const created = randomBytes(24).toString("hex");
  cachedKeySalt = created;
  await mkdir(userDataPath, { recursive: true }).catch(() => undefined);
  await writeFile(saltPath, `${created}\n`, { encoding: "utf8", mode: 0o600 }).catch(() => undefined);
  return created;
}

export function hashAccountKey(salt: string, apiKey: string): string {
  const normalized = apiKey.trim();
  if (!normalized) return "";
  return createHash("sha256").update(salt).update("\0").update(normalized).digest("hex").slice(0, 16);
}

export async function collectAndProbePoolQuotas(
  deps: PoolQuotaCollectorDependencies,
  options: {
    force?: boolean;
    previousSnapshot?: PoolAccountQuotaSnapshot | null;
    onProgress?: (snapshot: PoolAccountQuotaSnapshot) => void;
  } = {},
): Promise<PoolAccountQuotaSnapshot> {
  const targets: PoolQuotaProbeTarget[] = [];

  const [salt, gatewaySnapshot, savedList, scannedImports] = await Promise.all([
    resolvePersistedKeySalt(deps.userDataPath),
    deps.getGatewaySnapshot().catch(() => null),
    deps.listSavedProviders().catch(() => [] as SavedProvider[]),
    deps.scanModelImports().catch(() => ({ imports: [], problems: [] }) as ScannedAgentModelImports),
  ]);

  if (gatewaySnapshot) {
    for (const provider of gatewaySnapshot.config.providers) {
      if (!provider.enabled) continue;
      const apiKey = await deps.getGatewayApiKey(provider.id).catch(() => "");
      if (!apiKey) continue;
      targets.push({
        key: `gateway:${provider.id}`,
        lookupKey: `gw:${provider.name.toLowerCase()}::${provider.baseUrl.toLowerCase()}`,
        accountKeyId: hashAccountKey(salt, apiKey),
        name: provider.name,
        baseUrl: provider.baseUrl,
        apiKey,
      });
    }
  }

  for (const item of savedList) {
    const hydrated = await deps.readSavedProvider(item.id).catch(() => null);
    const apiKey = hydrated?.config.customApiKey?.trim() ?? "";
    const baseUrl = hydrated?.config.customBaseUrl?.trim() ?? "";
    if (!apiKey || !baseUrl) continue;
    targets.push({
      key: `saved:${item.id}`,
      lookupKey: `gw:${item.name.toLowerCase()}::${baseUrl.toLowerCase()}`,
      accountKeyId: hashAccountKey(salt, apiKey),
      name: item.name,
      baseUrl,
      apiKey,
    });
  }

  for (const imp of scannedImports.imports) {
    const firstConfig = imp.service.choices[0]?.config;
    const provider = firstConfig?.provider && firstConfig.provider !== AGENT_MODEL_CUSTOM_PROVIDER
      ? firstConfig.provider
      : undefined;
    const rawUrls = imp.rawBaseUrls ?? [];
    const fallbackOrigin = imp.origin ?? (imp.service.host ? `https://${imp.service.host}` : "");
    const primaryUrl = rawUrls[0] || firstConfig?.baseUrl || fallbackOrigin;
    const extraUrls = [...rawUrls, fallbackOrigin].filter((u) => u && u !== primaryUrl);
    targets.push({
      key: `import:${imp.service.id}`,
      lookupKey: `imp:${imp.service.name.toLowerCase()}::${imp.service.host.toLowerCase()}`,
      accountKeyId: hashAccountKey(salt, imp.apiKey),
      name: imp.service.name,
      ...(provider ? { provider } : {}),
      baseUrl: primaryUrl,
      ...(extraUrls.length > 0 ? { extraBaseUrls: extraUrls } : {}),
      apiKey: imp.apiKey,
      ...(imp.ccSwitchUsage ? { ccSwitchUsage: imp.ccSwitchUsage } : {}),
      ...(imp.localLastUsedAt ? { localLastUsedAt: imp.localLastUsedAt } : {}),
      ...(imp.activeSources && imp.activeSources.length > 0 ? { activeSources: imp.activeSources } : {}),
    });
  }

  return probePoolAccountQuotas(targets, {
    fetchImpl: deps.fetchImpl,
    force: options.force,
    previousSnapshot: options.previousSnapshot,
    onProgress: options.onProgress,
  });
}
