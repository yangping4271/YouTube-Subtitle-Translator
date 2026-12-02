import { describe, expect, it, vi } from 'vitest';

import {
  OnDemandTranslationSession,
  prepareOnDemandBatches,
  selectOnDemandBatchWindow,
  type ChatCompletionPort,
} from '../../src/core/translation-session.js';
import {
  BrowserTranslationCoordinator,
  type BrowserOnDemandSessionRecord,
  type BrowserTranslationCoordinatorPublisher,
  type BrowserTranslationCoordinatorStore,
  type ExtensionBilingualSubtitles,
  type ExtensionTranslationExecutor,
  TranslationSessionAdapter,
} from '../../src/extension/translator.js';
import type {
  SubtitleEntry,
  TranslationProgress,
  TranslatorConfig,
  VideoSubtitleData,
} from '../../src/types/index.js';

const testConfig: TranslatorConfig = {
  openaiBaseUrl: 'https://api.example.com/v1',
  openaiApiKey: 'test-key',
  model: 'test-model',
  providerType: 'custom',
  targetLanguage: 'zh',
  threadNum: 3,
  batchSize: 10,
  disableThinking: true,
};

function createMinuteSubtitles(minuteCount: number): SubtitleEntry[] {
  const entries: SubtitleEntry[] = [];
  for (let m = 0; m < minuteCount; m++) {
    const startTime = m * 60_000;
    const endTime = startTime + 50_000;
    entries.push({
      index: m + 1,
      startTime,
      endTime,
      text: `Minute ${m} starts here with enough words to form a dedicated batch.`,
    });
  }
  return entries;
}

function createEchoChatPort(): {
  port: ChatCompletionPort;
  calls: Array<{ systemPrompt: string; userPrompt: string }>;
} {
  const calls: Array<{ systemPrompt: string; userPrompt: string }> = [];
  const port: ChatCompletionPort = {
    callChat: vi.fn(async (systemPrompt, userPrompt) => {
      calls.push({ systemPrompt, userPrompt });
      if (userPrompt.includes('<subtitles>')) {
        const match = userPrompt.match(/<subtitles>([\s\S]*?)<\/subtitles>/);
        const input = JSON.parse(match?.[1] || '{}') as Record<string, string>;
        const output: Record<string, string> = {};
        for (const [k, v] of Object.entries(input)) {
          output[k] = `译:${v}`;
        }
        return JSON.stringify(output);
      }
      return userPrompt;
    }),
  };
  return { port, calls };
}

describe('OnDemandTranslationSession', () => {
  it('直接从第 15 分钟播放时只翻译第 15 分钟附近窗口，不翻译前面的内容', async () => {
    const subtitles = createMinuteSubtitles(25);
    const { batches } = prepareOnDemandBatches(subtitles, 15);
    expect(batches.length).toBe(25);

    const window = selectOnDemandBatchWindow(batches, 15 * 60_000, 90_000, 2);
    expect(window).toEqual({
      primaryIndex: 15,
      windowIndices: [15, 16],
    });

    const { port } = createEchoChatPort();
    const session = new OnDemandTranslationSession(testConfig, port, {
      subtitles,
      batchMaxWords: 15,
      lookaheadMs: 90_000,
      maxWindowBatches: 2,
    });

    const completed: number[] = [];
    await session.ensurePlaybackTime(15 * 60_000, {
      onBatchComplete: (batchIndex) => {
        completed.push(batchIndex);
      },
    });

    expect(completed.sort((a, b) => a - b)).toEqual([15, 16]);
    expect(session.getCompletedBatchIndices()).toEqual([15, 16]);
    expect(session.isComplete()).toBe(false);

    const callsAfterFirstWindow = vi.mocked(port.callChat).mock.calls.length;
    // 再次同步仍在已翻窗口内的时间点不会重复调用 LLM
    await session.ensurePlaybackTime(15 * 60_000 + 10_000);
    expect(vi.mocked(port.callChat).mock.calls.length).toBe(callsAfterFirstWindow);
  });

  it('拖动进度条离开旧窗口时立即中止旧窗口在途请求，并保留已完成批次', async () => {
    const subtitles = createMinuteSubtitles(20);
    const abortedPrompts: string[] = [];
    let releaseSlowBatch!: () => void;
    let slowBatchStarted!: () => void;
    const slowStartedPromise = new Promise<void>((resolve) => {
      slowBatchStarted = resolve;
    });
    const slowBatchGate = new Promise<void>((resolve) => {
      releaseSlowBatch = resolve;
    });

    const port: ChatCompletionPort = {
      callChat: vi.fn(async (_systemPrompt, userPrompt, options) => {
        if (userPrompt.includes('Minute 2 ')) {
          slowBatchStarted();
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              abortedPrompts.push(userPrompt);
              const err = new Error('翻译已取消');
              err.name = 'AbortError';
              reject(err);
            };
            if (options?.signal?.aborted) {
              onAbort();
              return;
            }
            options?.signal?.addEventListener('abort', onAbort);
            void slowBatchGate.then(() => {
              options?.signal?.removeEventListener('abort', onAbort);
              resolve();
            });
          });
        }

        if (userPrompt.includes('<subtitles>')) {
          const match = userPrompt.match(/<subtitles>([\s\S]*?)<\/subtitles>/);
          const input = JSON.parse(match?.[1] || '{}') as Record<string, string>;
          const output: Record<string, string> = {};
          for (const [k, v] of Object.entries(input)) {
            output[k] = `译:${v}`;
          }
          return JSON.stringify(output);
        }
        return userPrompt;
      }),
    };

    const session = new OnDemandTranslationSession(testConfig, port, {
      subtitles,
      batchMaxWords: 15,
      lookaheadMs: 0,
      maxWindowBatches: 1,
    });

    // 先完成第 0 分钟
    await session.ensurePlaybackTime(0);
    expect(session.getCompletedBatchIndices()).toEqual([0]);

    // 启动第 2 分钟（卡住）
    const slowRun = session.ensurePlaybackTime(2 * 60_000);
    await slowStartedPromise;

    // 立刻跳到第 15 分钟：第 2 分钟在途请求应被中止，第 15 分钟完成
    await session.ensurePlaybackTime(15 * 60_000);
    releaseSlowBatch();
    await slowRun;

    expect(abortedPrompts.length).toBeGreaterThan(0);
    expect(session.getCompletedBatchIndices()).toEqual([0, 15]);
  });
});

describe('BrowserTranslationCoordinator on-demand lifecycle & SW wake recovery', () => {
  function createCoordinatorHarness() {
    let progress: TranslationProgress | null = null;
    let onDemandSession: BrowserOnDemandSessionRecord | null = null;
    const cachedResults = new Map<string, VideoSubtitleData>();

    const store: BrowserTranslationCoordinatorStore = {
      getProgress: vi.fn(async () => progress),
      saveProgress: vi.fn(async (p) => { progress = p; }),
      clearProgress: vi.fn(async () => { progress = null; }),
      getVideoResult: vi.fn(async (videoId) => cachedResults.get(videoId) || null),
      saveVideoResult: vi.fn(async (videoId, result) => { cachedResults.set(videoId, result); }),
      clearVideoResult: vi.fn(async (videoId) => { cachedResults.delete(videoId); }),
      getOnDemandSession: vi.fn(async () => onDemandSession),
      saveOnDemandSession: vi.fn(async (s) => { onDemandSession = s; }),
      clearOnDemandSession: vi.fn(async () => { onDemandSession = null; }),
    };

    const publisher: BrowserTranslationCoordinatorPublisher = {
      clear: vi.fn(async () => undefined),
      publishPartial: vi.fn(async () => undefined),
      publishFinal: vi.fn(async () => undefined),
      notifyOnDemandStopped: vi.fn(async () => undefined),
    };

    const { port } = createEchoChatPort();
    const executor: ExtensionTranslationExecutor = {
      createOnDemandSession: async (request) => {
        const coreSubtitles = request.subtitles.map((s, idx) => ({
          index: idx + 1,
          startTime: Math.round(s.startTime * 1000),
          endTime: Math.round(s.endTime * 1000),
          text: s.text,
        }));
        const initialCompleted = request.initialCompletedBatches
          ? Object.fromEntries(
            Object.entries(request.initialCompletedBatches).map(([k, v]) => [
              Number(k),
              {
                english: v.english.map((e, i) => ({
                  index: i + 1,
                  startTime: Math.round(e.startTime * 1000),
                  endTime: Math.round(e.endTime * 1000),
                  text: e.text,
                })),
                chinese: v.chinese.map((e, i) => ({
                  index: i + 1,
                  startTime: Math.round(e.startTime * 1000),
                  endTime: Math.round(e.endTime * 1000),
                  text: e.text,
                })),
              },
            ])
          )
          : undefined;
        const session = new OnDemandTranslationSession(testConfig, port, {
          subtitles: coreSubtitles,
          batchMaxWords: 15,
          lookaheadMs: 0,
          maxWindowBatches: 1,
          initialCompletedBatches: initialCompleted,
        });
        const toExt = (res: { english: SubtitleEntry[]; chinese: SubtitleEntry[] }): ExtensionBilingualSubtitles => ({
          english: res.english.map((e) => ({ startTime: e.startTime / 1000, endTime: e.endTime / 1000, text: e.text })),
          chinese: res.chinese.map((e) => ({ startTime: e.startTime / 1000, endTime: e.endTime / 1000, text: e.text })),
        });
        return {
          get totalBatches() { return session.totalBatches; },
          get hasInFlight() { return session.hasInFlight; },
          isComplete: () => session.isComplete(),
          getCompletedBatchIndices: () => session.getCompletedBatchIndices(),
          getInFlightBatchIndices: () => session.getInFlightBatchIndices(),
          getAggregatedResult: () => toExt(session.getAggregatedResult()),
          ensurePlaybackTime: (sec, obs = {}) => session.ensurePlaybackTime(Math.round(sec * 1000), {
            onWindowStart: obs.onWindowStart,
            onPartialResult: obs.onPartialResult ? (p, s) => obs.onPartialResult?.(toExt(p), s) : undefined,
            onBatchComplete: obs.onBatchComplete ? (i, b, m) => obs.onBatchComplete?.(i, toExt(b), m) : undefined,
            onError: obs.onError,
          }),
          dispose: () => session.dispose(),
        };
      },
    };

    return {
      store,
      publisher,
      executor,
      port,
      createCoordinator: () => new BrowserTranslationCoordinator(executor, store, publisher),
    };
  }

  it('按需启动后持久化状态，SW 重建后可通过 syncPlaybackTime 无感恢复并继续翻译新进度', async () => {
    const harness = createCoordinatorHarness();
    const coordinator1 = harness.createCoordinator();

    const subtitles = createMinuteSubtitles(10).map((s) => ({
      startTime: s.startTime / 1000,
      endTime: s.endTime / 1000,
      text: s.text,
    }));

    await coordinator1.start({
      videoId: 'vid-ondemand',
      tabId: 9,
      subtitles,
      currentTime: 5 * 60, // 直接从第 5 分钟开始
    });

    const cachedAfterStart = await harness.store.getVideoResult('vid-ondemand');
    expect(cachedAfterStart).toMatchObject({
      videoId: 'vid-ondemand',
      isComplete: false,
      completedBatchIndices: [5],
      totalBatches: 10,
    });
    expect(harness.publisher.clear).toHaveBeenCalledTimes(1);

    // 模拟 MV3 Service Worker 被回收后新建 coordinator
    const coordinator2 = harness.createCoordinator();
    const synced = await coordinator2.syncPlaybackTime({
      videoId: 'vid-ondemand',
      tabId: 9,
      currentTime: 8 * 60, // 拖到第 8 分钟
    });

    expect(synced).toBe(true);
    // 唤醒恢复不能清空页面已显示的字幕
    expect(harness.publisher.clear).toHaveBeenCalledTimes(1);

    const cachedAfterSeek = await harness.store.getVideoResult('vid-ondemand');
    expect(cachedAfterSeek?.completedBatchIndices).toEqual([5, 8]);
    expect(cachedAfterSeek?.isComplete).toBe(false);

    // 停止按需翻译：清理会话并通知前端，但不擦除已翻译的字幕缓存
    await coordinator2.cancel({ videoId: 'vid-ondemand', tabId: 9 });
    expect(harness.publisher.notifyOnDemandStopped).toHaveBeenCalledWith(9, 'vid-ondemand');
    expect(await harness.store.getOnDemandSession?.()).toBeNull();
    expect(await harness.store.getVideoResult('vid-ondemand')).not.toBeNull();
  });

  it('同条数但换源字幕时签名失配，拒绝复用旧会话；缺版本旧缓存按未命中并清理', async () => {
    const harness = createCoordinatorHarness();
    const coordinator = harness.createCoordinator();

    const subtitlesV1 = createMinuteSubtitles(4).map((s) => ({
      startTime: s.startTime / 1000,
      endTime: s.endTime / 1000,
      text: s.text,
    }));
    const subtitlesV2 = subtitlesV1.map((s, idx) => ({
      ...s,
      text: idx === 0 ? 'Different caption track with same entry count.' : s.text,
    }));

    await coordinator.start({
      videoId: 'vid-sig',
      tabId: 1,
      subtitles: subtitlesV1,
      currentTime: 0,
      apiConfig: { llmModel: 'model-a', openaiBaseUrl: 'https://api.example.com/v1', openaiApiKey: 'k' },
    });
    expect((await harness.store.getVideoResult('vid-sig'))?.completedBatchIndices).toEqual([0]);

    // 换了相同条数但内容不同的字幕源：应重新建会话，不能复用 batch 0
    const coordinator2 = harness.createCoordinator();
    await coordinator2.start({
      videoId: 'vid-sig',
      tabId: 1,
      subtitles: subtitlesV2,
      currentTime: 60,
      apiConfig: { llmModel: 'model-b', openaiBaseUrl: 'https://api.example.com/v1', openaiApiKey: 'k' },
    });
    expect((await harness.store.getVideoResult('vid-sig'))?.completedBatchIndices).toEqual([1]);

    // 写入缺少 pipelineVersion 的旧版缓存，status() 应按未命中处理并清理
    await harness.store.saveVideoResult('vid-legacy', {
      videoId: 'vid-legacy',
      timestamp: new Date().toISOString(),
      englishSubtitles: [{ startTime: 0, endTime: 2, text: 'old' }],
      chineseSubtitles: [{ startTime: 0, endTime: 2, text: '旧' }],
      isComplete: true,
    });
    const legacyStatus = await coordinator2.status({ videoId: 'vid-legacy' });
    expect(legacyStatus.cachedResult).toBeNull();
    expect(harness.store.clearVideoResult).toHaveBeenCalledWith('vid-legacy');
  });

  it('TranslationSessionAdapter 暴露 createOnDemandSession', () => {
    expect(typeof TranslationSessionAdapter.prototype.createOnDemandSession).toBe('function');
  });
});
