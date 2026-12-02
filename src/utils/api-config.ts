import type {
  ApiConfig,
  ApiProviderConfig,
  ApiProviderType,
} from '../types/index.js';
import { DEFAULT_CONCURRENCY, normalizeConcurrency } from './concurrency.js';
import {
  getApiEndpointValidationError,
  isRemoteApiBaseUrl,
} from './api-url.js';

export const API_CONFIG_SCHEMA_VERSION = 7;
export const API_CONFIG_MIGRATION_NOTICE = '请选择 API 供应商并填写兼容的 API 地址和模型。';
export const MAX_API_CONCURRENCY = 2500;
const PROVIDER_SELECTION_SCHEMA_VERSION = 4;
const LEGACY_OPENCODE_REMOVAL_SCHEMA_VERSION = 6;
const PREVIOUS_DEFAULT_CONCURRENCY = 3;

export const MODEL_CONCURRENCY_LIMITS: Record<string, number> = {
  'deepseek-v4-flash': MAX_API_CONCURRENCY,
  'deepseek-v4-pro': 500,
};

export const DEFAULT_API_PROVIDERS: ApiProviderConfig[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    providerType: 'openai',
    openaiBaseUrl: 'https://api.openai.com',
    openaiApiKey: '',
    llmModel: '',
    threadNum: DEFAULT_CONCURRENCY,
    disableThinking: true,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    providerType: 'openrouter',
    openaiBaseUrl: 'https://openrouter.ai/api/v1',
    openaiApiKey: '',
    llmModel: '',
    threadNum: DEFAULT_CONCURRENCY,
    disableThinking: true,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    providerType: 'deepseek',
    openaiBaseUrl: 'https://api.deepseek.com',
    openaiApiKey: '',
    llmModel: '',
    threadNum: DEFAULT_CONCURRENCY,
    disableThinking: true,
  },
];

export const DEFAULT_API_PROVIDER_IDS = DEFAULT_API_PROVIDERS.map(provider => provider.id);

export function isDefaultApiProviderId(providerId = ''): boolean {
  return DEFAULT_API_PROVIDER_IDS.includes(providerId);
}

export function getModelConcurrencyLimit(model = ''): number | undefined {
  return MODEL_CONCURRENCY_LIMITS[model.trim().toLowerCase()];
}

function getUrlParts(baseUrl = ''): { hostname: string; pathParts: Set<string> } {
  try {
    const parsed = new URL(baseUrl);
    return {
      hostname: parsed.hostname.toLowerCase(),
      pathParts: new Set(
        parsed.pathname
          .split('/')
          .map(part => part.trim().toLowerCase())
          .filter(Boolean)
      ),
    };
  } catch {
    return {
      hostname: '',
      pathParts: new Set(
        baseUrl
          .toLowerCase()
          .split(/[/?#]+/)
          .map(part => part.trim())
          .filter(Boolean)
      ),
    };
  }
}

function isExactOrSubdomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function inferProviderType(baseUrl = ''): ApiProviderType {
  const { hostname, pathParts } = getUrlParts(baseUrl);
  if (isExactOrSubdomain(hostname, 'openrouter.ai') || pathParts.has('openrouter')) return 'openrouter';
  if (isExactOrSubdomain(hostname, 'opencode.ai')) return 'opencode';
  if (isExactOrSubdomain(hostname, 'deepseek.com')) return 'deepseek';
  if (hostname === 'api.openai.com') return 'openai';
  return 'custom';
}

function normalizeThreadNum(value: unknown, model = ''): number {
  return normalizeConcurrency(value, getModelConcurrencyLimit(model));
}

function normalizeProvider(provider: ApiProviderConfig): ApiProviderConfig {
  const openaiBaseUrl = typeof provider.openaiBaseUrl === 'string' ? provider.openaiBaseUrl : '';
  const isDefault = isDefaultApiProviderId(provider.id);
  return {
    id: provider.id,
    name: provider.name || '未命名供应商',
    // 非内置项始终按当前 URL 动态推断，避免修改 URL 后残留旧 providerType（如 opencode）导致发错请求头。
    providerType: isDefault
      ? (provider.providerType || inferProviderType(openaiBaseUrl))
      : inferProviderType(openaiBaseUrl),
    openaiBaseUrl,
    openaiApiKey: provider.openaiApiKey || '',
    llmModel: provider.llmModel || '',
    threadNum: normalizeThreadNum(provider.threadNum, provider.llmModel),
    disableThinking: true,
  };
}

function cloneDefaultProviders(): ApiProviderConfig[] {
  return DEFAULT_API_PROVIDERS.map(provider => ({ ...provider }));
}

function mergeDefaultProviders(configuredProviders: ApiProviderConfig[]): ApiProviderConfig[] {
  const configuredById = new Map(configuredProviders.map(provider => [provider.id, provider]));
  // 内置供应商的身份和地址是产品定义的一部分；模型由用户在固定供应商下自行填写。
  const defaultProviders = DEFAULT_API_PROVIDERS.map(defaultProvider => ({
    ...defaultProvider,
    openaiApiKey: configuredById.get(defaultProvider.id)?.openaiApiKey || '',
    llmModel: configuredById.get(defaultProvider.id)?.llmModel || defaultProvider.llmModel,
    threadNum: configuredById.get(defaultProvider.id)?.threadNum ?? defaultProvider.threadNum,
  }));
  const customProviders = configuredProviders.filter(
    provider => !isDefaultApiProviderId(provider.id)
  );

  return [...defaultProviders, ...customProviders];
}

function isUneditedCompatiblePlaceholder(provider: ApiProviderConfig): boolean {
  const name = (provider.name || '').trim();
  return provider.id === 'openai-compatible'
    && (!name || name === 'OpenAI 兼容')
    && !provider.openaiBaseUrl.trim()
    && !provider.openaiApiKey.trim()
    && !provider.llmModel.trim();
}

function ensureUniqueProviders(providers: ApiProviderConfig[]): ApiProviderConfig[] {
  const result: ApiProviderConfig[] = [];
  const seen = new Set<string>();

  for (const provider of providers) {
    const key = `id:${provider.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(provider);
  }

  return result;
}

export interface ApiConfigMigration {
  config: ApiConfig;
  removedProviderIds: string[];
  requiresProviderSelection: boolean;
  changed: boolean;
}

export function migrateApiConfig(
  apiConfig: Partial<ApiConfig> | null | undefined
): ApiConfigMigration {
  const schemaVersion = apiConfig?.schemaVersion ?? 0;
  const clearLegacyDefaultModels = schemaVersion < PROVIDER_SELECTION_SCHEMA_VERSION;
  const migratePreviousDefaultConcurrency =
    schemaVersion === PROVIDER_SELECTION_SCHEMA_VERSION;
  const migrateLegacyOpenCodeDefault = schemaVersion < LEGACY_OPENCODE_REMOVAL_SCHEMA_VERSION;
  const migrateEmptyCompatiblePlaceholder = schemaVersion < API_CONFIG_SCHEMA_VERSION;
  const configuredProviders: ApiProviderConfig[] = (Array.isArray(apiConfig?.providers)
    ? apiConfig.providers
      .filter((provider): provider is ApiProviderConfig => Boolean(provider?.id))
      .map(normalizeProvider)
    : []).flatMap(provider => {
      // 升级移除未使用的旧内置 OpenCode Go 占位项（锁定在 schema < 6，避免误伤 v6 后的编辑）。
      if (
        migrateLegacyOpenCodeDefault
        && provider.id === 'opencode'
        && !provider.openaiApiKey.trim()
      ) {
        return [];
      }

      // 升级移除 v6 遗留的未编辑空壳 openai-compatible 占位项；用户填过任意字段则保留。
      if (migrateEmptyCompatiblePlaceholder && isUneditedCompatiblePlaceholder(provider)) {
        return [];
      }

      if (clearLegacyDefaultModels && isDefaultApiProviderId(provider.id)) {
        return [{
          ...provider,
          llmModel: '',
          threadNum: DEFAULT_API_PROVIDERS.find(defaultProvider => defaultProvider.id === provider.id)?.threadNum
            ?? DEFAULT_CONCURRENCY,
        }];
      }

      if (
        migratePreviousDefaultConcurrency &&
        provider.threadNum === PREVIOUS_DEFAULT_CONCURRENCY
      ) {
        return [{
          ...provider,
          threadNum: DEFAULT_CONCURRENCY,
        }];
      }

      return [provider];
    });

  const supportedProviders = configuredProviders.filter(provider =>
    !provider.openaiBaseUrl || isRemoteApiBaseUrl(provider.openaiBaseUrl)
  );
  const removedProviderIds = configuredProviders
    .filter(provider => !supportedProviders.includes(provider))
    .map(provider => provider.id);

  const configuredActiveProvider = apiConfig?.activeProviderId
    ? configuredProviders.find(provider => provider.id === apiConfig.activeProviderId)
    : configuredProviders.length === 1
      ? configuredProviders[0]
      : undefined;
  const activeProviderWasRemoved = Boolean(
    configuredActiveProvider && !supportedProviders.some(
      provider => provider.id === configuredActiveProvider.id
    )
  );
  const legacyEndpointWasRemoved = configuredProviders.length === 0
    && typeof apiConfig?.openaiBaseUrl === 'string'
    && apiConfig.openaiBaseUrl.trim().length > 0
    && !isRemoteApiBaseUrl(apiConfig.openaiBaseUrl);
  const providers = mergeDefaultProviders(
    ensureUniqueProviders(
      supportedProviders.length > 0 ? supportedProviders : cloneDefaultProviders()
    )
  );

  const isLegacyImplicitDefaultSelection = schemaVersion < PROVIDER_SELECTION_SCHEMA_VERSION
    && apiConfig?.activeProviderId === 'openai'
    && configuredProviders.length > 0
    && configuredProviders.every(provider => isDefaultApiProviderId(provider.id))
    && configuredProviders.every(provider => !provider.openaiApiKey);
  const hasActiveProvider = Boolean(
    apiConfig?.activeProviderId
    && providers.some(provider => provider.id === apiConfig.activeProviderId)
    && !isLegacyImplicitDefaultSelection
  );
  const requiresProviderSelection = Boolean(
    apiConfig?.requiresProviderSelection
    || activeProviderWasRemoved
    || legacyEndpointWasRemoved
    || !hasActiveProvider
  );
  const activeProviderId = hasActiveProvider ? apiConfig!.activeProviderId : undefined;
  const activeProvider = activeProviderId
    ? providers.find(provider => provider.id === activeProviderId)
    : undefined;

  const config: ApiConfig = {
    schemaVersion: API_CONFIG_SCHEMA_VERSION,
    activeProviderId,
    requiresProviderSelection,
    providers,
    openaiBaseUrl: activeProvider?.openaiBaseUrl || '',
    openaiApiKey: activeProvider?.openaiApiKey || '',
    llmModel: activeProvider?.llmModel || '',
    providerType: activeProvider?.providerType,
    targetLanguage: apiConfig?.targetLanguage || 'zh',
    threadNum: normalizeThreadNum(activeProvider?.threadNum, activeProvider?.llmModel),
    disableThinking: true,
  };

  return {
    config,
    removedProviderIds,
    requiresProviderSelection,
    changed: apiConfig?.schemaVersion !== API_CONFIG_SCHEMA_VERSION
      || removedProviderIds.length > 0
      || apiConfig?.requiresProviderSelection !== requiresProviderSelection,
  };
}

export function normalizeApiConfig(apiConfig: Partial<ApiConfig> | null | undefined): ApiConfig {
  return migrateApiConfig(apiConfig).config;
}

/** 校验最终会使用的 provider，并保留其他尚未激活的兼容配置。 */
export function assertApiConfigUsesRemoteEndpoints(
  apiConfig: Partial<ApiConfig> | null | undefined
): void {
  const rawActiveProvider = Array.isArray(apiConfig?.providers) && apiConfig?.activeProviderId
    ? apiConfig.providers.find(provider => provider.id === apiConfig.activeProviderId)
    : undefined;
  const rawModel = typeof rawActiveProvider?.llmModel === 'string'
    ? rawActiveProvider.llmModel.trim()
    : '';
  if (rawActiveProvider
    && !isDefaultApiProviderId(rawActiveProvider.id)
    && !rawModel) {
    throw new Error('翻译模型未配置');
  }

  const rawBaseUrl = typeof rawActiveProvider?.openaiBaseUrl === 'string'
    ? rawActiveProvider.openaiBaseUrl.trim()
    : '';
  if (rawActiveProvider
    && !isDefaultApiProviderId(rawActiveProvider.id)
    && rawBaseUrl) {
    const rawEndpointError = getApiEndpointValidationError(rawBaseUrl);
    if (rawEndpointError) throw new Error(rawEndpointError);
  }

  const normalized = normalizeApiConfig(apiConfig);
  if (normalized.requiresProviderSelection || !normalized.activeProviderId) {
    throw new Error(API_CONFIG_MIGRATION_NOTICE);
  }

  const activeProvider = normalized.providers?.find(
    provider => provider.id === normalized.activeProviderId
  );
  if (!activeProvider) throw new Error(API_CONFIG_MIGRATION_NOTICE);

  if (!activeProvider.llmModel.trim()) {
    throw new Error('翻译模型未配置');
  }

  if (!isDefaultApiProviderId(activeProvider.id)
    && !activeProvider.openaiBaseUrl.trim()) {
    throw new Error('自定义模型必须填写 API Base URL 和翻译模型');
  }

  const error = getApiEndpointValidationError(activeProvider.openaiBaseUrl);

  if (error) throw new Error(error);
}
