/**
 * YouTube Subtitle Extension - Content Script
 * 在 YouTube 页面上叠加字幕的核心逻辑
 */

import {
  getDefaultEnglishSettings,
  getDefaultChineseSettings,
  getDefaultConfig,
  normalizeTranslationPreferences,
} from './config';
import { migrateApiConfig } from '../utils/api-config';
import { getVideoInfo } from './transcript-core';
import { acquireYouTubeSubtitles, detectYouTubeVideoLanguage } from './youtube-subtitle-fetch';
import { EnglishSubtitleRequiredError } from '../core/subtitle-acquisition';
import type {
  ApiConfig,
  SimpleSubtitleEntry,
  SubtitleStyleSettings,
  TranslationPreferences,
  TranslationProgress,
  VideoSubtitleData,
} from '../types';
import {
  isTranslationPublicationForVideo,
  TranslationRunGate,
  type TranslationRunEvent,
} from './translation-run-gate';

// Keep a leading dot attached to a word or number, e.g. .NET or .5.
const LEADING_SUBTITLE_PUNCTUATION = /^(?:[\s,!?;:…。，！？；：、]|\.{2,}|\.(?![\p{L}\p{N}]))+/u;
const PLAYBACK_SYNC_INTERVAL_MS = 2000;
const PLAYBACK_SYNC_JUMP_SECONDS = 5;
const AUTO_DETECT_MAX_ATTEMPTS = 3;
const AUTO_DETECT_RETRY_DELAY_MS = 500;
const AUTO_ACQUIRE_MAX_ATTEMPTS = 3;
const AUTO_ACQUIRE_RETRY_DELAY_MS = 600;

// Chrome API 类型声明
declare const chrome: {
  runtime: {
    id?: string;
    sendMessage: (message: unknown) => Promise<{ success: boolean;[key: string]: unknown }>;
    onMessage: {
      addListener: (
        callback: (
          request: ChromeMessage,
          sender: unknown,
          sendResponse: (response: unknown) => void
        ) => boolean | void
      ) => void;
    };
  };
  storage: {
    local: {
      get: (keys: string | string[]) => Promise<Record<string, unknown>>;
      remove: (keys: string | string[]) => Promise<void>;
    };
  };
};

interface ChromeMessage {
  action: string;
  enabled?: boolean;
  englishSubtitles?: SimpleSubtitleEntry[];
  chineseSubtitles?: SimpleSubtitleEntry[];
  language?: 'english' | 'chinese';
  settings?: Partial<SubtitleStyleSettings>;
  videoId?: string;
  translationRunId?: string;
  translationRunEvent?: TranslationRunEvent;
  preferences?: Partial<TranslationPreferences>;
}

interface OverlayTranslationStatus {
  isTranslating?: boolean;
  progress?: TranslationProgress | null;
  cachedResult?: VideoSubtitleData | null;
}

function mergeSortedSubtitles(
  existing: SimpleSubtitleEntry[],
  incoming: SimpleSubtitleEntry[]
): SimpleSubtitleEntry[] {
  const merged = [...existing, ...incoming];
  merged.sort((a, b) => a.startTime - b.startTime);
  const seen = new Set<string>();
  const deduplicated: SimpleSubtitleEntry[] = [];
  for (const entry of merged) {
    const key = `${entry.startTime}\u0000${entry.endTime}\u0000${entry.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduplicated.push(entry);
  }
  return deduplicated;
}

export class YouTubeSubtitleOverlay {
  private englishSubtitles: SimpleSubtitleEntry[] = [];
  private chineseSubtitles: SimpleSubtitleEntry[] = [];
  private currentVideo: HTMLVideoElement | null = null;
  private overlayElement: HTMLElement | null = null;
  private englishElement: HTMLElement | null = null;
  private chineseElement: HTMLElement | null = null;
  private isMiniPlayer = false;
  private isEnabled = false;
  private readonly translationRunGate = new TranslationRunGate();

  private currentVideoId: string | null = null;
  private onDemandActiveVideoId: string | null = null;
  private lastPlaybackSyncAt = 0;
  private lastSyncedPlaybackTime = -1;
  private autoAttemptedVideoIds = new Set<string>();
  private manuallyStoppedVideoIds = new Set<string>();
  private autoStartGeneration = 0;
  private lastAutoSkipReason:
    | 'non-english'
    | 'no-english-track'
    | 'no-api'
    | 'no-permission'
    | 'paused'
    | 'fetch-failed'
    | null = null;

  private englishSettings: SubtitleStyleSettings;
  private chineseSettings: SubtitleStyleSettings;

  private enableDPRCompensation: boolean;
  private dprCompensationFactor: number;

  private videoListeners: AbortController | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private scrollListener: (() => void) | null = null;
  private fullscreenListener: (() => void) | null = null;
  private resizeWindowListener: (() => void) | null = null;
  private youtubeStateObserver: MutationObserver | null = null;
  private urlChangeObserver: MutationObserver | null = null;
  private spaNavigationListener: (() => void) | null = null;
  private subtitleSyncVideo: HTMLVideoElement | null = null;
  private subtitleVideoFrameRequestId: number | null = null;
  private subtitleAnimationFrameId: number | null = null;

  constructor() {
    this.englishSettings = getDefaultEnglishSettings();
    this.chineseSettings = getDefaultChineseSettings();

    const config = getDefaultConfig();
    this.enableDPRCompensation = config.dpr.enabled;
    this.dprCompensationFactor = this.calculateDPRCompensation(config.dpr.compensationFactor);

    this.init();
  }

  private calculateDPRCompensation(compensationFactor: number): number {
    const dpr = window.devicePixelRatio || 1;
    if (dpr <= 1) return 1.0;
    return 1 + (dpr - 1) * compensationFactor;
  }

  private init(): void {
    this.createOverlayElement();
    void this.discardSettledTranslationProgress();
    this.observeVideoChanges();
    this.loadSubtitleData();
    this.bindMessageListener();
    this.bindWindowMessageListener();
  }

  private async discardSettledTranslationProgress(): Promise<void> {
    try {
      if (!chrome.runtime?.id) return;
      await chrome.runtime.sendMessage({ action: 'clearSettledTranslationProgress' });
    } catch {}
  }

  private async startTranslationFromPage(): Promise<void> {
    try {
      // 检查扩展上下文是否有效
      if (!chrome.runtime?.id) {
        this.showErrorNotification('扩展已重新加载，请刷新页面后再试');
        return;
      }

      // 获取视频ID
      const videoId = this.getVideoId();
      if (!videoId) {
        this.showErrorNotification('无法获取视频ID');
        return;
      }

      const statusResponse = await chrome.runtime.sendMessage({
        action: 'getTranslationStatus',
        videoId,
      });
      const status = statusResponse.status as OverlayTranslationStatus | undefined;
      if (status?.isTranslating) {
        return;
      }

      // 获取字幕
      const subtitles = await this.fetchYouTubeOfficialSubtitles();
      if (!subtitles || subtitles.length === 0) {
        this.showErrorNotification('无法获取字幕');
        return;
      }

      // 获取完整的视频信息（包括说明和 AI 摘要）
      const videoInfo = getVideoInfo();

      const result = await chrome.storage.local.get(['apiConfig']);
      const apiConfig = result.apiConfig || {};
      const targetLanguage = (apiConfig as { targetLanguage?: string }).targetLanguage || 'zh';

      this.manuallyStoppedVideoIds?.delete(videoId);
      this.lastAutoSkipReason = null;
      const response = await chrome.runtime.sendMessage({
        action: 'startTranslation',
        subtitles,
        targetLanguage,
        videoId,
        apiConfig,
        videoInfo,  // 传递完整的视频信息
        currentTime: this.currentVideo?.currentTime || 0,
        forceRestart: true,
      });
      if (!response.success) {
        throw new Error(String(response.error || '启动翻译失败'));
      }
    } catch (error) {
      // 检查是否是扩展上下文失效错误
      if (error instanceof Error && error.message.includes('Extension context invalidated')) {
        this.showErrorNotification('扩展已重新加载，请刷新页面后再试');
      } else if (error instanceof Error && error.message) {
        this.showErrorNotification(error.message);
      }
    }
  }

  private bindMessageListener(): void {
    chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
      switch (request.action) {
        case 'toggleSubtitle':
          this.toggleSubtitle(request.enabled || false);
          break;
        case 'loadBilingualSubtitles':
          if (!isTranslationPublicationForVideo(request.videoId, this.getVideoId())) break;
          if (!this.translationRunGate.accepts(request.translationRunId)) break;
          this.onDemandActiveVideoId = null;
          this.loadBilingualSubtitles(
            request.englishSubtitles || [],
            request.chineseSubtitles || []
          );
          break;
        case 'appendBilingualSubtitles':
          if (!isTranslationPublicationForVideo(request.videoId, this.getVideoId())) break;
          if (!this.translationRunGate.accepts(request.translationRunId)) break;
          this.onDemandActiveVideoId = request.videoId || this.getVideoId();
          this.loadBilingualSubtitles(
            request.englishSubtitles || [],
            request.chineseSubtitles || [],
            true
          );
          break;
        case 'clearData':
          if (request.translationRunEvent) {
            if (this.translationRunGate.apply(request.translationRunEvent)) {
              if (request.translationRunEvent.type === 'activate') {
                const activeVideoId = this.getVideoId();
                this.onDemandActiveVideoId = activeVideoId;
                this.lastSyncedPlaybackTime = -1;
                if (activeVideoId) {
                  this.manuallyStoppedVideoIds?.delete(activeVideoId);
                }
                this.lastAutoSkipReason = null;
                if (this.onDemandActiveVideoId && !this.currentVideo) {
                  const video = document.querySelector('video');
                  if (video) {
                    this.currentVideo = video;
                    this.setupVideoListeners();
                    this.insertOverlayToPage();
                  }
                }
              } else {
                this.onDemandActiveVideoId = null;
              }
              this.clearSubtitleData();
            }
          } else if (!request.translationRunId) {
            this.onDemandActiveVideoId = null;
            this.translationRunGate.apply({ type: 'reset' });
            this.clearSubtitleData();
          }
          break;
        case 'onDemandTranslationStopped': {
          const stoppedVideoId = request.videoId || this.getVideoId();
          if (!stoppedVideoId || stoppedVideoId === this.onDemandActiveVideoId) {
            this.onDemandActiveVideoId = null;
          }
          if (stoppedVideoId) {
            this.manuallyStoppedVideoIds?.add(stoppedVideoId);
            this.lastAutoSkipReason = 'paused';
          }
          break;
        }
        case 'translationPreferencesUpdated': {
          const updated = normalizeTranslationPreferences(request.preferences);
          const videoId = this.getVideoId();
          if (updated.triggerMode === 'auto' && videoId) {
            this.manuallyStoppedVideoIds?.delete(videoId);
            this.autoAttemptedVideoIds?.delete(videoId);
            this.lastAutoSkipReason = null;
            void this.maybeAutoStartTranslation(videoId, undefined, updated);
          } else if (updated.triggerMode === 'manual') {
            this.lastAutoSkipReason = null;
          }
          break;
        }
        case 'updateSettings':
          if (request.language && request.settings) {
            this.updateLanguageSettings(request.language, request.settings);
          }
          break;
        case 'getVideoInfo': {
          const videoId = this.getVideoId();
          const subtitleLoaded =
            this.englishSubtitles.length > 0 || this.chineseSubtitles.length > 0;
          const videoInfo = getVideoInfo();
          const autoSkipReason = videoId && this.manuallyStoppedVideoIds?.has(videoId)
            ? 'paused'
            : this.lastAutoSkipReason;
          sendResponse({
            videoId,
            subtitleLoaded,
            title: videoInfo.ytTitle,
            description: videoInfo.description,
            aiSummary: videoInfo.aiSummary,
            currentTime: this.currentVideo?.currentTime || 0,
            autoSkipReason,
          });
          break;
        }
        case 'getSubtitleStatus': {
          const currentVideoId = this.getVideoId();
          const englishCount = this.englishSubtitles.length;
          const chineseCount = this.chineseSubtitles.length;
          const hasSubtitles = englishCount > 0 || chineseCount > 0;

          sendResponse({
            videoId: currentVideoId,
            hasSubtitles,
            englishCount,
            chineseCount,
            subtitleEnabled: this.isEnabled,
          });
          break;
        }
        case 'getYouTubeSubtitles':
          this.fetchYouTubeOfficialSubtitles()
            .then((subtitles) => {
              sendResponse({ success: true, subtitles });
            })
            .catch((error) => {
              sendResponse({ success: false, error: (error as Error).message });
            });
          return true;
        case 'startTranslationFromPage':
          this.startTranslationFromPage();
          break;
      }
    });
  }

  private bindWindowMessageListener(): void {
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      if (event.data.type === 'YTSP_StartTranslation') {
        this.startTranslationFromPage();
      }
    });
  }

  private async fetchYouTubeOfficialSubtitles(): Promise<SimpleSubtitleEntry[]> {
    const videoId = this.getVideoId();
    if (!videoId) {
      throw new Error('无法获取视频ID');
    }

    const result = await acquireYouTubeSubtitles(videoId);
    return result.subtitles;
  }

  private createOverlayElement(): void {
    this.overlayElement = document.createElement('div');
    this.overlayElement.id = 'youtube-local-subtitle-overlay';
    this.overlayElement.innerHTML = `
      <div class="subtitle-container">
        <div class="english-wrapper">
          <span class="english-subtitle" id="englishSubtitle"></span>
        </div>
        <div class="chinese-wrapper">
          <span class="chinese-subtitle" id="chineseSubtitle"></span>
        </div>
      </div>
    `;
    this.englishElement = this.overlayElement.querySelector('#englishSubtitle');
    this.chineseElement = this.overlayElement.querySelector('#chineseSubtitle');
    this.applyStyles();
  }

  private applyStyles(): void {
    if (!this.overlayElement) return;

    const mainStyles: Partial<CSSStyleDeclaration> = {
      position: 'absolute',
      zIndex: '40',
      display: 'none',
      left: '50%',
      transform: 'translateX(-50%)',
      bottom: '60px',
      pointerEvents: 'none',
      userSelect: 'none',
    };
    Object.assign(this.overlayElement.style, mainStyles);

    const container = this.overlayElement.querySelector('.subtitle-container') as HTMLElement;
    this.applyContainerFlexStyles(container);

    const englishWrapper = this.overlayElement.querySelector('.english-wrapper') as HTMLElement;
    const chineseWrapper = this.overlayElement.querySelector('.chinese-wrapper') as HTMLElement;

    this.applyWrapperStyles(englishWrapper);
    this.applyWrapperStyles(chineseWrapper);

    this.applyLanguageStyles('english');
    this.applyLanguageStyles('chinese');
  }

  private applyContainerFlexStyles(container: HTMLElement | null): void {
    if (container) {
      Object.assign(container.style, {
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: '0px',
        width: '100%',
      });
    }
  }

  private applyWrapperStyles(wrapper: HTMLElement | null): void {
    if (wrapper) {
      Object.assign(wrapper.style, {
        display: 'block',
        textAlign: 'center',
        width: '100%',
        textWrap: 'balance',
      });
    }
  }

  private applyLanguageStyles(language: 'english' | 'chinese'): void {
    if (!this.overlayElement) return;

    const settings = language === 'english' ? this.englishSettings : this.chineseSettings;
    const element = language === 'english' ? this.englishElement : this.chineseElement;

    if (element && settings) {
      const baseFontSize = settings.fontSize;
      const compensatedFontSize = this.enableDPRCompensation
        ? Math.round(baseFontSize * this.dprCompensationFactor)
        : baseFontSize;

      Object.assign(element.style, {
        fontSize: compensatedFontSize + 'px',
        color: settings.fontColor,
        WebkitTextFillColor: settings.fontColor,
        fontFamily: settings.fontFamily,
        fontWeight: settings.fontWeight,
        WebkitTextStroke: settings.textStroke || 'none',
        paintOrder: 'stroke fill',
        textShadow: settings.textShadow !== 'none' ? settings.textShadow : 'none',
        lineHeight: String(settings.lineHeight),
        padding: '0 6px',
        borderRadius: '3px',
        display: element.textContent ? 'inline' : 'none',
        textAlign: 'center',
        whiteSpace: 'pre-wrap',
        wordBreak: 'normal',
        overflowWrap: 'anywhere',
        textWrap: 'balance',
        boxDecorationBreak: 'clone',
        WebkitBoxDecorationBreak: 'clone',
        maxWidth: '100%',
        boxSizing: 'border-box',
        margin: '0',
      });
    }
  }

  private observeVideoChanges(): void {
    let currentUrl = location.href;

    // 如果已存在 observer，先断开
    if (this.urlChangeObserver) {
      this.urlChangeObserver.disconnect();
    }
    if (this.spaNavigationListener) {
      document.removeEventListener('yt-navigate-finish', this.spaNavigationListener);
      document.removeEventListener('yt-page-data-updated', this.spaNavigationListener);
    }

    this.spaNavigationListener = () => {
      currentUrl = location.href;
      this.onVideoChange();
      const videoId = this.getVideoId();
      if (
        videoId &&
        this.englishSubtitles.length === 0 &&
        this.chineseSubtitles.length === 0 &&
        !this.manuallyStoppedVideoIds?.has(videoId) &&
        !this.autoAttemptedVideoIds?.has(videoId)
      ) {
        void this.maybeAutoStartTranslation(videoId);
      }
    };

    document.addEventListener('yt-navigate-finish', this.spaNavigationListener);
    document.addEventListener('yt-page-data-updated', this.spaNavigationListener);

    this.urlChangeObserver = new MutationObserver(() => {
      if (location.href !== currentUrl) {
        currentUrl = location.href;
        setTimeout(() => this.onVideoChange(), 1000);
      }
    });

    this.urlChangeObserver.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => this.onVideoChange(), 1000);
  }

  private onVideoChange(): void {
    const video = document.querySelector('video') as HTMLVideoElement;
    const videoElementChanged = video && video !== this.currentVideo;
    const newVideoId = this.getVideoId();
    const videoIdChanged = Boolean(newVideoId && newVideoId !== this.currentVideoId);
    const previousVideoId = this.currentVideoId;

    if (videoElementChanged) {
      this.currentVideo = video;
      this.setupVideoListeners();
      this.insertOverlayToPage();
    }

    if (videoIdChanged || videoElementChanged) {
      if (videoIdChanged) {
        this.onDemandActiveVideoId = null;
        this.lastSyncedPlaybackTime = -1;
        this.autoStartGeneration += 1;
        this.lastAutoSkipReason = null;
        if (newVideoId) {
          this.autoAttemptedVideoIds?.delete(newVideoId);
          this.manuallyStoppedVideoIds?.delete(newVideoId);
        }
      }
      this.currentVideoId = newVideoId;
      this.hideSubtitle();
      this.englishSubtitles = [];
      this.chineseSubtitles = [];
      this.loadSubtitleData();
    }
    if (videoIdChanged && previousVideoId) {
      void this.discardSettledTranslationProgress();
    }
  }

  private setupVideoListeners(): void {
    if (!this.currentVideo) return;

    this.setupResizeListener();

    this.stopSubtitleSyncLoop();

    this.videoListeners?.abort();
    this.videoListeners = new AbortController();
    const refresh = () => {
      this.updateSubtitle();
      this.reportPlaybackTime(false);
    };
    const resume = () => {
      this.updateSubtitle();
      this.startSubtitleSyncLoop();
      this.reportPlaybackTime(false);
    };
    const onSeeked = () => {
      this.updateSubtitle();
      this.startSubtitleSyncLoop();
      this.reportPlaybackTime(true);
    };
    const listeners = {
      timeupdate: refresh,
      seeking: () => this.updateSubtitle(),
      play: resume,
      seeked: onSeeked,
      ratechange: resume,
      pause: () => {
        this.stopSubtitleSyncLoop();
        this.updateSubtitle();
      },
      ended: () => {
        this.stopSubtitleSyncLoop();
        this.hideSubtitle();
      },
    };
    for (const [event, listener] of Object.entries(listeners)) {
      this.currentVideo.addEventListener(event, listener, { signal: this.videoListeners.signal });
    }

    if (this.isEnabled) {
      this.updateSubtitle();
      this.startSubtitleSyncLoop();
    }
  }

  private startSubtitleSyncLoop(): void {
    const video = this.currentVideo;
    if (!video || !this.isEnabled || video.paused || video.ended) {
      this.stopSubtitleSyncLoop();
      return;
    }

    this.stopSubtitleSyncLoop();
    this.subtitleSyncVideo = video;

    if (typeof video.requestVideoFrameCallback === 'function') {
      const tick = (): void => {
        this.subtitleVideoFrameRequestId = null;

        if (video !== this.currentVideo || !this.isEnabled) {
          return;
        }

        this.updateSubtitle();

        if (!video.paused && !video.ended) {
          this.subtitleVideoFrameRequestId = video.requestVideoFrameCallback(() => {
            tick();
          });
        }
      };

      this.subtitleVideoFrameRequestId = video.requestVideoFrameCallback(() => {
        tick();
      });
      return;
    }

    const tick = (): void => {
      this.subtitleAnimationFrameId = null;

      if (video !== this.currentVideo || !this.isEnabled) {
        return;
      }

      this.updateSubtitle();

      if (!video.paused && !video.ended) {
        this.subtitleAnimationFrameId = window.requestAnimationFrame(tick);
      }
    };

    this.subtitleAnimationFrameId = window.requestAnimationFrame(tick);
  }

  private stopSubtitleSyncLoop(): void {
    if (
      this.subtitleSyncVideo &&
      this.subtitleVideoFrameRequestId !== null &&
      typeof this.subtitleSyncVideo.cancelVideoFrameCallback === 'function'
    ) {
      this.subtitleSyncVideo.cancelVideoFrameCallback(this.subtitleVideoFrameRequestId);
    }

    if (this.subtitleAnimationFrameId !== null) {
      window.cancelAnimationFrame(this.subtitleAnimationFrameId);
    }

    this.subtitleSyncVideo = null;
    this.subtitleVideoFrameRequestId = null;
    this.subtitleAnimationFrameId = null;
  }

  private setupResizeListener(): void {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
    }
    if (this.scrollListener) {
      window.removeEventListener('scroll', this.scrollListener);
    }
    if (this.fullscreenListener) {
      document.removeEventListener('fullscreenchange', this.fullscreenListener);
    }
    if (this.resizeWindowListener) {
      window.removeEventListener('resize', this.resizeWindowListener);
    }

    const debounceReposition = this.debounce(() => {
      if (this.overlayElement && this.isEnabled) {
        this.repositionSubtitle();
      }
    }, 100);

    this.resizeObserver = new ResizeObserver(() => {
      debounceReposition();
    });

    this.scrollListener = () => {
      debounceReposition();
    };

    this.fullscreenListener = () => {
      setTimeout(() => {
        if (this.overlayElement && this.isEnabled) {
          this.repositionSubtitle();
        }
      }, 100);
    };

    this.resizeWindowListener = () => {
      debounceReposition();
    };

    this.setupYouTubeStateListener();

    if (this.currentVideo) {
      this.resizeObserver.observe(this.currentVideo);
    }
    window.addEventListener('scroll', this.scrollListener, { passive: true });
    document.addEventListener('fullscreenchange', this.fullscreenListener);
    window.addEventListener('resize', this.resizeWindowListener, { passive: true });
  }

  private debounce<T extends (...args: unknown[]) => void>(func: T, wait: number): T {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    return ((...args: unknown[]) => {
      const later = () => {
        timeout = null;
        func(...args);
      };
      if (timeout) clearTimeout(timeout);
      timeout = setTimeout(later, wait);
    }) as T;
  }

  private setupYouTubeStateListener(): void {
    if (this.youtubeStateObserver) {
      this.youtubeStateObserver.disconnect();
    }

    this.youtubeStateObserver = new MutationObserver((mutations) => {
      let needsReposition = false;

      mutations.forEach((mutation) => {
        if (
          mutation.type === 'attributes' &&
          (mutation.attributeName === 'class' || mutation.attributeName === 'theater')
        ) {
          needsReposition = true;
        }

        if (mutation.type === 'childList') {
          needsReposition = true;
        }
      });

      if (needsReposition && this.overlayElement && this.isEnabled) {
        setTimeout(() => this.repositionSubtitle(), 200);
      }
    });

    const targets = [
      document.querySelector('#movie_player'),
      document.querySelector('#masthead-container'),
      document.querySelector('#page-manager'),
      document.body,
    ].filter((el): el is Element => el !== null);

    targets.forEach((target) => {
      this.youtubeStateObserver!.observe(target, {
        attributes: true,
        attributeFilter: ['class', 'theater', 'fullscreen'],
        childList: true,
        subtree: false,
      });
    });
  }

  private repositionSubtitle(): void {
    if (!this.overlayElement || !this.currentVideo) return;

    const isFullscreen = document.fullscreenElement !== null;
    const isTheaterMode = document.querySelector('.ytp-size-large') !== null;
    this.isMiniPlayer = document.querySelector('.ytp-miniplayer-active') !== null;
    this.updateOverlayVisibility();

    const playerContainer = document.querySelector('#movie_player') as HTMLElement;

    if (isFullscreen) {
      this.overlayElement.style.position = 'fixed';
      this.overlayElement.style.left = '50%';
      this.overlayElement.style.transform = 'translateX(-50%)';
      this.overlayElement.style.bottom = '80px';
      this.overlayElement.style.width = '80%';
      this.overlayElement.style.maxWidth = 'none';
      this.overlayElement.style.zIndex = '9999';
    } else if (this.isMiniPlayer) {
      return;
    } else {
      this.overlayElement.style.position = 'absolute';
      this.overlayElement.style.zIndex = '40';

      if (playerContainer) {
        if (playerContainer.style.position !== 'relative') {
          playerContainer.style.position = 'relative';
        }

        this.overlayElement.style.left = '50%';
        this.overlayElement.style.transform = 'translateX(-50%)';
        this.overlayElement.style.bottom = isTheaterMode ? '70px' : '60px';
        this.overlayElement.style.width = '80%';
        this.overlayElement.style.maxWidth = 'none';

        if (!playerContainer.contains(this.overlayElement)) {
          playerContainer.appendChild(this.overlayElement);
        }
      } else {
        const videoRect = this.currentVideo.getBoundingClientRect();
        this.overlayElement.style.position = 'fixed';
        this.overlayElement.style.left = '50%';
        this.overlayElement.style.transform = 'translateX(-50%)';
        this.overlayElement.style.bottom = window.innerHeight - videoRect.bottom + 60 + 'px';
        this.overlayElement.style.width = Math.min(videoRect.width * 0.8, 800) + 'px';
        this.overlayElement.style.maxWidth = 'none';
      }
    }
  }

  private insertOverlayToPage(): void {
    const existingOverlay = document.getElementById('youtube-local-subtitle-overlay');
    if (existingOverlay) {
      existingOverlay.remove();
    }

    const moviePlayer = document.querySelector('#movie_player') as HTMLElement;

    if (moviePlayer) {
      if (moviePlayer.style.position !== 'relative') {
        moviePlayer.style.position = 'relative';
      }

      if (this.overlayElement) {
        moviePlayer.appendChild(this.overlayElement);
      }
    } else {
      if (this.overlayElement) {
        document.body.appendChild(this.overlayElement);
      }
    }

    this.repositionSubtitle();
  }

  private updateSubtitle(): void {
    if (!this.currentVideo || !this.isEnabled || !this.overlayElement) {
      return;
    }

    const currentTime = this.currentVideo.currentTime;

    let englishText = '';
    let chineseText = '';

    if (this.englishSubtitles.length > 0) {
      const englishSubtitle = this.findCurrentSubtitle(currentTime, this.englishSubtitles);
      if (englishSubtitle) {
        englishText = englishSubtitle.text
          .replace(LEADING_SUBTITLE_PUNCTUATION, '')
          .replace(/[\s.,!?;:…。，！？；：、]+$/, '');
      }
    }

    if (this.chineseSubtitles.length > 0) {
      const chineseSubtitle = this.findCurrentSubtitle(currentTime, this.chineseSubtitles);
      if (chineseSubtitle) {
        chineseText = chineseSubtitle.text.replace(LEADING_SUBTITLE_PUNCTUATION, '');
      }
    }

    if (englishText || chineseText) {
      this.showBilingualSubtitle(englishText, chineseText);
    } else {
      this.hideSubtitle();
    }
  }

  private showBilingualSubtitle(englishText: string, chineseText: string): void {
    for (const [element, text] of [
      [this.englishElement, englishText],
      [this.chineseElement, chineseText],
    ] as const) {
      if (element && element.textContent !== text) {
        element.textContent = text;
        element.style.display = text ? 'inline' : 'none';
      }
    }
    this.updateOverlayVisibility();
  }

  private updateOverlayVisibility(): void {
    if (!this.overlayElement) return;
    const visible = this.isEnabled && !this.isMiniPlayer &&
      !!(this.englishElement?.textContent || this.chineseElement?.textContent);
    const display = visible ? 'block' : 'none';
    if (this.overlayElement.style.display !== display) {
      this.overlayElement.style.display = display;
    }
  }

  private hideSubtitle(): void {
    this.showBilingualSubtitle('', '');
  }

  private showErrorNotification(message: string): void {
    const overlay = document.createElement('div');
    overlay.style.cssText = `
      position: fixed;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      background: rgba(0, 0, 0, 0.5);
      z-index: 10000;
      display: flex;
      justify-content: center;
      align-items: center;
    `;

    const modal = document.createElement('div');
    modal.style.cssText = `
      background: #f44336;
      color: white;
      padding: 20px 30px;
      border-radius: 8px;
      font-size: 16px;
      font-weight: bold;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
    `;
    modal.textContent = message;

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    setTimeout(() => overlay.remove(), 3000);
  }

  private findCurrentSubtitle(
    currentTime: number,
    subtitles: SimpleSubtitleEntry[]
  ): SimpleSubtitleEntry | undefined {
    for (let i = subtitles.length - 1; i >= 0; i--) {
      const subtitle = subtitles[i];
      if (currentTime >= subtitle.startTime && currentTime < subtitle.endTime) {
        return subtitle;
      }
    }

    return undefined;
  }

  private toggleSubtitle(enabled: boolean): void {
    this.isEnabled = enabled;

    if (!enabled) {
      this.stopSubtitleSyncLoop();
      this.hideSubtitle();
    } else {
      this.repositionSubtitle();
      if (
        this.englishSubtitles.length > 0 ||
        this.chineseSubtitles.length > 0
      ) {
        if (this.currentVideo) {
          this.updateSubtitle();
          this.startSubtitleSyncLoop();
        }
      }
    }
  }

  private loadBilingualSubtitles(
    englishSubtitles: SimpleSubtitleEntry[],
    chineseSubtitles: SimpleSubtitleEntry[],
    append = false
  ): void {
    if (append) {
      this.englishSubtitles = mergeSortedSubtitles(this.englishSubtitles, englishSubtitles);
      this.chineseSubtitles = mergeSortedSubtitles(this.chineseSubtitles, chineseSubtitles);
    } else {
      this.englishSubtitles = englishSubtitles;
      this.chineseSubtitles = chineseSubtitles;
    }

    if ((!append || !this.isEnabled) &&
      (this.englishSubtitles.length > 0 || this.chineseSubtitles.length > 0)) {
      this.isEnabled = true;
      this.currentVideo ||= document.querySelector('video');
      if (!this.overlayElement) {
        this.createOverlayElement();
      }
      if (this.overlayElement && this.overlayElement.isConnected === false) {
        this.insertOverlayToPage();
      }
      void chrome.runtime.sendMessage({ action: 'setSubtitleEnabled', enabled: true });
      this.repositionSubtitle();
      this.setupVideoListeners();
    }
    this.updateSubtitle();
  }

  private clearSubtitleData(): void {
    this.stopSubtitleSyncLoop();
    this.englishSubtitles = [];
    this.chineseSubtitles = [];
    this.hideSubtitle();
  }


  private updateLanguageSettings(
    language: 'english' | 'chinese',
    settings: Partial<SubtitleStyleSettings>
  ): void {
    if (language === 'english') {
      this.englishSettings = { ...this.englishSettings, ...settings };
    } else if (language === 'chinese') {
      this.chineseSettings = { ...this.chineseSettings, ...settings };
    }

    this.applyLanguageStyles(language);
  }

  private reportPlaybackTime(urgent: boolean): void {
    const video = this.currentVideo;
    if (!video || !chrome.runtime?.id) return;
    const videoId = typeof this.getVideoId === 'function' ? this.getVideoId() : null;
    if (!videoId || this.onDemandActiveVideoId !== videoId) return;

    const currentTime = video.currentTime;
    if (!Number.isFinite(currentTime)) return;

    const now = Date.now();
    const lastSyncAt = this.lastPlaybackSyncAt || 0;
    const lastTime = this.lastSyncedPlaybackTime ?? -1;
    if (
      !urgent &&
      now - lastSyncAt < PLAYBACK_SYNC_INTERVAL_MS &&
      Math.abs(currentTime - lastTime) < PLAYBACK_SYNC_JUMP_SECONDS
    ) {
      return;
    }

    this.lastPlaybackSyncAt = now;
    this.lastSyncedPlaybackTime = currentTime;
    void chrome.runtime.sendMessage({
      action: 'syncPlaybackTime',
      videoId,
      currentTime,
    }).catch(() => {});
  }

  private async maybeAutoStartTranslation(
    videoId: string,
    existingStatus?: OverlayTranslationStatus,
    storedPreferences?: Partial<TranslationPreferences>
  ): Promise<void> {
    if (!videoId || !chrome.runtime?.id) return;
    if (this.manuallyStoppedVideoIds?.has(videoId)) return;
    if (this.autoAttemptedVideoIds?.has(videoId)) return;

    try {
      const preferences = storedPreferences !== undefined
        ? normalizeTranslationPreferences(storedPreferences)
        : normalizeTranslationPreferences(
          (await chrome.storage.local.get(['translationPreferences']))
            .translationPreferences as Partial<TranslationPreferences> | undefined
        );
      if (preferences.triggerMode !== 'auto') return;

      const status = existingStatus ?? (
        await chrome.runtime.sendMessage({ action: 'getTranslationStatus', videoId })
      )?.status as OverlayTranslationStatus | undefined;

      if (status?.isTranslating || status?.progress?.activeSession) {
        return;
      }

      const cached = status?.cachedResult;
      const hasCachedEntries = Boolean(
        (cached?.englishSubtitles?.length || 0) > 0 ||
        (cached?.chineseSubtitles?.length || 0) > 0 ||
        (cached?.subtitleData?.length || 0) > 0
      );
      const hasCompleteCache = hasCachedEntries && cached?.isComplete !== false;
      if (hasCompleteCache) {
        return;
      }

      this.autoAttemptedVideoIds?.add(videoId);
      const generation = ++this.autoStartGeneration;

      const { apiConfig: rawApiConfig } = await chrome.storage.local.get(['apiConfig']);
      const migration = migrateApiConfig((rawApiConfig as Partial<ApiConfig>) || {});
      if (
        migration.requiresProviderSelection ||
        !migration.config.openaiBaseUrl ||
        !migration.config.llmModel
      ) {
        this.lastAutoSkipReason = 'no-api';
        return;
      }

      const permissionResponse = await chrome.runtime.sendMessage({
        action: 'checkApiHostPermission',
        apiConfig: migration.config,
      });
      if (!permissionResponse?.granted) {
        this.lastAutoSkipReason = 'no-permission';
        return;
      }
      if (generation !== this.autoStartGeneration || this.getVideoId() !== videoId) {
        return;
      }

      // 等待 SPA 切换后播放器元数据就绪（仅读页面 playerResponse，零副作用）。
      let detection = await detectYouTubeVideoLanguage(videoId);
      for (
        let attempt = 1;
        attempt < AUTO_DETECT_MAX_ATTEMPTS && detection.status === 'unavailable';
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, AUTO_DETECT_RETRY_DELAY_MS));
        if (generation !== this.autoStartGeneration || this.getVideoId() !== videoId) {
          return;
        }
        detection = await detectYouTubeVideoLanguage(videoId);
      }

      if (detection.status !== 'ready') {
        // 播放器元数据尚未就绪，释放标记以便 yt-navigate-finish / yt-page-data-updated 到达后补检。
        this.autoAttemptedVideoIds?.delete(videoId);
        return;
      }
      if (!detection.hasEnglishTrack) {
        this.lastAutoSkipReason = 'no-english-track';
        return;
      }
      if (!detection.isOriginalEnglish) {
        this.lastAutoSkipReason = 'non-english';
        return;
      }
      this.lastAutoSkipReason = null;
      if (generation !== this.autoStartGeneration || this.getVideoId() !== videoId) {
        return;
      }

      // 自动模式仅走静默接口，SPA 切入瞬间页面数据可能稍晚就绪，做有限次重试，绝不自动展开右侧转写面板。
      let acquiredSubtitles: SimpleSubtitleEntry[] = [];
      for (let attempt = 1; attempt <= AUTO_ACQUIRE_MAX_ATTEMPTS; attempt++) {
        try {
          const acquired = await acquireYouTubeSubtitles(videoId, { allowPanelFallback: false });
          if (acquired.subtitles.length > 0) {
            acquiredSubtitles = acquired.subtitles;
            break;
          }
        } catch (error) {
          if (error instanceof EnglishSubtitleRequiredError) {
            this.lastAutoSkipReason = 'no-english-track';
            return;
          }
        }
        if (attempt < AUTO_ACQUIRE_MAX_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, AUTO_ACQUIRE_RETRY_DELAY_MS));
          if (
            generation !== this.autoStartGeneration ||
            this.getVideoId() !== videoId ||
            this.manuallyStoppedVideoIds?.has(videoId)
          ) {
            return;
          }
        }
      }
      if (!acquiredSubtitles.length) {
        if (
          generation === this.autoStartGeneration &&
          this.getVideoId() === videoId &&
          !this.manuallyStoppedVideoIds?.has(videoId)
        ) {
          this.lastAutoSkipReason = 'fetch-failed';
        }
        return;
      }
      if (
        generation !== this.autoStartGeneration ||
        this.getVideoId() !== videoId ||
        this.manuallyStoppedVideoIds?.has(videoId)
      ) {
        return;
      }

      const video = this.currentVideo || document.querySelector('video');
      if (video && video !== this.currentVideo) {
        this.currentVideo = video;
        this.setupVideoListeners();
        this.insertOverlayToPage();
      }
      const videoInfo = getVideoInfo();
      const currentTime = video?.currentTime || 0;

      this.onDemandActiveVideoId = videoId;
      this.lastSyncedPlaybackTime = currentTime;
      this.lastPlaybackSyncAt = Date.now();

      await chrome.runtime.sendMessage({
        action: 'startTranslation',
        subtitles: acquiredSubtitles,
        targetLanguage: migration.config.targetLanguage || 'zh',
        videoId,
        apiConfig: migration.config,
        videoInfo,
        currentTime,
      });
    } catch {
      // 自动模式失败时保持静默，不弹出遮挡观看的错误框。
    }
  }

  private async loadSubtitleData(): Promise<void> {
    try {
      const currentVideoId = this.getVideoId();

      const result = await chrome.storage.local.get([
        'subtitleEnabled',
        'englishSettings',
        'chineseSettings',
        'translationPreferences',
      ]);

      const statusResponse = currentVideoId
        ? await chrome.runtime.sendMessage({
          action: 'getTranslationStatus',
          videoId: currentVideoId,
        })
        : null;
      const status = statusResponse?.status as OverlayTranslationStatus | undefined;
      const videoSubtitles = status?.cachedResult;

      if (currentVideoId !== this.getVideoId()) {
        return;
      }

      this.englishSubtitles = [];
      this.chineseSubtitles = [];

      if (videoSubtitles) {
        if (videoSubtitles.englishSubtitles || videoSubtitles.chineseSubtitles) {
          this.englishSubtitles = videoSubtitles.englishSubtitles || [];
          this.chineseSubtitles = videoSubtitles.chineseSubtitles || [];
        } else if (videoSubtitles.subtitleData && videoSubtitles.subtitleData.length > 0) {
          this.chineseSubtitles = videoSubtitles.subtitleData;
        }
      }

      if (result.subtitleEnabled !== undefined) {
        this.isEnabled = result.subtitleEnabled as boolean;
      }

      if (result.englishSettings) {
        this.englishSettings = {
          ...this.englishSettings,
          ...(result.englishSettings as SubtitleStyleSettings),
        };
      }

      if (result.chineseSettings) {
        const filteredSettings: Partial<SubtitleStyleSettings> = {};
        for (const [key, value] of Object.entries(
          result.chineseSettings as SubtitleStyleSettings
        )) {
          if (value !== '' && value !== null && value !== undefined) {
            (filteredSettings as Record<string, unknown>)[key] = value;
          }
        }

        this.chineseSettings = { ...this.chineseSettings, ...filteredSettings };
      }

      if (this.overlayElement) {
        this.applyLanguageStyles('english');
        this.applyLanguageStyles('chinese');
      }

      const hasSubtitles =
        this.englishSubtitles.length > 0 ||
        this.chineseSubtitles.length > 0;

      if (hasSubtitles && this.isEnabled) {
        if (!this.currentVideo) {
          this.currentVideo = document.querySelector('video');
        }
        if (this.currentVideo && this.overlayElement) {
          this.repositionSubtitle();
          this.setupVideoListeners();
          this.updateSubtitle();
        }
      }

      if (
        currentVideoId &&
        status?.progress?.activeSession
      ) {
        this.onDemandActiveVideoId = currentVideoId;
        this.reportPlaybackTime(true);
      } else if (currentVideoId) {
        void this.maybeAutoStartTranslation(
          currentVideoId,
          status,
          result.translationPreferences as Partial<TranslationPreferences> | undefined
        );
      }
    } catch {}
  }

  private getVideoId(): string | null {
    const urlParams = new URLSearchParams(window.location.search);
    return urlParams.get('v');
  }
}

// 初始化
let subtitleOverlayInstance: YouTubeSubtitleOverlay | null = null;

const initializeSubtitle = (): void => {
  if (!subtitleOverlayInstance) {
    subtitleOverlayInstance = new YouTubeSubtitleOverlay();
  }
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initializeSubtitle);
} else {
  initializeSubtitle();
}
