/**
 * Chrome Extension translation session adapter.
 * 负责配置加载、秒/毫秒转换和进度持久化。
 */

import {
  OnDemandTranslationSession,
  TranslationSession,
  type OnDemandBatchCompleteMeta,
  type TranslationSessionObserver,
} from '../core/translation-session.js';
import { OpenAIClient } from '../services/openai-client.js';
import { extractErrorMessage } from '../utils/error-handler.js';
import type {
  ApiConfig,
  BilingualSubtitles,
  SimpleSubtitleEntry,
  SubtitleEntry,
  TranslationMode,
  TranslationProgress,
  TranslationContext,
  TranslationVideoInfo,
  VideoSubtitleData,
} from '../types/index.js';
import { buildTranslatorConfig, loadConfig } from './config.js';
import type { CancellationSignal } from '../utils/cancellation.js';
import type {
  TranslationRunEvent,
  TranslationRunPublication,
} from './translation-run-gate.js';

export interface ExtensionTranslationRequest {
  subtitles: SimpleSubtitleEntry[];
  targetLanguage?: string;
  context?: TranslationContext;
  signal?: AbortSignal;
  apiConfig?: Partial<ApiConfig>;
}

export interface ExtensionTranslationObserver {
  onProgress?: (
    step: string,
    current: number,
    total: number
  ) => Promise<void> | void;
  onPartialResult?: (
    partial: ExtensionBilingualSubtitles,
    signal?: CancellationSignal
  ) => Promise<void> | void;
}

/** Browser-facing subtitle entries use seconds, unlike core entries which use milliseconds. */
export interface ExtensionBilingualSubtitles {
  english: SimpleSubtitleEntry[];
  chinese: SimpleSubtitleEntry[];
}

export interface ExtensionOnDemandRequest {
  subtitles: SimpleSubtitleEntry[];
  targetLanguage?: string;
  context?: TranslationContext;
  apiConfig?: Partial<ApiConfig>;
  initialCompletedBatches?: Record<number, ExtensionBilingualSubtitles>;
}

export interface ExtensionOnDemandObserver {
  onWindowStart?: () => Promise<void> | void;
  onPartialResult?: (
    partial: ExtensionBilingualSubtitles,
    signal?: CancellationSignal
  ) => Promise<void> | void;
  onBatchComplete?: (
    batchIndex: number,
    batchSubtitles: ExtensionBilingualSubtitles,
    meta: OnDemandBatchCompleteMeta
  ) => Promise<void> | void;
  onError?: (error: Error) => Promise<void> | void;
}

export interface ExtensionOnDemandSession {
  readonly totalBatches: number;
  readonly hasInFlight: boolean;
  isComplete(): boolean;
  getCompletedBatchIndices(): number[];
  getAggregatedResult(): ExtensionBilingualSubtitles;
  ensurePlaybackTime(
    currentTimeSeconds: number,
    observer?: ExtensionOnDemandObserver
  ): Promise<void>;
  dispose(): void;
}

export interface ExtensionTranslationExecutor {
  translate(
    request: ExtensionTranslationRequest,
    observer?: ExtensionTranslationObserver
  ): Promise<ExtensionBilingualSubtitles>;
  createOnDemandSession?(
    request: ExtensionOnDemandRequest
  ): Promise<ExtensionOnDemandSession>;
}

/** 按需翻译会话的持久化记录（用于 MV3 Service Worker 休眠后按播放进度无感恢复）。 */
export interface BrowserOnDemandSessionRecord {
  id: string;
  generation: number;
  request: BrowserTranslationStartRequest;
  completedBatches: Record<number, ExtensionBilingualSubtitles>;
  updatedAt: number;
}

export interface BrowserTranslationCoordinatorStore {
  getProgress(): Promise<TranslationProgress | null>;
  saveProgress(progress: TranslationProgress): Promise<void>;
  clearProgress(): Promise<void>;
  getPendingJob(): Promise<BrowserTranslationJob | null>;
  savePendingJob(job: BrowserTranslationJob): Promise<void>;
  clearPendingJob(jobId?: string): Promise<void>;
  getVideoResult(videoId: string): Promise<VideoSubtitleData | null>;
  saveVideoResult(videoId: string, result: VideoSubtitleData): Promise<void>;
  clearVideoResult(videoId: string): Promise<void>;
  getOnDemandSession?(): Promise<BrowserOnDemandSessionRecord | null>;
  saveOnDemandSession?(session: BrowserOnDemandSessionRecord): Promise<void>;
  clearOnDemandSession?(sessionId?: string): Promise<void>;
}

export interface BrowserTranslationCoordinatorPublisher {
  clear(tabId?: number, event?: TranslationRunEvent): Promise<void>;
  publishPartial(
    tabId: number | undefined,
    partial: ExtensionBilingualSubtitles,
    publication: TranslationRunPublication
  ): Promise<void>;
  publishFinal(
    tabId: number | undefined,
    result: ExtensionBilingualSubtitles,
    publication: TranslationRunPublication
  ): Promise<void>;
  notifyOnDemandStopped?(tabId: number | undefined, videoId?: string): Promise<void>;
}

export interface BrowserTranslationStartRequest {
  videoId?: string;
  tabId?: number;
  subtitles: SimpleSubtitleEntry[];
  targetLanguage?: string;
  apiConfig?: Partial<ApiConfig>;
  videoInfo?: TranslationVideoInfo;
  mode?: TranslationMode;
  currentTime?: number;
  forceRestart?: boolean;
}

export interface BrowserPlaybackSyncRequest {
  videoId: string;
  tabId?: number;
  currentTime: number;
}

/** Service worker 被回收后用于恢复翻译会话的持久化任务。 */
export interface BrowserTranslationJob {
  id: string;
  request: BrowserTranslationStartRequest;
  /** 内容层用于拒绝乱序 run 事件的单调代际；旧存储数据可能没有该字段。 */
  generation?: number;
  updatedAt: number;
}

export interface BrowserTranslationCancelRequest {
  videoId?: string;
  tabId?: number;
}

export interface BrowserTranslationStatus {
  isTranslating: boolean;
  progress: TranslationProgress | null;
  cachedResult: VideoSubtitleData | null;
}

function secondsToMs(seconds: number): number {
  return Math.round(seconds * 1000);
}

function msToSeconds(ms: number): number {
  return ms / 1000;
}

function toCoreSubtitles(subtitles: SimpleSubtitleEntry[]): SubtitleEntry[] {
  return subtitles.map((subtitle, index) => ({
    index: index + 1,
    startTime: secondsToMs(subtitle.startTime),
    endTime: secondsToMs(subtitle.endTime),
    text: subtitle.text,
  }));
}

function toExtensionSubtitles(result: BilingualSubtitles): ExtensionBilingualSubtitles {
  return {
    english: result.english.map((entry) => ({
      ...entry,
      startTime: msToSeconds(entry.startTime),
      endTime: msToSeconds(entry.endTime),
    })),
    chinese: result.chinese.map((entry) => ({
      ...entry,
      startTime: msToSeconds(entry.startTime),
      endTime: msToSeconds(entry.endTime),
    })),
  };
}

function toCoreBilingualSubtitles(result: ExtensionBilingualSubtitles): BilingualSubtitles {
  return {
    english: toCoreSubtitles(result.english),
    chinese: toCoreSubtitles(result.chinese),
  };
}

export class TranslationSessionAdapter implements ExtensionTranslationExecutor {
  async translate(
    request: ExtensionTranslationRequest,
    observer: ExtensionTranslationObserver = {}
  ): Promise<ExtensionBilingualSubtitles> {
    const config = request.apiConfig
      ? buildTranslatorConfig(request.apiConfig)
      : await loadConfig();
    config.targetLanguage = request.targetLanguage || 'zh';

    const session = new TranslationSession(config, new OpenAIClient(config));
    const coreObserver: TranslationSessionObserver = {
      onProgress: observer.onProgress,
      onPartialResult: async (partial, signal) => {
        await observer.onPartialResult?.(toExtensionSubtitles(partial), signal);
      },
    };

    const result = await session.translate(
      {
        subtitles: toCoreSubtitles(request.subtitles),
        context: request.context,
        signal: request.signal,
      },
      coreObserver
    );
    return toExtensionSubtitles(result);
  }

  async createOnDemandSession(
    request: ExtensionOnDemandRequest
  ): Promise<ExtensionOnDemandSession> {
    const config = request.apiConfig
      ? buildTranslatorConfig(request.apiConfig)
      : await loadConfig();
    config.targetLanguage = request.targetLanguage || 'zh';

    const initialCompletedBatches: Record<number, BilingualSubtitles> | undefined =
      request.initialCompletedBatches
        ? Object.fromEntries(
          Object.entries(request.initialCompletedBatches).map(([index, value]) => [
            Number(index),
            toCoreBilingualSubtitles(value),
          ])
        )
        : undefined;

    const session = new OnDemandTranslationSession(config, new OpenAIClient(config), {
      subtitles: toCoreSubtitles(request.subtitles),
      context: request.context,
      initialCompletedBatches,
    });

    return {
      get totalBatches() {
        return session.totalBatches;
      },
      get hasInFlight() {
        return session.hasInFlight;
      },
      isComplete: () => session.isComplete(),
      getCompletedBatchIndices: () => session.getCompletedBatchIndices(),
      getAggregatedResult: () => toExtensionSubtitles(session.getAggregatedResult()),
      ensurePlaybackTime: (currentTimeSeconds, observer = {}) =>
        session.ensurePlaybackTime(secondsToMs(currentTimeSeconds), {
          onWindowStart: observer.onWindowStart,
          onPartialResult: observer.onPartialResult
            ? async (partial, signal) => {
              await observer.onPartialResult?.(toExtensionSubtitles(partial), signal);
            }
            : undefined,
          onBatchComplete: observer.onBatchComplete
            ? async (batchIndex, batchSubtitles, meta) => {
              await observer.onBatchComplete?.(
                batchIndex,
                toExtensionSubtitles(batchSubtitles),
                meta
              );
            }
            : undefined,
          onError: observer.onError,
        }),
      dispose: () => session.dispose(),
    };
  }
}

export const translationSessionAdapter = new TranslationSessionAdapter();

/**
 * Owns one browser-side translation run from request normalization through publication.
 * Popup, content and background callers all cross this interface.
 */
/**
 * 浏览器层的 run coordinator：负责启动、恢复、取消并管理多次 core TranslationSession。
 */
export class BrowserTranslationCoordinator {
  private activeRun: {
    controller: AbortController;
    videoId?: string;
    jobId: string;
    generation: number;
  } | null = null;
  private activeOnDemand: {
    session: ExtensionOnDemandSession;
    controller: AbortController;
    videoId?: string;
    tabId?: number;
    jobId: string;
    generation: number;
    request: BrowserTranslationStartRequest;
    completedBatches: Record<number, ExtensionBilingualSubtitles>;
  } | null = null;
  private runVersion = 0;
  private lastRunGeneration = 0;
  private resumeInFlight = false;

  constructor(
    private readonly executor: ExtensionTranslationExecutor,
    private readonly store: BrowserTranslationCoordinatorStore,
    private readonly publisher: BrowserTranslationCoordinatorPublisher,
    private readonly now: () => number = Date.now
  ) {}

  async start(
    request: BrowserTranslationStartRequest,
    existingJobId?: string,
    onPrepared?: () => void,
    existingGeneration?: number
  ): Promise<void> {
    if (request.mode === 'on-demand') {
      await this.startOnDemand(request, onPrepared);
      return;
    }

    if (this.activeRun && request.videoId && this.activeRun.videoId === request.videoId) {
      onPrepared?.();
      return;
    }

    this.disposeActiveOnDemand();
    this.activeRun?.controller.abort();

    const controller = new AbortController();
    this.runVersion += 1;
    const generation = existingGeneration ?? this.nextRunGeneration();
    this.lastRunGeneration = Math.max(this.lastRunGeneration, generation);
    const jobId = existingJobId || `translation-${this.now()}-${this.runVersion}`;
    const run = { controller, videoId: request.videoId, jobId, generation };
    this.activeRun = run;
    const heartbeat = setInterval(() => {
      if (this.activeRun === run && !controller.signal.aborted) {
        void this.touchPendingJobBestEffort(run, request);
      }
    }, 15_000);
    let prepared = false;

    try {
      // 首次持久化是 MV3 恢复机制的前置条件，失败时不能向调用方报告“已启动”。
      await this.store.savePendingJob({
        id: jobId,
        request,
        generation,
        updatedAt: this.now(),
      });
      if (this.activeRun !== run) return;
      onPrepared?.();
      prepared = true;
      await this.clearOnDemandSessionBestEffort();

      if (request.videoId) {
        await this.store.clearVideoResult(request.videoId);
      }
      if (this.activeRun !== run) return;

      await this.publisher.clear(request.tabId, {
        type: 'activate',
        runId: jobId,
        generation,
      });
      if (this.activeRun !== run) return;

      await this.saveProgressBestEffort({
        isTranslating: true,
        videoId: request.videoId,
        step: 'start',
        current: 0,
        total: request.subtitles.length,
        timestamp: this.now(),
      });
      if (this.activeRun !== run) return;

      const result = await this.executor.translate(
        {
          subtitles: request.subtitles,
          targetLanguage: request.targetLanguage,
          apiConfig: request.apiConfig,
          context: request.videoInfo
            ? {
              videoTitle: request.videoInfo.ytTitle || request.videoInfo.title,
              videoDescription: request.videoInfo.description,
              aiSummary: request.videoInfo.aiSummary,
            }
            : undefined,
          signal: controller.signal,
        },
        {
          onProgress: async (step, current, total) => {
            if (this.activeRun !== run || controller.signal.aborted) return;
            await this.saveProgressBestEffort({
              isTranslating: true,
              videoId: request.videoId,
              step,
              current,
              total,
              timestamp: this.now(),
            });
            await this.touchPendingJobBestEffort(run, request);
          },
          onPartialResult: async (partial, signal) => {
            const publishSignal = signal || controller.signal;
            if (this.activeRun !== run || publishSignal.aborted) return;
            try {
              await this.publisher.publishPartial(request.tabId, partial, {
                runId: jobId,
                videoId: request.videoId,
                signal: publishSignal,
              });
            } catch {}
          },
        }
      );

      if (this.activeRun !== run || controller.signal.aborted) return;

      if (request.videoId) {
        await this.store.saveVideoResult(request.videoId, {
          videoId: request.videoId,
          timestamp: new Date(this.now()).toISOString(),
          englishSubtitles: result.english,
          chineseSubtitles: result.chinese,
          mode: 'full',
          isComplete: true,
        });
      }
      if (this.activeRun !== run || controller.signal.aborted) return;

      await this.publisher.publishFinal(request.tabId, result, {
        runId: jobId,
        videoId: request.videoId,
        signal: controller.signal,
      });
      if (this.activeRun !== run || controller.signal.aborted) return;
      await this.store.saveProgress({
        isTranslating: false,
        completed: true,
        videoId: request.videoId,
        timestamp: this.now(),
      });
      await this.clearPendingJobBestEffort(jobId);
    } catch (error) {
      if (!prepared) {
        throw error;
      }

      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        if (this.activeRun === run) {
          controller.abort();
          await this.publisher.clear(request.tabId, {
            type: 'invalidate',
            runId: jobId,
          });
          await this.store.clearProgress();
          await this.clearPendingJobBestEffort(jobId);
        }
        return;
      }

      if (this.activeRun === run) {
        controller.abort();
        await this.publisher.clear(request.tabId, {
          type: 'invalidate',
          runId: jobId,
        });
        await this.saveProgressBestEffort({
          isTranslating: false,
          videoId: request.videoId,
          error: extractErrorMessage(error),
          timestamp: this.now(),
        });
        await this.clearPendingJobBestEffort(jobId);
      }
    } finally {
      clearInterval(heartbeat);
      if (this.activeRun === run) {
        this.activeRun = null;
      }
    }
  }

  private async startOnDemand(
    request: BrowserTranslationStartRequest,
    onPrepared?: () => void
  ): Promise<void> {
    if (!this.executor.createOnDemandSession) {
      throw new Error('当前执行器不支持按需翻译模式');
    }

    const targetLanguage = request.targetLanguage || 'zh';
    if (
      this.activeOnDemand &&
      request.videoId &&
      this.activeOnDemand.videoId === request.videoId &&
      (this.activeOnDemand.request.targetLanguage || 'zh') === targetLanguage &&
      !request.forceRestart
    ) {
      if (request.tabId !== undefined) {
        this.activeOnDemand.tabId = request.tabId;
      }
      onPrepared?.();
      await this.ensureOnDemandPlaybackTime(this.activeOnDemand, request.currentTime ?? 0);
      return;
    }

    this.activeRun?.controller.abort();
    this.activeRun = null;
    this.disposeActiveOnDemand();

    const persisted = !request.forceRestart
      ? await this.store.getOnDemandSession?.().catch(() => null)
      : null;
    const canRestorePersisted = Boolean(
      persisted &&
      request.videoId &&
      persisted.request.videoId === request.videoId &&
      (persisted.request.targetLanguage || 'zh') === targetLanguage &&
      persisted.request.subtitles.length === request.subtitles.length
    );
    const initialCompletedBatches: Record<number, ExtensionBilingualSubtitles> =
      canRestorePersisted && persisted ? { ...persisted.completedBatches } : {};

    this.runVersion += 1;
    const generation = this.nextRunGeneration();
    this.lastRunGeneration = Math.max(this.lastRunGeneration, generation);
    const jobId = `ondemand-${this.now()}-${this.runVersion}`;
    const controller = new AbortController();

    const session = await this.executor.createOnDemandSession({
      subtitles: request.subtitles,
      targetLanguage,
      apiConfig: request.apiConfig,
      context: request.videoInfo
        ? {
          videoTitle: request.videoInfo.ytTitle || request.videoInfo.title,
          videoDescription: request.videoInfo.description,
          aiSummary: request.videoInfo.aiSummary,
        }
        : undefined,
      initialCompletedBatches,
    });

    const onDemandRun = {
      session,
      controller,
      videoId: request.videoId,
      tabId: request.tabId,
      jobId,
      generation,
      request: { ...request, targetLanguage, mode: 'on-demand' as const },
      completedBatches: initialCompletedBatches,
    };
    this.activeOnDemand = onDemandRun;

    await this.saveOnDemandSessionBestEffort(onDemandRun);
    if (this.activeOnDemand !== onDemandRun) {
      session.dispose();
      return;
    }

    onPrepared?.();
    await this.clearPendingJobBestEffort();

    if (!canRestorePersisted && request.videoId) {
      await this.store.clearVideoResult(request.videoId);
    }
    if (this.activeOnDemand !== onDemandRun) return;

    await this.publisher.clear(request.tabId, {
      type: 'activate',
      runId: jobId,
      generation,
      mode: 'on-demand',
    });
    if (this.activeOnDemand !== onDemandRun) return;

    const restoredCount = session.getCompletedBatchIndices().length;
    if (restoredCount > 0) {
      const aggregated = session.getAggregatedResult();
      await this.publisher.publishPartial(request.tabId, aggregated, {
        runId: jobId,
        videoId: request.videoId,
        signal: controller.signal,
        mode: 'on-demand',
      });
    }

    if (session.isComplete()) {
      await this.finalizeOnDemandRun(onDemandRun);
      return;
    }

    await this.saveProgressBestEffort({
      isTranslating: false,
      activeSession: true,
      mode: 'on-demand',
      videoId: request.videoId,
      step: 'idle',
      current: restoredCount,
      total: session.totalBatches,
      timestamp: this.now(),
    });
    if (this.activeOnDemand !== onDemandRun) return;

    await this.ensureOnDemandPlaybackTime(onDemandRun, request.currentTime ?? 0);
  }

  /**
   * 同步前端播放进度：在按需模式下驱动当前窗口翻译，必要时从持久化状态唤醒会话。
   */
  async syncPlaybackTime(request: BrowserPlaybackSyncRequest): Promise<boolean> {
    if (!request.videoId) return false;

    if (this.activeOnDemand && this.activeOnDemand.videoId === request.videoId) {
      if (request.tabId !== undefined) {
        this.activeOnDemand.tabId = request.tabId;
      }
      await this.ensureOnDemandPlaybackTime(this.activeOnDemand, request.currentTime);
      return true;
    }

    if (!this.executor.createOnDemandSession) {
      return false;
    }

    const persisted = await this.store.getOnDemandSession?.().catch(() => null);
    if (!persisted || persisted.request.videoId !== request.videoId) {
      return false;
    }

    const session = await this.executor.createOnDemandSession({
      subtitles: persisted.request.subtitles,
      targetLanguage: persisted.request.targetLanguage || 'zh',
      apiConfig: persisted.request.apiConfig,
      context: persisted.request.videoInfo
        ? {
          videoTitle: persisted.request.videoInfo.ytTitle || persisted.request.videoInfo.title,
          videoDescription: persisted.request.videoInfo.description,
          aiSummary: persisted.request.videoInfo.aiSummary,
        }
        : undefined,
      initialCompletedBatches: persisted.completedBatches,
    });

    if (this.activeOnDemand && this.activeOnDemand.videoId === request.videoId) {
      session.dispose();
      await this.ensureOnDemandPlaybackTime(this.activeOnDemand, request.currentTime);
      return true;
    }

    this.lastRunGeneration = Math.max(this.lastRunGeneration, persisted.generation);
    const hydratedRun = {
      session,
      controller: new AbortController(),
      videoId: persisted.request.videoId,
      tabId: request.tabId ?? persisted.request.tabId,
      jobId: persisted.id,
      generation: persisted.generation,
      request: persisted.request,
      completedBatches: { ...persisted.completedBatches },
    };
    this.activeOnDemand = hydratedRun;

    if (session.isComplete()) {
      await this.finalizeOnDemandRun(hydratedRun);
      return true;
    }

    await this.ensureOnDemandPlaybackTime(hydratedRun, request.currentTime);
    return true;
  }

  private async ensureOnDemandPlaybackTime(
    run: NonNullable<BrowserTranslationCoordinator['activeOnDemand']>,
    currentTimeSeconds: number
  ): Promise<void> {
    if (this.activeOnDemand !== run || run.controller.signal.aborted) return;

    await run.session.ensurePlaybackTime(currentTimeSeconds, {
      onWindowStart: async () => {
        if (this.activeOnDemand !== run || run.controller.signal.aborted) return;
        await this.saveProgressBestEffort({
          isTranslating: true,
          activeSession: true,
          mode: 'on-demand',
          videoId: run.videoId,
          step: 'translate',
          current: run.session.getCompletedBatchIndices().length,
          total: run.session.totalBatches,
          timestamp: this.now(),
        });
      },
      onPartialResult: async (partial, signal) => {
        const publishSignal = signal || run.controller.signal;
        if (this.activeOnDemand !== run || publishSignal.aborted) return;
        try {
          await this.publisher.publishPartial(run.tabId, partial, {
            runId: run.jobId,
            videoId: run.videoId,
            signal: publishSignal,
            mode: 'on-demand',
          });
        } catch {}
      },
      onBatchComplete: async (batchIndex, batchSubtitles, meta) => {
        if (this.activeOnDemand !== run || run.controller.signal.aborted) return;

        run.completedBatches[batchIndex] = batchSubtitles;
        const aggregated = run.session.getAggregatedResult();

        if (run.videoId) {
          await this.store.saveVideoResult(run.videoId, {
            videoId: run.videoId,
            timestamp: new Date(this.now()).toISOString(),
            englishSubtitles: aggregated.english,
            chineseSubtitles: aggregated.chinese,
            mode: 'on-demand',
            isComplete: meta.isComplete,
            completedBatchIndices: run.session.getCompletedBatchIndices(),
            totalBatches: meta.totalBatches,
          });
        }
        if (this.activeOnDemand !== run || run.controller.signal.aborted) return;

        if (!meta.streamed) {
          try {
            await this.publisher.publishPartial(run.tabId, batchSubtitles, {
              runId: run.jobId,
              videoId: run.videoId,
              signal: run.controller.signal,
              mode: 'on-demand',
            });
          } catch {}
        }

        if (meta.isComplete) {
          await this.finalizeOnDemandRun(run);
          return;
        }

        await this.saveOnDemandSessionBestEffort(run);
        const stillTranslating = run.session.hasInFlight;
        await this.saveProgressBestEffort({
          isTranslating: stillTranslating,
          activeSession: true,
          mode: 'on-demand',
          videoId: run.videoId,
          step: stillTranslating ? 'translate' : 'idle',
          current: meta.completedCount,
          total: meta.totalBatches,
          timestamp: this.now(),
        });
      },
      onError: async (error) => {
        if (this.activeOnDemand !== run) return;
        this.disposeActiveOnDemand();
        await this.clearOnDemandSessionBestEffort(run.jobId);
        await this.saveProgressBestEffort({
          isTranslating: false,
          activeSession: false,
          mode: 'on-demand',
          videoId: run.videoId,
          error: extractErrorMessage(error),
          timestamp: this.now(),
        });
      },
    });
  }

  private async finalizeOnDemandRun(
    run: NonNullable<BrowserTranslationCoordinator['activeOnDemand']>
  ): Promise<void> {
    if (this.activeOnDemand !== run) return;
    const aggregated = run.session.getAggregatedResult();
    if (run.videoId) {
      await this.store.saveVideoResult(run.videoId, {
        videoId: run.videoId,
        timestamp: new Date(this.now()).toISOString(),
        englishSubtitles: aggregated.english,
        chineseSubtitles: aggregated.chinese,
        mode: 'on-demand',
        isComplete: true,
        completedBatchIndices: run.session.getCompletedBatchIndices(),
        totalBatches: run.session.totalBatches,
      });
    }
    await this.publisher.publishFinal(run.tabId, aggregated, {
      runId: run.jobId,
      videoId: run.videoId,
      signal: run.controller.signal,
      mode: 'on-demand',
    });
    await this.saveProgressBestEffort({
      isTranslating: false,
      completed: true,
      activeSession: false,
      mode: 'on-demand',
      videoId: run.videoId,
      current: run.session.totalBatches,
      total: run.session.totalBatches,
      timestamp: this.now(),
    });
    await this.clearOnDemandSessionBestEffort(run.jobId);
    this.disposeActiveOnDemand();
  }

  private disposeActiveOnDemand(): void {
    if (!this.activeOnDemand) return;
    const current = this.activeOnDemand;
    this.activeOnDemand = null;
    current.controller.abort();
    current.session.dispose();
  }

  /**
   * 从 storage 中恢复上一次尚未结束的任务。调用方负责决定任务是否已足够陈旧，
   * 以避免两个尚未退出的 service worker 同时接管同一任务。
   */
  async resumePendingJob(): Promise<boolean> {
    if (this.activeRun || this.activeOnDemand || this.resumeInFlight) return false;

    this.resumeInFlight = true;

    try {
      const pendingJob = await this.store.getPendingJob();
      if (!pendingJob) return false;

      await this.start(
        pendingJob.request,
        pendingJob.id,
        undefined,
        pendingJob.generation
      );
      return true;
    } finally {
      this.resumeInFlight = false;
    }
  }

  async cancel(request: BrowserTranslationCancelRequest = {}): Promise<void> {
    try {
      const run = this.activeRun;
      const onDemand = this.activeOnDemand;
      const runVersion = this.runVersion;
      const progress = await this.store.getProgress();
      const pendingJob = await this.store.getPendingJob();
      const persistedOnDemand = await this.store.getOnDemandSession?.().catch(() => null);
      const hasNewerRun = this.runVersion !== runVersion;

      const onDemandVideoId = onDemand?.videoId || persistedOnDemand?.request.videoId;
      const matchesOnDemand = Boolean(onDemand || persistedOnDemand) && (
        !request.videoId || !onDemandVideoId || request.videoId === onDemandVideoId
      );

      if (!run && !pendingJob && matchesOnDemand) {
        if (!hasNewerRun) {
          this.disposeActiveOnDemand();
          await this.clearOnDemandSessionBestEffort(persistedOnDemand?.id);
          await this.store.clearProgress();
        }
        await this.publisher.notifyOnDemandStopped?.(
          request.tabId ?? onDemand?.tabId ?? persistedOnDemand?.request.tabId,
          request.videoId || onDemandVideoId
        );
        return;
      }

      const runningVideoId = run?.videoId || progress?.videoId || pendingJob?.request.videoId;
      const matchesActiveRun = !request.videoId
        || !runningVideoId
        || request.videoId === runningVideoId;

      if (!hasNewerRun && matchesActiveRun) {
        this.activeRun = null;
        run?.controller.abort();
        if (matchesOnDemand) {
          this.disposeActiveOnDemand();
        }
      }

      // MV3 唤醒后可能只有持久化任务而没有内存 run。若等待 storage 期间新 run
      // 已启动，就没有可安全失效的旧 runId；此时绝不能发送无作用域的全局 reset。
      if (hasNewerRun && !run) {
        if (request.videoId) {
          await this.store.clearVideoResult(request.videoId);
        }
        return;
      }

      const videoIdToClear = request.videoId || runningVideoId;
      if (videoIdToClear) {
        await this.store.clearVideoResult(videoIdToClear);
      }
      await this.publisher.clear(
        request.tabId,
        run ? { type: 'invalidate', runId: run.jobId } : undefined
      );
      if (!hasNewerRun && matchesActiveRun && this.runVersion === runVersion) {
        await this.store.clearProgress();
        await this.clearPendingJobBestEffort(pendingJob?.id);
        if (matchesOnDemand) {
          await this.clearOnDemandSessionBestEffort(persistedOnDemand?.id);
        }
      }
    } catch (error) {
      throw new Error(`取消 Translation session 失败: ${extractErrorMessage(error)}`);
    }
  }

  /**
   * 页面刷新或切换视频后，清掉已经结束的失败/完成态，避免残留到下一个观看会话。
   * 进行中的任务和待恢复 job 保持不动。
   */
  async discardSettledProgress(): Promise<void> {
    try {
      if (this.activeRun || this.activeOnDemand) return;
      const pendingJob = await this.store.getPendingJob();
      if (pendingJob) return;
      const progress = await this.store.getProgress();
      if (!progress || progress.isTranslating || progress.activeSession) return;
      await this.store.clearProgress();
    } catch (error) {
      throw new Error(`清理已结束的翻译状态失败: ${extractErrorMessage(error)}`);
    }
  }

  async status(request: { videoId?: string } = {}): Promise<BrowserTranslationStatus> {
    try {
      let progress = await this.store.getProgress();
      const pendingJob = await this.store.getPendingJob();
      const isStale = progress?.isTranslating
        && typeof progress.timestamp === 'number'
        && this.now() - progress.timestamp > 10 * 60 * 1000;

      if (isStale && !pendingJob) {
        await this.store.clearProgress();
        progress = null;
      }

      if (!progress && pendingJob) {
        progress = {
          isTranslating: true,
          videoId: pendingJob.request.videoId,
          step: 'resume',
          current: 0,
          total: pendingJob.request.subtitles.length,
          timestamp: pendingJob.updatedAt,
        };
      }

      const belongsToRequestedVideo = !request.videoId
        || progress?.videoId === request.videoId;
      const visibleProgress = belongsToRequestedVideo ? progress : null;

      return {
        isTranslating: Boolean(visibleProgress?.isTranslating),
        progress: visibleProgress,
        cachedResult: request.videoId
          ? await this.store.getVideoResult(request.videoId)
          : null,
      };
    } catch (error) {
      throw new Error(`读取 Translation session 状态失败: ${extractErrorMessage(error)}`);
    }
  }

  private async saveProgressBestEffort(progress: TranslationProgress): Promise<void> {
    try {
      await this.store.saveProgress(progress);
    } catch {}
  }

  private nextRunGeneration(): number {
    const timestamp = Math.floor(this.now());
    return Math.max(timestamp, this.lastRunGeneration + 1);
  }

  private async savePendingJobBestEffort(job: BrowserTranslationJob): Promise<void> {
    try {
      await this.store.savePendingJob(job);
    } catch {}
  }

  private async touchPendingJobBestEffort(
    run: { jobId: string; generation: number },
    request: BrowserTranslationStartRequest
  ): Promise<void> {
    await this.savePendingJobBestEffort({
      id: run.jobId,
      request,
      generation: run.generation,
      updatedAt: this.now(),
    });
  }

  private async clearPendingJobBestEffort(jobId?: string): Promise<void> {
    try {
      await this.store.clearPendingJob(jobId);
    } catch {}
  }

  private async saveOnDemandSessionBestEffort(
    run: NonNullable<BrowserTranslationCoordinator['activeOnDemand']>
  ): Promise<void> {
    try {
      await this.store.saveOnDemandSession?.({
        id: run.jobId,
        generation: run.generation,
        request: run.request,
        completedBatches: run.completedBatches,
        updatedAt: this.now(),
      });
    } catch {}
  }

  private async clearOnDemandSessionBestEffort(sessionId?: string): Promise<void> {
    try {
      await this.store.clearOnDemandSession?.(sessionId);
    } catch {}
  }
}
