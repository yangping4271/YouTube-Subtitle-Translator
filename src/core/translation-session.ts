/**
 * 按需翻译会话 - 整合本地无损预规划、局部稀疏断句、全局并发控制、窗口调度、双轨联合分屏与结果聚合
 */

import { normalizeConcurrency } from '../utils/concurrency.js';
import {
  createCancellationError,
  createLinkedCancellationScope,
  type CancellationSignal,
} from '../utils/cancellation.js';
import { layoutBilingualBatch } from './display-layout.js';
import {
  computePlanSignature,
  createSourceDocument,
  PIPELINE_VERSION,
  type SourceDocument,
  type SourceSpan,
} from './source-document.js';
import {
  ON_DEMAND_BATCH_MAX_DURATION_MS,
  planTranslationBatches,
  resolveBatchSpans,
  type PlannedBatch,
} from './splitter.js';
import { Translator } from './translator.js';
import type {
  ChatOptions,
  TranslatorConfig,
  SubtitleEntry,
  TranslatedEntry,
  BilingualSubtitles,
  TranslationContext,
} from '../types/index.js';

// 按需模式采用较小均匀批次，跳播任意位置都能快速出字。
export const ON_DEMAND_BATCH_MAX_WORDS = 120;
export const ON_DEMAND_LOOKAHEAD_MS = 90_000;
export const ON_DEMAND_MAX_WINDOW_BATCHES = 3;

interface PendingChatRequest {
  cancelled: boolean;
  resolve: () => void;
  cleanup: () => void;
}

/**
 * 把并发配置收敛为所有 Chat 请求共享的全局上限。
 * 外层稀疏断句、批量翻译和单条兜底翻译都必须经过这里，避免并发层叠加。
 */
class ChatRequestGate {
  private active = 0;
  private readonly waiters: PendingChatRequest[] = [];
  private readonly registrations = new Map<number, number>();
  private nextRegistrationId = 0;

  register(limit: number): () => void {
    const registrationId = this.nextRegistrationId++;
    this.registrations.set(registrationId, normalizeConcurrency(limit));
    this.drainWaiters();

    return () => {
      this.registrations.delete(registrationId);
      this.drainWaiters();
    };
  }

  private getLimit(): number {
    if (this.registrations.size === 0) return 1;
    return Math.min(...this.registrations.values());
  }

  private acquire(signal?: CancellationSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createCancellationError('翻译已取消'));
    }

    if (this.active < this.getLimit()) {
      this.active++;
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const pending: PendingChatRequest = {
        cancelled: false,
        resolve,
        cleanup: () => {},
      };

      const onAbort = (): void => {
        if (pending.cancelled) return;
        pending.cancelled = true;
        pending.cleanup();
        reject(createCancellationError('翻译已取消'));
      };

      pending.cleanup = () => signal?.removeEventListener('abort', onAbort);
      signal?.addEventListener('abort', onAbort);
      this.waiters.push(pending);
    });
  }

  private drainWaiters(): void {
    while (this.active < this.getLimit() && this.waiters.length > 0) {
      const pending = this.waiters.shift();
      if (!pending || pending.cancelled) continue;

      pending.cleanup();
      pending.resolve();
      this.active++;
    }
  }

  private release(): void {
    this.active--;
    this.drainWaiters();
  }

  async run<T>(task: () => Promise<T>, signal?: CancellationSignal): Promise<T> {
    await this.acquire(signal);

    try {
      if (signal?.aborted) {
        throw createCancellationError('翻译已取消');
      }
      return await task();
    } finally {
      this.release();
    }
  }
}

// 所有 provider、host 和 model 共用一个 gate。
// 切换视频或配置时，旧 session 尚未退出的请求仍计入同一总并发预算。
const sharedChatRequestGate = new ChatRequestGate();

function registerSharedChatRequestGate(
  limit: number
): { gate: ChatRequestGate; release: () => void } {
  return {
    gate: sharedChatRequestGate,
    release: sharedChatRequestGate.register(limit),
  };
}

export interface ChatCompletionPort {
  callChat(
    systemPrompt: string,
    userPrompt: string,
    options?: ChatOptions
  ): Promise<string>;
}

export type PreparedTranslationBatch = PlannedBatch;

export interface OnDemandTranslationPlan {
  document: SourceDocument;
  batches: PreparedTranslationBatch[];
  planSignature: string;
  pipelineVersion: number;
}

export interface OnDemandBatchWindow {
  windowIndices: number[];
  primaryIndex: number | null;
}

export interface OnDemandTranslationRequest {
  subtitles: SubtitleEntry[];
  context?: TranslationContext;
  initialCompletedBatches?: Record<number, BilingualSubtitles>;
  batchMaxWords?: number;
  batchMaxDurationMs?: number;
  lookaheadMs?: number;
  maxWindowBatches?: number;
}

export interface OnDemandBatchCompleteMeta {
  completedCount: number;
  totalBatches: number;
  isComplete: boolean;
  streamed: boolean;
  completedBatchIndices: number[];
  inFlightBatchIndices: number[];
}

export interface OnDemandTranslationObserver {
  onWindowStart?: (inFlightBatchIndices: number[]) => Promise<void> | void;
  onPartialResult?: (
    partial: BilingualSubtitles,
    signal?: CancellationSignal
  ) => Promise<void> | void;
  onBatchComplete?: (
    batchIndex: number,
    batchSubtitles: BilingualSubtitles,
    meta: OnDemandBatchCompleteMeta
  ) => Promise<void> | void;
  onError?: (error: Error) => Promise<void> | void;
}

/**
 * 本地确定性预规划与固定分批（零 LLM 调用）。
 * 无论用户从哪一分钟开始看或反复拖动进度条，批次边界始终一致。
 */
export function prepareOnDemandBatches(
  subtitles: SubtitleEntry[],
  maxWords: number = ON_DEMAND_BATCH_MAX_WORDS,
  maxDurationMs: number = ON_DEMAND_BATCH_MAX_DURATION_MS,
  targetLanguage: string = 'zh'
): OnDemandTranslationPlan {
  const document = createSourceDocument(subtitles);
  if (document.tokens.length === 0) {
    throw new Error('SRT文件为空，无法进行翻译');
  }

  const batches = planTranslationBatches(document, maxWords, maxDurationMs);
  const planSignature = computePlanSignature(document, targetLanguage);

  return {
    document,
    batches,
    planSignature,
    pipelineVersion: PIPELINE_VERSION,
  };
}

/**
 * 根据当前播放时间（毫秒）计算需要覆盖的按需翻译窗口。
 * 优先覆盖当前时间所在（或即将到来）的批次，并向前预读 lookaheadMs 内的若干批次。
 */
export function selectOnDemandBatchWindow(
  batches: PreparedTranslationBatch[],
  currentTimeMs: number,
  lookaheadMs: number = ON_DEMAND_LOOKAHEAD_MS,
  maxBatches: number = ON_DEMAND_MAX_WINDOW_BATCHES
): OnDemandBatchWindow {
  if (batches.length === 0 || maxBatches <= 0) {
    return { windowIndices: [], primaryIndex: null };
  }

  const safeTimeMs = Math.max(0, Number.isFinite(currentTimeMs) ? currentTimeMs : 0);
  const primaryIndex = batches.findIndex((batch) => batch.endTime > safeTimeMs);
  if (primaryIndex === -1) {
    return { windowIndices: [], primaryIndex: null };
  }

  const windowIndices: number[] = [primaryIndex];
  const horizonMs = safeTimeMs + Math.max(0, lookaheadMs);

  for (
    let idx = primaryIndex + 1;
    idx < batches.length && windowIndices.length < maxBatches;
    idx++
  ) {
    if (batches[idx].startTime <= horizonMs) {
      windowIndices.push(idx);
    } else {
      break;
    }
  }

  return { windowIndices, primaryIndex };
}

/**
 * 按需翻译会话：按播放进度动态翻译当前窗口，跳播时中止离开窗口的在途请求，
 * 并缓存已翻批次以便回看和增量聚合。
 */
export class OnDemandTranslationSession {
  private readonly plan: OnDemandTranslationPlan;
  private readonly completedBatches = new Map<number, BilingualSubtitles>();
  private readonly inFlight = new Map<
    number,
    { scope: ReturnType<typeof createLinkedCancellationScope>; promise: Promise<void> }
  >();
  private readonly sessionScope = createLinkedCancellationScope();
  private readonly normalizedConcurrency: number;
  private readonly lookaheadMs: number;
  private readonly maxWindowBatches: number;
  private readonly translator: Translator;
  private readonly gatedChatCompletion: ChatCompletionPort;
  private gateRelease: (() => void) | null = null;
  private activeBatchCount = 0;
  private disposed = false;

  constructor(
    private readonly config: TranslatorConfig,
    private readonly chatCompletion: ChatCompletionPort,
    private readonly request: OnDemandTranslationRequest
  ) {
    this.plan = prepareOnDemandBatches(
      request.subtitles,
      request.batchMaxWords ?? ON_DEMAND_BATCH_MAX_WORDS,
      request.batchMaxDurationMs ?? ON_DEMAND_BATCH_MAX_DURATION_MS,
      config.targetLanguage
    );
    this.normalizedConcurrency = normalizeConcurrency(config.threadNum);
    this.lookaheadMs = request.lookaheadMs ?? ON_DEMAND_LOOKAHEAD_MS;
    this.maxWindowBatches = request.maxWindowBatches ?? ON_DEMAND_MAX_WINDOW_BATCHES;

    if (request.initialCompletedBatches) {
      for (const [rawIndex, subtitles] of Object.entries(request.initialCompletedBatches)) {
        const index = Number(rawIndex);
        if (Number.isInteger(index) && index >= 0 && index < this.plan.batches.length) {
          this.completedBatches.set(index, subtitles);
        }
      }
    }

    this.gatedChatCompletion = {
      callChat: (systemPrompt, userPrompt, options = {}) => sharedChatRequestGate.run(
        () => this.chatCompletion.callChat(systemPrompt, userPrompt, options),
        options.signal
      ),
    };
    this.translator = new Translator(this.gatedChatCompletion, this.config);
  }

  get totalBatches(): number {
    return this.plan.batches.length;
  }

  get planSignature(): string {
    return this.plan.planSignature;
  }

  get pipelineVersion(): number {
    return this.plan.pipelineVersion;
  }

  get hasInFlight(): boolean {
    return this.inFlight.size > 0;
  }

  isComplete(): boolean {
    return this.plan.batches.length > 0 && this.completedBatches.size >= this.plan.batches.length;
  }

  getCompletedBatchIndices(): number[] {
    return Array.from(this.completedBatches.keys()).sort((a, b) => a - b);
  }

  getInFlightBatchIndices(): number[] {
    return Array.from(this.inFlight.keys()).sort((a, b) => a - b);
  }

  /**
   * 两条轨道独立聚合与编号，支持中英分屏条数不等（如 1:2、2:1、1:3）。
   */
  getAggregatedResult(): BilingualSubtitles {
    const english: SubtitleEntry[] = [];
    const chinese: SubtitleEntry[] = [];
    for (const index of this.getCompletedBatchIndices()) {
      const batch = this.completedBatches.get(index);
      if (!batch) continue;
      for (const entry of batch.english) {
        english.push({ ...entry, index: english.length + 1 });
      }
      for (const entry of batch.chinese) {
        chinese.push({ ...entry, index: chinese.length + 1 });
      }
    }
    return { english, chinese };
  }

  /**
   * 同步当前播放时间（毫秒），按需触发当前窗口内尚未翻译的批次；
   * 离开新窗口的在途批次会被立即取消，释放并发槽和 token。
   */
  async ensurePlaybackTime(
    currentTimeMs: number,
    observer: OnDemandTranslationObserver = {}
  ): Promise<void> {
    if (this.disposed) return;

    const { windowIndices, primaryIndex } = selectOnDemandBatchWindow(
      this.plan.batches,
      currentTimeMs,
      this.lookaheadMs,
      this.maxWindowBatches
    );
    const windowSet = new Set(windowIndices);

    // 取消离开新播放窗口的在途请求（如拖动进度条跳过大片未看内容）。
    for (const [batchIndex, entry] of Array.from(this.inFlight.entries())) {
      if (!windowSet.has(batchIndex)) {
        entry.scope.abort();
        this.inFlight.delete(batchIndex);
      }
    }

    const toLaunch = windowIndices.filter(
      (idx) => !this.completedBatches.has(idx) && !this.inFlight.has(idx)
    );
    if (toLaunch.length === 0) {
      return;
    }

    const entriesToRun: Array<{
      batch: PreparedTranslationBatch;
      entry: { scope: ReturnType<typeof createLinkedCancellationScope>; promise: Promise<void> };
      isPrimary: boolean;
    }> = [];

    for (const batchIndex of toLaunch) {
      const batch = this.plan.batches[batchIndex];
      const batchScope = createLinkedCancellationScope(this.sessionScope.signal);
      const entry = {
        scope: batchScope,
        promise: Promise.resolve(),
      };
      this.inFlight.set(batchIndex, entry);
      entriesToRun.push({ batch, entry, isPrimary: batchIndex === primaryIndex });
    }

    try {
      await observer.onWindowStart?.(this.getInFlightBatchIndices());
    } catch {}

    const promises: Promise<void>[] = [];
    for (const { batch, entry, isPrimary } of entriesToRun) {
      const taskPromise = this.runSingleBatch(batch, entry, isPrimary, observer);
      entry.promise = taskPromise;

      const wrapped = taskPromise.finally(() => {
        if (this.inFlight.get(batch.index) === entry) {
          this.inFlight.delete(batch.index);
        }
        entry.scope.dispose();
      });
      promises.push(wrapped);
    }

    await Promise.allSettled(promises);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.inFlight.values()) {
      entry.scope.abort();
    }
    this.inFlight.clear();
    this.sessionScope.abort();
    this.sessionScope.dispose();
    this.releaseGateIfNeeded(true);
  }

  private acquireGate(): void {
    this.activeBatchCount++;
    if (!this.gateRelease) {
      this.gateRelease = registerSharedChatRequestGate(this.normalizedConcurrency).release;
    }
  }

  private releaseGateIfNeeded(force = false): void {
    if (!force) {
      this.activeBatchCount = Math.max(0, this.activeBatchCount - 1);
    } else {
      this.activeBatchCount = 0;
    }
    if (this.activeBatchCount === 0 && this.gateRelease) {
      const release = this.gateRelease;
      this.gateRelease = null;
      release();
    }
  }

  private async runSingleBatch(
    batch: PreparedTranslationBatch,
    entry: { scope: ReturnType<typeof createLinkedCancellationScope>; promise: Promise<void> },
    streamPartial: boolean,
    observer: OnDemandTranslationObserver
  ): Promise<void> {
    const signal = entry.scope.signal;
    const batchNumber = batch.index + 1;
    this.acquireGate();

    try {
      if (signal.aborted || this.disposed) return;

      const batchSpans = await resolveBatchSpans(
        this.plan.document,
        batch,
        this.gatedChatCompletion,
        batchNumber,
        signal
      );

      if (signal.aborted || this.disposed) return;

      const subtitles = await this.translateBatchSpans(
        batchSpans,
        batch.nextBatchStartTime,
        batchNumber,
        signal,
        streamPartial && Boolean(observer.onPartialResult)
          ? async (partial, partialSignal) => {
            const effectiveSignal = partialSignal || signal;
            if (effectiveSignal.aborted || this.disposed) return;
            try {
              await observer.onPartialResult?.(partial, effectiveSignal);
            } catch {}
          }
          : undefined
      );

      if (signal.aborted || this.disposed) return;

      if (this.inFlight.get(batch.index) === entry) {
        this.inFlight.delete(batch.index);
      }
      this.completedBatches.set(batch.index, subtitles);
      try {
        await observer.onBatchComplete?.(batch.index, subtitles, {
          completedCount: this.completedBatches.size,
          totalBatches: this.plan.batches.length,
          isComplete: this.isComplete(),
          streamed: streamPartial && Boolean(observer.onPartialResult),
          completedBatchIndices: this.getCompletedBatchIndices(),
          inFlightBatchIndices: this.getInFlightBatchIndices(),
        });
      } catch {}
    } catch (error) {
      if (
        signal.aborted ||
        this.disposed ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        return;
      }

      // 发生非取消错误（如鉴权/额度/网络最终失败）时中止同批其他在途请求，避免继续撞墙。
      for (const [otherIndex, otherEntry] of Array.from(this.inFlight.entries())) {
        if (otherIndex !== batch.index) {
          otherEntry.scope.abort();
          this.inFlight.delete(otherIndex);
        }
      }

      try {
        await observer.onError?.(
          error instanceof Error ? error : new Error(String(error))
        );
      } catch {}
    } finally {
      this.releaseGateIfNeeded();
    }
  }

  private async translateBatchSpans(
    spans: SourceSpan[],
    nextBatchStartTimeMs: number | null,
    batchNumber: number,
    signal: CancellationSignal,
    onPartialResult?: (
      partial: BilingualSubtitles,
      signal?: CancellationSignal
    ) => Promise<void> | void
  ): Promise<BilingualSubtitles> {
    if (spans.length === 0) {
      return { english: [], chinese: [] };
    }

    const batchLabel = `按需批次${batchNumber}`;
    const translationBatchSize = Math.max(1, Math.floor(this.config.batchSize));
    const chunks: Array<{
      start: number;
      chunk: SourceSpan[];
      chunkLabel: string;
      nextBoundaryStartTimeMs: number | null;
    }> = [];
    const chunkTotal = Math.ceil(spans.length / translationBatchSize);

    for (let start = 0; start < spans.length; start += translationBatchSize) {
      const end = Math.min(start + translationBatchSize, spans.length);
      const chunkIndex = Math.floor(start / translationBatchSize) + 1;
      chunks.push({
        start,
        chunk: spans.slice(start, end),
        chunkLabel: chunkTotal > 1 ? `${batchLabel}-${chunkIndex}/${chunkTotal}` : batchLabel,
        nextBoundaryStartTimeMs: end < spans.length ? spans[end].startTime : nextBatchStartTimeMs,
      });
    }

    const siblingScope = createLinkedCancellationScope(signal);
    const siblingSignal = siblingScope.signal;
    let siblingFailed = false;

    try {
      const translatedChunks = await Promise.all(chunks.map(async ({
        start,
        chunk,
        chunkLabel,
        nextBoundaryStartTimeMs: chunkNextBoundaryMs,
      }) => {
        try {
          if (siblingSignal.aborted) {
            throw createCancellationError('翻译已取消');
          }

          const subtitleMap: Record<string, string> = {};
          for (let i = 0; i < chunk.length; i++) {
            subtitleMap[String(i + 1)] = chunk[i].text;
          }

          const translatedChunk = await this.translator.translate(
            subtitleMap,
            this.request.context,
            chunkLabel,
            siblingSignal,
            this.config.threadNum,
            { normalizePunctuation: false }
          );

          if (onPartialResult && !siblingFailed && !siblingSignal.aborted) {
            const partialLayout = layoutBilingualBatch(
              this.plan.document,
              pairSpansWithTranslations(chunk, translatedChunk),
              this.config.targetLanguage,
              chunkNextBoundaryMs
            );
            await onPartialResult(partialLayout, siblingSignal);
          }

          return { start, translatedChunk };
        } catch (error) {
          if (!siblingFailed) {
            siblingFailed = true;
            siblingScope.abort();
          }
          throw error;
        }
      }));

      const translated: TranslatedEntry[] = [];
      for (const { start, translatedChunk } of translatedChunks) {
        translated.push(...translatedChunk.map((entry) => ({
          ...entry,
          index: start + entry.index,
        })));
      }
      translated.sort((a, b) => a.index - b.index);

      return layoutBilingualBatch(
        this.plan.document,
        pairSpansWithTranslations(spans, translated),
        this.config.targetLanguage,
        nextBatchStartTimeMs
      );
    } finally {
      siblingScope.dispose();
      siblingScope.abort();
    }
  }
}

function pairSpansWithTranslations(
  spans: SourceSpan[],
  translatedEntries: TranslatedEntry[]
): Array<{ span: SourceSpan; rawTranslation: string }> {
  return spans.map((span, i) => ({
    span,
    rawTranslation: translatedEntries[i]?.translation ?? '',
  }));
}
