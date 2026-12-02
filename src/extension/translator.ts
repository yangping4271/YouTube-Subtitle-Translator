/**
 * Chrome Extension translation session adapter & coordinator.
 * 统一按需翻译架构：负责配置加载、秒/毫秒转换、窗口驱动、增量缓存与 MV3 唤醒恢复。
 */

import {
  OnDemandTranslationSession,
  type OnDemandBatchCompleteMeta,
} from '../core/translation-session.js';
import {
  computePlanSignature,
  createSourceDocument,
  PIPELINE_VERSION,
} from '../core/source-document.js';
import { OpenAIClient } from '../services/openai-client.js';
import { extractErrorMessage } from '../utils/error-handler.js';
import type {
  ApiConfig,
  BilingualSubtitles,
  SimpleSubtitleEntry,
  SubtitleEntry,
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
  onWindowStart?: (inFlightBatchIndices: number[]) => Promise<void> | void;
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
  getInFlightBatchIndices(): number[];
  getAggregatedResult(): ExtensionBilingualSubtitles;
  ensurePlaybackTime(
    currentTimeSeconds: number,
    observer?: ExtensionOnDemandObserver
  ): Promise<void>;
  dispose(): void;
}

export interface ExtensionTranslationExecutor {
  createOnDemandSession(
    request: ExtensionOnDemandRequest
  ): Promise<ExtensionOnDemandSession>;
}

/** 按需翻译会话的持久化记录（用于 MV3 Service Worker 休眠后按播放进度无感恢复）。 */
export interface BrowserOnDemandSessionRecord {
  id: string;
  generation: number;
  pipelineVersion?: number;
  planSignature?: string;
  request: BrowserTranslationStartRequest;
  completedBatches: Record<number, ExtensionBilingualSubtitles>;
  updatedAt: number;
}

export interface BrowserTranslationCoordinatorStore {
  getProgress(): Promise<TranslationProgress | null>;
  saveProgress(progress: TranslationProgress): Promise<void>;
  clearProgress(): Promise<void>;
  getVideoResult(videoId: string): Promise<VideoSubtitleData | null>;
  saveVideoResult(videoId: string, result: VideoSubtitleData): Promise<void>;
  clearVideoResult(videoId: string): Promise<void>;
  getOnDemandSession(): Promise<BrowserOnDemandSessionRecord | null>;
  saveOnDemandSession(session: BrowserOnDemandSessionRecord): Promise<void>;
  clearOnDemandSession(sessionId?: string): Promise<void>;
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
  currentTime?: number;
  forceRestart?: boolean;
}

export interface BrowserPlaybackSyncRequest {
  videoId: string;
  tabId?: number;
  currentTime: number;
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
  return subtitles.map((subtitle, index) => {
    const entry: SubtitleEntry = {
      index: index + 1,
      startTime: secondsToMs(subtitle.startTime),
      endTime: secondsToMs(subtitle.endTime),
      text: subtitle.text,
    };
    if (subtitle.granularity !== undefined) {
      entry.granularity = subtitle.granularity;
    }
    if (subtitle.endTimeSource !== undefined) {
      entry.endTimeSource = subtitle.endTimeSource;
    }
    return entry;
  });
}

export function computeExtensionPlanSignature(
  subtitles: SimpleSubtitleEntry[],
  targetLanguage: string
): string {
  const doc = createSourceDocument(toCoreSubtitles(subtitles));
  return computePlanSignature(doc, targetLanguage);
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
      getInFlightBatchIndices: () => session.getInFlightBatchIndices(),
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

interface ActiveOnDemandRun {
  session: ExtensionOnDemandSession;
  controller: AbortController;
  videoId?: string;
  tabId?: number;
  jobId: string;
  generation: number;
  targetLanguage: string;
  planSignature: string;
  request: BrowserTranslationStartRequest;
  completedBatches: Record<number, ExtensionBilingualSubtitles>;
  persistChain: Promise<void>;
}

/**
 * 浏览器层按需翻译协调器：负责启动、按播放时间驱动、MV3 唤醒恢复、取消与状态查询。
 */
export class BrowserTranslationCoordinator {
  private activeOnDemand: ActiveOnDemandRun | null = null;
  private runVersion = 0;
  private lastRunGeneration = 0;

  constructor(
    private readonly executor: ExtensionTranslationExecutor,
    private readonly store: BrowserTranslationCoordinatorStore,
    private readonly publisher: BrowserTranslationCoordinatorPublisher,
    private readonly now: () => number = Date.now
  ) {}

  async start(
    request: BrowserTranslationStartRequest,
    onPrepared?: () => void
  ): Promise<void> {
    const targetLanguage = request.targetLanguage || 'zh';
    const planSignature = computeExtensionPlanSignature(request.subtitles, targetLanguage);

    if (
      this.activeOnDemand &&
      request.videoId &&
      this.activeOnDemand.videoId === request.videoId &&
      this.activeOnDemand.targetLanguage === targetLanguage &&
      this.activeOnDemand.planSignature === planSignature &&
      !request.forceRestart
    ) {
      if (request.tabId !== undefined) {
        this.activeOnDemand.tabId = request.tabId;
      }
      onPrepared?.();
      await this.ensureOnDemandPlaybackTime(this.activeOnDemand, request.currentTime ?? 0);
      return;
    }

    this.disposeActiveOnDemand();
    const startVersion = ++this.runVersion;

    const persisted = !request.forceRestart
      ? await this.store.getOnDemandSession().catch(() => null)
      : null;
    if (this.runVersion !== startVersion) return;

    const canRestorePersisted = Boolean(
      persisted &&
      request.videoId &&
      persisted.request.videoId === request.videoId &&
      (persisted.request.targetLanguage || 'zh') === targetLanguage &&
      persisted.pipelineVersion === PIPELINE_VERSION &&
      persisted.planSignature === planSignature
    );
    const initialCompletedBatches: Record<number, ExtensionBilingualSubtitles> =
      canRestorePersisted && persisted ? { ...persisted.completedBatches } : {};
    // 未完成会话恢复时固定启动时的 provider/model，避免同一视频前后混用模型。
    const effectiveApiConfig = canRestorePersisted && persisted?.request.apiConfig
      ? persisted.request.apiConfig
      : request.apiConfig;

    const generation = this.nextRunGeneration();
    this.lastRunGeneration = Math.max(this.lastRunGeneration, generation);
    const jobId = `ondemand-${this.now()}-${startVersion}`;
    const controller = new AbortController();

    const session = await this.executor.createOnDemandSession({
      subtitles: request.subtitles,
      targetLanguage,
      apiConfig: effectiveApiConfig,
      context: request.videoInfo
        ? {
          videoTitle: request.videoInfo.ytTitle || request.videoInfo.title,
          videoDescription: request.videoInfo.description,
          aiSummary: request.videoInfo.aiSummary,
        }
        : undefined,
      initialCompletedBatches,
    });
    if (this.runVersion !== startVersion) {
      session.dispose();
      return;
    }

    const onDemandRun: ActiveOnDemandRun = {
      session,
      controller,
      videoId: request.videoId,
      tabId: request.tabId,
      jobId,
      generation,
      targetLanguage,
      planSignature,
      request: { ...request, targetLanguage, apiConfig: effectiveApiConfig },
      completedBatches: initialCompletedBatches,
      persistChain: Promise.resolve(),
    };
    this.activeOnDemand = onDemandRun;

    // 首次持久化成功后才确认启动，确保 MV3 休眠可无感恢复。
    await this.store.saveOnDemandSession({
      id: jobId,
      generation,
      pipelineVersion: PIPELINE_VERSION,
      planSignature,
      request: onDemandRun.request,
      completedBatches: onDemandRun.completedBatches,
      updatedAt: this.now(),
    });
    if (this.activeOnDemand !== onDemandRun) {
      session.dispose();
      return;
    }

    onPrepared?.();

    if (!canRestorePersisted && request.videoId) {
      await this.store.clearVideoResult(request.videoId);
    }
    if (this.activeOnDemand !== onDemandRun) return;

    await this.publisher.clear(request.tabId, {
      type: 'activate',
      runId: jobId,
      generation,
    });
    if (this.activeOnDemand !== onDemandRun) return;

    const restoredIndices = session.getCompletedBatchIndices();
    if (restoredIndices.length > 0) {
      const aggregated = session.getAggregatedResult();
      await this.publisher.publishPartial(request.tabId, aggregated, {
        runId: jobId,
        videoId: request.videoId,
        signal: controller.signal,
      });
    }

    if (session.isComplete()) {
      await this.finalizeOnDemandRun(onDemandRun);
      return;
    }

    await this.saveProgressBestEffort({
      isTranslating: false,
      activeSession: true,
      videoId: request.videoId,
      step: 'idle',
      current: restoredIndices.length,
      total: session.totalBatches,
      completedBatchIndices: restoredIndices,
      inFlightBatchIndices: [],
      timestamp: this.now(),
    });
    if (this.activeOnDemand !== onDemandRun) return;

    await this.ensureOnDemandPlaybackTime(onDemandRun, request.currentTime ?? 0);
  }

  /**
   * 同步前端播放进度：驱动当前窗口翻译，必要时从持久化状态唤醒会话。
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

    const persisted = await this.store.getOnDemandSession().catch(() => null);
    if (!persisted || persisted.request.videoId !== request.videoId) {
      return false;
    }

    const targetLanguage = persisted.request.targetLanguage || 'zh';
    const expectedSignature = computeExtensionPlanSignature(
      persisted.request.subtitles,
      targetLanguage
    );
    if (
      persisted.pipelineVersion !== PIPELINE_VERSION ||
      persisted.planSignature !== expectedSignature
    ) {
      await this.clearOnDemandSessionBestEffort(persisted.id);
      return false;
    }

    const session = await this.executor.createOnDemandSession({
      subtitles: persisted.request.subtitles,
      targetLanguage,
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
    const hydratedRun: ActiveOnDemandRun = {
      session,
      controller: new AbortController(),
      videoId: persisted.request.videoId,
      tabId: request.tabId ?? persisted.request.tabId,
      jobId: persisted.id,
      generation: persisted.generation,
      targetLanguage,
      planSignature: expectedSignature,
      request: persisted.request,
      completedBatches: { ...persisted.completedBatches },
      persistChain: Promise.resolve(),
    };
    this.activeOnDemand = hydratedRun;

    if (session.isComplete()) {
      await this.finalizeOnDemandRun(hydratedRun);
      return true;
    }

    await this.ensureOnDemandPlaybackTime(hydratedRun, request.currentTime);
    return true;
  }

  async cancel(request: BrowserTranslationCancelRequest = {}): Promise<void> {
    try {
      const onDemand = this.activeOnDemand;
      const runVersion = this.runVersion;
      const persistedOnDemand = await this.store.getOnDemandSession().catch(() => null);
      const hasNewerRun = this.runVersion !== runVersion;

      const onDemandVideoId = onDemand?.videoId || persistedOnDemand?.request.videoId;
      const matchesOnDemand = !request.videoId || !onDemandVideoId || request.videoId === onDemandVideoId;

      if (!hasNewerRun && matchesOnDemand) {
        this.disposeActiveOnDemand();
        await this.clearOnDemandSessionBestEffort(persistedOnDemand?.id);
        await this.store.clearProgress();
      }

      if (matchesOnDemand) {
        await this.publisher.notifyOnDemandStopped?.(
          request.tabId ?? onDemand?.tabId ?? persistedOnDemand?.request.tabId,
          request.videoId || onDemandVideoId
        );
      }
    } catch (error) {
      throw new Error(`取消 Translation session 失败: ${extractErrorMessage(error)}`);
    }
  }

  /**
   * 页面刷新或切换视频后，清掉已经结束的失败/完成态，避免残留到下一个观看会话。
   * 进行中的按需会话保持不动。
   */
  async discardSettledProgress(): Promise<void> {
    try {
      if (this.activeOnDemand) return;
      const progress = await this.store.getProgress();
      if (!progress || progress.isTranslating || progress.activeSession) return;
      await this.store.clearProgress();
    } catch (error) {
      throw new Error(`清理已结束的翻译状态失败: ${extractErrorMessage(error)}`);
    }
  }

  async status(request: { videoId?: string; targetLanguage?: string } = {}): Promise<BrowserTranslationStatus> {
    try {
      let progress = await this.store.getProgress();
      const isStale = progress?.isTranslating
        && typeof progress.timestamp === 'number'
        && this.now() - progress.timestamp > 10 * 60 * 1000;

      if (isStale) {
        await this.store.clearProgress();
        progress = null;
      }

      const belongsToRequestedVideo = !request.videoId
        || progress?.videoId === request.videoId;
      const visibleProgress = belongsToRequestedVideo ? progress : null;

      let cachedResult = request.videoId
        ? await this.store.getVideoResult(request.videoId)
        : null;

      if (cachedResult && request.videoId) {
        const versionMismatch = cachedResult.pipelineVersion !== PIPELINE_VERSION;
        const languageMismatch = Boolean(
          request.targetLanguage
          && cachedResult.targetLanguage
          && cachedResult.targetLanguage.toLowerCase() !== request.targetLanguage.toLowerCase()
        );
        if (versionMismatch) {
          await this.store.clearVideoResult(request.videoId).catch(() => {});
          cachedResult = null;
        } else if (languageMismatch) {
          cachedResult = null;
        }
      }

      return {
        isTranslating: Boolean(visibleProgress?.isTranslating),
        progress: visibleProgress,
        cachedResult,
      };
    } catch (error) {
      throw new Error(`读取 Translation session 状态失败: ${extractErrorMessage(error)}`);
    }
  }

  private async ensureOnDemandPlaybackTime(
    run: ActiveOnDemandRun,
    currentTimeSeconds: number
  ): Promise<void> {
    if (this.activeOnDemand !== run || run.controller.signal.aborted) return;

    await run.session.ensurePlaybackTime(currentTimeSeconds, {
      onWindowStart: async (inFlightBatchIndices) => {
        if (this.activeOnDemand !== run || run.controller.signal.aborted) return;
        const completedIndices = run.session.getCompletedBatchIndices();
        await this.saveProgressBestEffort({
          isTranslating: true,
          activeSession: true,
          videoId: run.videoId,
          step: 'translate',
          current: completedIndices.length,
          total: run.session.totalBatches,
          completedBatchIndices: completedIndices,
          inFlightBatchIndices,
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
          });
        } catch {}
      },
      onBatchComplete: async (batchIndex, batchSubtitles, meta) => {
        if (this.activeOnDemand !== run || run.controller.signal.aborted) return;

        run.completedBatches[batchIndex] = batchSubtitles;

        if (!meta.streamed) {
          try {
            await this.publisher.publishPartial(run.tabId, batchSubtitles, {
              runId: run.jobId,
              videoId: run.videoId,
              signal: run.controller.signal,
            });
          } catch {}
        }

        if (meta.isComplete) {
          await this.finalizeOnDemandRun(run);
          return;
        }

        await this.enqueueRunPersist(run, async () => {
          const aggregated = run.session.getAggregatedResult();
          const completedIndices = run.session.getCompletedBatchIndices();
          const inFlightIndices = run.session.getInFlightBatchIndices();
          const isComplete = run.session.isComplete();

          if (run.videoId) {
            await this.store.saveVideoResult(run.videoId, {
              videoId: run.videoId,
              timestamp: new Date(this.now()).toISOString(),
              englishSubtitles: aggregated.english,
              chineseSubtitles: aggregated.chinese,
              isComplete,
              completedBatchIndices: completedIndices,
              totalBatches: meta.totalBatches,
              pipelineVersion: PIPELINE_VERSION,
              planSignature: run.planSignature,
              targetLanguage: run.targetLanguage,
            });
          }
          if (this.activeOnDemand !== run || run.controller.signal.aborted) return;

          await this.saveOnDemandSessionBestEffort(run);
          const stillTranslating = inFlightIndices.length > 0;
          await this.saveProgressBestEffort({
            isTranslating: stillTranslating,
            activeSession: true,
            videoId: run.videoId,
            step: stillTranslating ? 'translate' : 'idle',
            current: completedIndices.length,
            total: meta.totalBatches,
            completedBatchIndices: completedIndices,
            inFlightBatchIndices: inFlightIndices,
            timestamp: this.now(),
          });
        });
      },
      onError: async (error) => {
        if (this.activeOnDemand !== run) return;
        this.disposeActiveOnDemand();
        await this.clearOnDemandSessionBestEffort(run.jobId);
        await this.saveProgressBestEffort({
          isTranslating: false,
          activeSession: false,
          videoId: run.videoId,
          error: extractErrorMessage(error),
          timestamp: this.now(),
        });
      },
    });
  }

  private async finalizeOnDemandRun(run: ActiveOnDemandRun): Promise<void> {
    await this.enqueueRunPersist(run, async () => {
      const aggregated = run.session.getAggregatedResult();
      const completedBatchIndices = run.session.getCompletedBatchIndices();
      if (run.videoId) {
        await this.store.saveVideoResult(run.videoId, {
          videoId: run.videoId,
          timestamp: new Date(this.now()).toISOString(),
          englishSubtitles: aggregated.english,
          chineseSubtitles: aggregated.chinese,
          isComplete: true,
          completedBatchIndices,
          totalBatches: run.session.totalBatches,
          pipelineVersion: PIPELINE_VERSION,
          planSignature: run.planSignature,
          targetLanguage: run.targetLanguage,
        });
      }
      if (this.activeOnDemand !== run || run.controller.signal.aborted) return;
      await this.publisher.publishFinal(run.tabId, aggregated, {
        runId: run.jobId,
        videoId: run.videoId,
        signal: run.controller.signal,
      });
      await this.saveProgressBestEffort({
        isTranslating: false,
        completed: true,
        activeSession: false,
        videoId: run.videoId,
        current: run.session.totalBatches,
        total: run.session.totalBatches,
        completedBatchIndices,
        inFlightBatchIndices: [],
        timestamp: this.now(),
      });
      await this.clearOnDemandSessionBestEffort(run.jobId);
      this.disposeActiveOnDemand();
    });
  }

  private enqueueRunPersist(
    run: ActiveOnDemandRun,
    task: () => Promise<void>
  ): Promise<void> {
    const next = run.persistChain.then(async () => {
      if (this.activeOnDemand !== run || run.controller.signal.aborted) return;
      await task();
    });
    run.persistChain = next.catch(() => {});
    return next;
  }

  private disposeActiveOnDemand(): void {
    if (!this.activeOnDemand) return;
    const current = this.activeOnDemand;
    this.activeOnDemand = null;
    current.controller.abort();
    current.session.dispose();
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

  private async saveOnDemandSessionBestEffort(run: ActiveOnDemandRun): Promise<void> {
    try {
      await this.store.saveOnDemandSession({
        id: run.jobId,
        generation: run.generation,
        pipelineVersion: PIPELINE_VERSION,
        planSignature: run.planSignature,
        request: run.request,
        completedBatches: run.completedBatches,
        updatedAt: this.now(),
      });
    } catch {}
  }

  private async clearOnDemandSessionBestEffort(sessionId?: string): Promise<void> {
    try {
      await this.store.clearOnDemandSession(sessionId);
    } catch {}
  }
}
