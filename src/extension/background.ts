/**
 * YouTube Subtitle Extension - Background Service Worker
 * 处理扩展的后台任务：消息通信、存储管理、翻译任务
 */

import {
  DEFAULT_TRANSLATION_PREFERENCES,
  getDefaultEnglishSettings,
  getDefaultChineseSettings,
  normalizeTranslationPreferences,
} from './config';
import {
  assertApiConfigUsesRemoteEndpoints,
  isDefaultApiProviderId,
  migrateApiConfig,
} from '../utils/api-config';
import { getApiHostPermissionPattern } from './config-bridge';
import { formatSubtitleFetchLog } from './subtitle-fetch-log';
import {
  BrowserTranslationCoordinator,
  translationSessionAdapter,
  type BrowserOnDemandSessionRecord,
  type ExtensionBilingualSubtitles,
} from './translator';
import type { CancellationSignal } from '../utils/cancellation';
import type { TranslationRunPublication } from './translation-run-gate';
import type {
  SimpleSubtitleEntry,
  SubtitleStyleSettings,
  VideoSubtitleData,
  TranslationPreferences,
  TranslationProgress,
  ApiConfig,
  TranslationVideoInfo,
} from '../types';

// Chrome API 类型声明
declare const chrome: {
  runtime: {
    onInstalled: {
      addListener: (callback: (details: { reason: string }) => void) => void;
    };
    onMessage: {
      addListener: (
        callback: (
          request: ChromeMessage,
          sender: chrome.runtime.MessageSender,
          sendResponse: (response: unknown) => void
        ) => boolean | void
      ) => void;
    };
    onStartup?: {
      addListener: (callback: () => void) => void;
    };
  };
  alarms?: {
    onAlarm: {
      addListener: (callback: (alarm: { name: string }) => void) => void;
    };
    create: (name: string, alarmInfo: { periodInMinutes: number }) => Promise<void> | void;
  };
  tabs: {
    query: (query: { active?: boolean; currentWindow?: boolean }) => Promise<chrome.tabs.Tab[]>;
    sendMessage: (tabId: number, message: unknown) => Promise<void>;
    get: (tabId: number) => Promise<chrome.tabs.Tab>;
  };
  storage: {
    local: {
      get: (keys: string | string[] | null) => Promise<Record<string, unknown>>;
      set: (items: Record<string, unknown>) => Promise<void>;
      remove: (keys: string | string[]) => Promise<void>;
      clear: () => Promise<void>;
    };
  };
  permissions?: {
    contains: (permissions: { origins: string[] }) => Promise<boolean>;
  };
};

declare namespace chrome.runtime {
  interface MessageSender {
    tab?: chrome.tabs.Tab;
  }
}

declare namespace chrome.tabs {
  interface Tab {
    id?: number;
    url?: string;
  }
}

interface ChromeMessage {
  action: string;
  data?: unknown;
  enabled?: boolean;
  settings?: {
    language: 'english' | 'chinese';
    data: Partial<SubtitleStyleSettings>;
  };
  subtitles?: SimpleSubtitleEntry[];
  targetLanguage?: string;
  videoId?: string;
  apiConfig?: Partial<ApiConfig>;
  videoInfo?: TranslationVideoInfo;
  englishSubtitles?: SimpleSubtitleEntry[];
  chineseSubtitles?: SimpleSubtitleEntry[];
  subtitleData?: SimpleSubtitleEntry[];
  source?: string;
  currentTime?: number;
  forceRestart?: boolean;
  preferences?: Partial<TranslationPreferences>;
}

const ON_DEMAND_SESSION_STORAGE_KEY = 'onDemandTranslationSession';
const TRANSLATION_PREFERENCES_STORAGE_KEY = 'translationPreferences';

class SubtitleExtensionBackground {
  private startGeneration = 0;
  private readonly translationCoordinator: BrowserTranslationCoordinator;

  constructor() {
    this.translationCoordinator = new BrowserTranslationCoordinator(
      translationSessionAdapter,
      {
        getProgress: async () => {
          const result = await chrome.storage.local.get(['translationProgress']);
          return (result.translationProgress as TranslationProgress) || null;
        },
        saveProgress: async (progress) => {
          await chrome.storage.local.set({ translationProgress: progress });
        },
        clearProgress: async () => {
          await chrome.storage.local.remove('translationProgress');
        },
        getVideoResult: async (videoId) => {
          const key = this.videoSubtitleKey(videoId);
          const result = await chrome.storage.local.get([key]);
          return (result[key] as VideoSubtitleData) || null;
        },
        saveVideoResult: async (videoId, result) => {
          const key = this.videoSubtitleKey(videoId);
          const stored = await chrome.storage.local.get(null);
          const staleKeys = Object.keys(stored).filter(
            (storedKey) => storedKey.startsWith('videoSubtitles_') && storedKey !== key
          );
          await chrome.storage.local.set({ [key]: result });
          if (staleKeys.length > 0) {
            await chrome.storage.local.remove(staleKeys);
          }
        },
        clearVideoResult: async (videoId) => {
          await chrome.storage.local.remove(this.videoSubtitleKey(videoId));
        },
        getOnDemandSession: async () => {
          const result = await chrome.storage.local.get([ON_DEMAND_SESSION_STORAGE_KEY]);
          return (result[ON_DEMAND_SESSION_STORAGE_KEY] as BrowserOnDemandSessionRecord) || null;
        },
        saveOnDemandSession: async (session) => {
          await chrome.storage.local.set({ [ON_DEMAND_SESSION_STORAGE_KEY]: session });
        },
        clearOnDemandSession: async (sessionId) => {
          if (!sessionId) {
            await chrome.storage.local.remove(ON_DEMAND_SESSION_STORAGE_KEY);
            return;
          }
          const result = await chrome.storage.local.get([ON_DEMAND_SESSION_STORAGE_KEY]);
          const current = result[ON_DEMAND_SESSION_STORAGE_KEY] as BrowserOnDemandSessionRecord | undefined;
          if (!current || current.id === sessionId) {
            await chrome.storage.local.remove(ON_DEMAND_SESSION_STORAGE_KEY);
          }
        },
      },
      {
        clear: async (tabId, event) => {
          await this.notifyContentScript('clearData', {
            ...(event ? { translationRunEvent: event } : {}),
          }, tabId);
        },
        publishPartial: async (tabId, partial, context) => {
          await this.publishTranslationResult('appendBilingualSubtitles', tabId, partial, context);
        },
        publishFinal: async (tabId, result, context) => {
          await this.publishTranslationResult('loadBilingualSubtitles', tabId, result, context);
        },
        notifyOnDemandStopped: async (tabId, videoId) => {
          await this.notifyContentScript('onDemandTranslationStopped', {
            ...(videoId ? { videoId } : {}),
          }, tabId);
        },
      }
    );
    this.init();
  }

  private videoSubtitleKey(videoId: string): string {
    return `videoSubtitles_${videoId}`;
  }

  private async publishTranslationResult(
    action: 'appendBilingualSubtitles' | 'loadBilingualSubtitles',
    tabId: number | undefined,
    result: ExtensionBilingualSubtitles,
    publication: TranslationRunPublication
  ): Promise<void> {
    await this.notifyContentScript(action, {
      englishSubtitles: result.english,
      chineseSubtitles: result.chinese,
      translationRunId: publication.runId,
      videoId: publication.videoId,
    }, tabId, publication.signal);
  }

  init(): void {
    chrome.runtime.onInstalled.addListener((details) => {
      if (details.reason === 'install') {
        this.onInstall();
      } else if (details.reason === 'update') {
        this.onUpdate();
      }
    });

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
      this.handleMessage(request, sender, sendResponse);
      return true;
    });
  }

  onInstall(): void {
    chrome.storage.local.clear().then(() => {
      chrome.storage.local.set({
        subtitleEnabled: false,
        englishSettings: getDefaultEnglishSettings(),
        chineseSettings: getDefaultChineseSettings(),
        [TRANSLATION_PREFERENCES_STORAGE_KEY]: DEFAULT_TRANSLATION_PREFERENCES,
      });
    });
  }

  onUpdate(): void {
    void this.migrateConfigOnUpdate();
  }

  private async migrateConfigOnUpdate(): Promise<void> {
    try {
      const res = await chrome.storage.local.get(['apiConfig', 'englishSettings']);
      const migration = migrateApiConfig((res.apiConfig as Partial<ApiConfig>) || {});
      const english = (res.englishSettings as SubtitleStyleSettings) || {};
      const needsFix = !english.fontFamily || english.fontFamily === 'inherit';
      const updates: Record<string, unknown> = {};

      if (migration.changed) {
        updates.apiConfig = migration.config;
      }

      if (needsFix) {
        updates.englishSettings = {
          ...getDefaultEnglishSettings(),
          ...english,
          fontFamily: '"Noto Serif", Georgia, serif',
        };
      }

      if (Object.keys(updates).length === 0) return;
      await chrome.storage.local.set(updates);

      const fixed = updates.englishSettings as SubtitleStyleSettings | undefined;
      if (fixed) {
        try {
          await this.notifyContentScript('updateSettings', { language: 'english', settings: fixed });
        } catch {
          // 忽略通知错误
        }
      }
    } catch {}
  }

  async handleMessage(
    request: ChromeMessage,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response: unknown) => void
  ): Promise<void> {
    const sourceTabId = sender.tab?.id;
    try {
      switch (request.action) {
        case 'getSubtitleSettings': {
          const settings = await this.getSubtitleSettings();
          sendResponse({ success: true, data: settings });
          break;
        }

        case 'toggleSubtitle':
          await this.toggleSubtitle(request.enabled || false, sourceTabId);
          sendResponse({ success: true });
          break;

        case 'updateSettings':
          if (request.settings) {
            await this.updateSettings(request.settings, sourceTabId);
          }
          sendResponse({ success: true });
          break;

        case 'clearSubtitleData':
          await this.clearSubtitleData(sourceTabId);
          sendResponse({ success: true });
          break;

        case 'setSubtitleEnabled':
          await this.setSubtitleEnabled(request.enabled || false);
          sendResponse({ success: true });
          break;

        case 'logSubtitleFetchSource':
          this.logSubtitleFetchSource(request, sender);
          sendResponse({ success: true });
          break;

        case 'startTranslation':
          void this.startBackgroundTranslation(request, sourceTabId, sendResponse).catch((error) => {
            sendResponse({ success: false, error: (error as Error).message });
          });
          break;

        case 'cancelTranslation':
          this.startGeneration++;
          await this.cancelBackgroundTranslation(request, sourceTabId, sendResponse);
          break;

        case 'getTranslationStatus': {
          let targetLanguage = request.targetLanguage;
          if (!targetLanguage && request.videoId) {
            const stored = await chrome.storage.local.get(['apiConfig']).catch(() => ({}));
            const apiConfig = (stored as Record<string, unknown>).apiConfig as Partial<ApiConfig> | undefined;
            if (apiConfig?.targetLanguage) {
              targetLanguage = apiConfig.targetLanguage;
            }
          }
          const status = await this.translationCoordinator.status({
            videoId: request.videoId,
            targetLanguage,
          });
          sendResponse({
            success: true,
            status,
            progress: status.progress,
          });
          break;
        }

        case 'clearSettledTranslationProgress':
          await this.translationCoordinator.discardSettledProgress();
          sendResponse({ success: true });
          break;

        case 'getTranslationPreferences': {
          const preferences = await this.getTranslationPreferences();
          sendResponse({ success: true, preferences });
          break;
        }

        case 'updateTranslationPreferences': {
          const preferences = await this.updateTranslationPreferences(
            request.preferences || {},
            sourceTabId
          );
          sendResponse({ success: true, preferences });
          break;
        }

        case 'syncPlaybackTime': {
          const synced = request.videoId && typeof request.currentTime === 'number'
            ? await this.translationCoordinator.syncPlaybackTime({
              videoId: request.videoId,
              tabId: sourceTabId,
              currentTime: request.currentTime,
            })
            : false;
          sendResponse({ success: true, synced });
          break;
        }

        case 'checkApiHostPermission': {
          const granted = await this.hasApiHostPermission(request.apiConfig);
          sendResponse({ success: true, granted });
          break;
        }

        default:
          sendResponse({ success: false, error: '未知操作' });
      }
    } catch (error) {
      sendResponse({ success: false, error: (error as Error).message });
    }
  }

  async getSubtitleSettings(): Promise<{
    subtitleEnabled: boolean;
    englishSettings: SubtitleStyleSettings;
    chineseSettings: SubtitleStyleSettings;
  }> {
    const result = await chrome.storage.local.get([
      'subtitleEnabled',
      'englishSettings',
      'chineseSettings',
    ]);
    return {
      subtitleEnabled: (result.subtitleEnabled as boolean) || false,
      englishSettings: (result.englishSettings as SubtitleStyleSettings) || {},
      chineseSettings: (result.chineseSettings as SubtitleStyleSettings) || {},
    };
  }

  logSubtitleFetchSource(request: ChromeMessage, sender: chrome.runtime.MessageSender): void {
    const payload = typeof request.data === 'object' && request.data !== null
        ? request.data as {
          source?: 'transcript-api' | 'transcript-panel' | 'unavailable';
          subtitleCount?: number;
          fallbackReason?: string;
          transcriptApiError?: string;
          panelError?: string;
        }
      : {};
    const pageUrl = sender.tab?.url || 'unknown-url';
    const videoId = request.videoId || 'unknown-video';

    console.info(formatSubtitleFetchLog({
      source: payload.source || 'unavailable',
      subtitleCount: payload.subtitleCount || 0,
      fallbackReason: payload.fallbackReason,
      transcriptApiError: payload.transcriptApiError,
      panelError: payload.panelError,
    }, videoId, pageUrl));
  }

  async toggleSubtitle(enabled: boolean, tabId?: number): Promise<void> {
    await chrome.storage.local.set({ subtitleEnabled: enabled });
    await this.notifyContentScript('toggleSubtitle', { enabled }, tabId);
  }

  async setSubtitleEnabled(enabled: boolean): Promise<void> {
    await chrome.storage.local.set({ subtitleEnabled: enabled });
  }

  async updateSettings(settings: {
    language: 'english' | 'chinese';
    data: Partial<SubtitleStyleSettings>;
  }, tabId?: number): Promise<void> {
    const key = `${settings.language}Settings`;
    const current = await chrome.storage.local.get([key]);
    const updated = { ...((current[key] as SubtitleStyleSettings) || {}), ...settings.data };
    await chrome.storage.local.set({ [key]: updated });
    await this.notifyContentScript('updateSettings', {
      language: settings.language,
      settings: updated,
    }, tabId);
  }

  async clearSubtitleData(tabId?: number): Promise<void> {
    const allData = await chrome.storage.local.get(null);
    const videoSubtitleKeys = Object.keys(allData).filter((key) =>
      key.startsWith('videoSubtitles_')
    );

    if (videoSubtitleKeys.length > 0) {
      await chrome.storage.local.remove(videoSubtitleKeys);
    }

    await this.notifyContentScript('clearData', {}, tabId);
  }

  async notifyContentScript(
    action: string,
    data: Record<string, unknown> = {},
    tabId?: number,
    signal?: CancellationSignal
  ): Promise<void> {
    try {
      if (signal?.aborted) return;

      let targetTabId = tabId;
      if (!targetTabId) {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        targetTabId = tabs[0]?.id;
      }

      if (targetTabId) {
        if (signal?.aborted) return;
        const tab = await chrome.tabs.get(targetTabId).catch(() => null);
        // 自动模式下未点击扩展图标时没有 activeTab 权限，tab.url 可能为 undefined；
        // 仅在明确拿到非 YouTube URL 时跳过，否则直接发消息（content script 仅注入在 YouTube 页面）。
        if (tab && (!tab.url || this.isYouTubePage(tab.url))) {
          if (signal?.aborted) return;
          await chrome.tabs.sendMessage(targetTabId, {
            action,
            ...data,
          });
        }
      }
    } catch {}
  }

  isYouTubePage(url?: string): boolean {
    return !!url && (url.includes('youtube.com/watch') || url.includes('youtu.be/'));
  }

  async startBackgroundTranslation(
    request: ChromeMessage,
    sourceTabId: number | undefined,
    sendResponse: (response: unknown) => void
  ): Promise<void> {
    const generation = ++this.startGeneration;
    const { subtitles, targetLanguage, videoId, apiConfig } = request;

    if (!subtitles || subtitles.length === 0) {
      sendResponse({ success: false, error: '没有字幕数据' });
      return;
    }

    const normalizedApiConfig = apiConfig
      ? (assertApiConfigUsesRemoteEndpoints(apiConfig), migrateApiConfig(apiConfig).config)
      : undefined;

    if (apiConfig) {
      await chrome.storage.local.set({ apiConfig: normalizedApiConfig });
    }

    const targetTabId = sourceTabId || (await chrome.tabs.query({
      active: true,
      currentWindow: true,
    }))[0]?.id;

    if (generation !== this.startGeneration) {
      sendResponse({ success: false, error: '翻译已取消' });
      return;
    }

    const startRequest = {
      subtitles,
      targetLanguage: targetLanguage || 'zh',
      videoId,
      tabId: targetTabId,
      apiConfig: normalizedApiConfig,
      videoInfo: request.videoInfo,
      currentTime: request.currentTime,
      forceRestart: request.forceRestart,
    };
    let responseSent = false;
    const sendStartedResponse = (): void => {
      if (responseSent) return;
      responseSent = true;
      sendResponse({ success: true, message: '翻译已在后台启动' });
    };

    // start 会先将可恢复按需会话写入 storage，再通过回调确认启动响应。
    void this.translationCoordinator.start(startRequest, sendStartedResponse).catch((error) => {
      console.error('后台 Translation session 运行失败:', error);
      if (!responseSent) {
        responseSent = true;
        sendResponse({ success: false, error: (error as Error).message });
      }
    });
  }

  async getTranslationPreferences(): Promise<TranslationPreferences> {
    const result = await chrome.storage.local.get([TRANSLATION_PREFERENCES_STORAGE_KEY]);
    return normalizeTranslationPreferences(
      result[TRANSLATION_PREFERENCES_STORAGE_KEY] as Partial<TranslationPreferences> | undefined
    );
  }

  async updateTranslationPreferences(
    patch: Partial<TranslationPreferences>,
    tabId?: number
  ): Promise<TranslationPreferences> {
    const current = await this.getTranslationPreferences();
    const updated = normalizeTranslationPreferences({ ...current, ...patch });
    await chrome.storage.local.set({ [TRANSLATION_PREFERENCES_STORAGE_KEY]: updated });
    if (current.triggerMode === 'auto' && updated.triggerMode === 'manual') {
      const status = await this.translationCoordinator.status();
      if (status.progress && (status.progress.activeSession || status.progress.isTranslating)) {
        await this.translationCoordinator.cancel({
          videoId: status.progress.videoId,
          tabId,
        });
      }
    }
    await this.notifyContentScript(
      'translationPreferencesUpdated',
      { preferences: updated },
      tabId
    );
    return updated;
  }

  async hasApiHostPermission(apiConfigInput?: Partial<ApiConfig>): Promise<boolean> {
    try {
      const stored = apiConfigInput
        ? apiConfigInput
        : ((await chrome.storage.local.get(['apiConfig'])).apiConfig as Partial<ApiConfig> | undefined);
      const migration = migrateApiConfig(stored || {});
      if (migration.requiresProviderSelection) {
        return false;
      }
      const config = migration.config;
      if (!config.openaiBaseUrl || !config.llmModel) {
        return false;
      }
      if (config.activeProviderId && isDefaultApiProviderId(config.activeProviderId)) {
        return true;
      }
      if (!chrome.permissions?.contains) {
        return false;
      }
      const originPattern = getApiHostPermissionPattern(config.openaiBaseUrl);
      return await chrome.permissions.contains({ origins: [originPattern] });
    } catch {
      return false;
    }
  }

  async cancelBackgroundTranslation(
    request: ChromeMessage,
    sourceTabId: number | undefined,
    sendResponse: (response: unknown) => void
  ): Promise<void> {
    const targetTabId = sourceTabId || (await chrome.tabs.query({
      active: true,
      currentWindow: true,
    }))[0]?.id;
    await this.translationCoordinator.cancel({
      videoId: request.videoId,
      tabId: targetTabId,
    });
    sendResponse({ success: true });
  }
}

// 初始化 background 服务
new SubtitleExtensionBackground();
