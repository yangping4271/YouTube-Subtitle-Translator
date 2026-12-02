import { describe, expect, it, vi } from 'vitest';

import {
  BrowserTranslationCoordinator,
  type BrowserOnDemandSessionRecord,
  type BrowserTranslationCoordinatorPublisher,
  type BrowserTranslationCoordinatorStore,
  type ExtensionBilingualSubtitles,
  type ExtensionOnDemandObserver,
  type ExtensionOnDemandSession,
  type ExtensionTranslationExecutor,
} from '../../src/extension/translator.js';
import { PIPELINE_VERSION } from '../../src/core/source-document.js';
import type { TranslationProgress, VideoSubtitleData } from '../../src/types/index.js';

const translatedResult: ExtensionBilingualSubtitles = {
  english: [{ startTime: 1, endTime: 2, text: 'hello' }],
  chinese: [{ startTime: 1, endTime: 2, text: '你好' }],
};

function createHarness(now: () => number = () => Date.now()) {
  let progress: TranslationProgress | null = null;
  let onDemandSession: BrowserOnDemandSessionRecord | null = null;
  const cachedResults = new Map<string, VideoSubtitleData>();

  const defaultSessionFactory = (
    onEnsure?: (sec: number, obs: ExtensionOnDemandObserver, sessionState: { disposed: boolean; completed: number[] }) => Promise<void>,
    totalBatches = 1
  ): ExtensionOnDemandSession => {
    const state = { disposed: false, completed: [] as number[] };
    return {
      get totalBatches() { return totalBatches; },
      get hasInFlight() { return false; },
      isComplete: () => state.completed.length >= totalBatches,
      getCompletedBatchIndices: () => [...state.completed],
      getInFlightBatchIndices: () => [],
      getAggregatedResult: () => translatedResult,
      ensurePlaybackTime: vi.fn(async (sec, obs = {}) => {
        if (onEnsure) {
          await onEnsure(sec, obs, state);
          return;
        }
        await obs.onWindowStart?.([0]);
        await obs.onPartialResult?.(translatedResult);
        state.completed = [0];
        await obs.onBatchComplete?.(0, translatedResult, {
          completedCount: 1,
          totalBatches,
          isComplete: totalBatches <= 1,
          streamed: true,
          completedBatchIndices: [0],
          inFlightBatchIndices: [],
        });
      }),
      dispose: vi.fn(() => { state.disposed = true; }),
    };
  };

  const executor: ExtensionTranslationExecutor = {
    createOnDemandSession: vi.fn(async () => defaultSessionFactory()),
  };

  const store: BrowserTranslationCoordinatorStore = {
    getProgress: vi.fn(async () => progress),
    saveProgress: vi.fn(async (nextProgress) => { progress = nextProgress; }),
    clearProgress: vi.fn(async () => { progress = null; }),
    getVideoResult: vi.fn(async (videoId) => cachedResults.get(videoId) || null),
    saveVideoResult: vi.fn(async (videoId, result) => { cachedResults.set(videoId, result); }),
    clearVideoResult: vi.fn(async (videoId) => { cachedResults.delete(videoId); }),
    getOnDemandSession: vi.fn(async () => onDemandSession),
    saveOnDemandSession: vi.fn(async (record) => { onDemandSession = record; }),
    clearOnDemandSession: vi.fn(async () => { onDemandSession = null; }),
  };

  const publisher: BrowserTranslationCoordinatorPublisher = {
    clear: vi.fn(async () => undefined),
    publishPartial: vi.fn(async () => undefined),
    publishFinal: vi.fn(async () => undefined),
    notifyOnDemandStopped: vi.fn(async () => undefined),
  };

  return {
    executor,
    store,
    publisher,
    defaultSessionFactory,
    session: new BrowserTranslationCoordinator(executor, store, publisher, now),
  };
}

describe('BrowserTranslationCoordinator interface', () => {
  it('start 规范化请求、持久化按需会话、发布 partial 并在全部完成时收尾', async () => {
    const { executor, store, publisher, session } = createHarness();

    await session.start({
      videoId: 'video-1',
      tabId: 42,
      subtitles: [{ startTime: 1, endTime: 2, text: 'hello' }],
      targetLanguage: 'zh',
      videoInfo: {
        title: 'Popup title',
        description: 'Description',
        aiSummary: 'Summary',
      },
    });

    expect(store.clearVideoResult).toHaveBeenCalledWith('video-1');
    expect(publisher.clear).toHaveBeenCalledWith(
      42,
      expect.objectContaining({
        type: 'activate',
        runId: expect.any(String),
        generation: expect.any(Number),
      })
    );
    expect(store.saveOnDemandSession).toHaveBeenCalledWith(expect.objectContaining({
      generation: expect.any(Number),
    }));
    expect(executor.createOnDemandSession).toHaveBeenCalledWith(
      expect.objectContaining({
        context: {
          videoTitle: 'Popup title',
          videoDescription: 'Description',
          aiSummary: 'Summary',
        },
      })
    );
    expect(publisher.publishPartial).toHaveBeenCalledWith(
      42,
      translatedResult,
      expect.objectContaining({
        runId: expect.any(String),
        videoId: 'video-1',
        signal: expect.any(AbortSignal),
      })
    );
    expect(store.saveVideoResult).toHaveBeenCalledWith(
      'video-1',
      expect.objectContaining({
        videoId: 'video-1',
        englishSubtitles: translatedResult.english,
        chineseSubtitles: translatedResult.chinese,
        isComplete: true,
      })
    );
    expect(publisher.publishFinal).toHaveBeenCalledOnce();
    expect(store.saveProgress).toHaveBeenLastCalledWith(expect.objectContaining({
      isTranslating: false,
      completed: true,
      videoId: 'video-1',
    }));
    expect(store.clearOnDemandSession).toHaveBeenCalledOnce();
  });

  it('只有在按需会话持久化后才通知调用方已准备启动', async () => {
    const { store, session } = createHarness();
    const order: string[] = [];
    vi.mocked(store.saveOnDemandSession).mockImplementationOnce(async () => {
      order.push('session-persisted');
    });

    await session.start({
      videoId: 'video-prepared',
      tabId: 42,
      subtitles: [{ startTime: 1, endTime: 2, text: 'hello' }],
    }, () => {
      order.push('response-sent');
    });

    expect(order).toEqual(['session-persisted', 'response-sent']);
  });

  it('同一视频的重复 start 复用当前按需会话而不重建', async () => {
    const { executor, defaultSessionFactory, session } = createHarness();
    vi.mocked(executor.createOnDemandSession).mockImplementation(async () =>
      defaultSessionFactory(async (_sec, obs, state) => {
        state.completed = [0];
        await obs.onBatchComplete?.(0, translatedResult, {
          completedCount: 1,
          totalBatches: 3,
          isComplete: false,
          streamed: true,
          completedBatchIndices: [0],
          inFlightBatchIndices: [],
        });
      }, 3)
    );

    await session.start({
      videoId: 'video-1',
      tabId: 42,
      subtitles: [{ startTime: 1, endTime: 2, text: 'hello' }],
    });
    await session.start({
      videoId: 'video-1',
      tabId: 42,
      subtitles: [{ startTime: 1, endTime: 2, text: 'hello' }],
      currentTime: 30,
    });

    expect(executor.createOnDemandSession).toHaveBeenCalledOnce();
  });

  it('连续运行发布严格递增的 activation generation', async () => {
    const { publisher, session } = createHarness(() => 1_000);

    await session.start({
      videoId: 'video-a',
      tabId: 1,
      subtitles: [{ startTime: 0, endTime: 1, text: 'first' }],
    });
    await session.start({
      videoId: 'video-b',
      tabId: 2,
      subtitles: [{ startTime: 0, endTime: 1, text: 'second' }],
    });

    const activations = vi.mocked(publisher.clear).mock.calls
      .map(([, event]) => event)
      .filter((event) => event?.type === 'activate');
    expect(activations).toHaveLength(2);
    expect(activations[1]?.generation).toBeGreaterThan(activations[0]?.generation || 0);
  });

  it('一个视频不会显示或取消另一个视频的运行', async () => {
    const { executor, defaultSessionFactory, session } = createHarness();
    const sessionA = defaultSessionFactory(async (_sec, obs) => {
      await obs.onWindowStart?.([0]);
    }, 3);
    vi.mocked(executor.createOnDemandSession).mockResolvedValueOnce(sessionA);

    await session.start({
      videoId: 'video-a',
      tabId: 1,
      subtitles: [{ startTime: 0, endTime: 1, text: 'first' }],
    });

    expect(await session.status({ videoId: 'video-b' })).toMatchObject({
      isTranslating: false,
      progress: null,
    });

    await session.cancel({ videoId: 'video-b', tabId: 2 });
    expect(sessionA.dispose).not.toHaveBeenCalled();

    await session.cancel({ videoId: 'video-a', tabId: 1 });
    expect(sessionA.dispose).toHaveBeenCalledOnce();
  });

  it('discardSettledProgress 清掉失败/完成态，但保留进行中的按需会话', async () => {
    const { store, session } = createHarness();
    await store.saveProgress({
      isTranslating: false,
      error: 'API 鉴权失败',
      videoId: 'video-old',
      timestamp: 1,
    });
    await session.discardSettledProgress();
    expect(store.clearProgress).toHaveBeenCalledOnce();

    vi.mocked(store.clearProgress).mockClear();
    await store.saveProgress({
      isTranslating: false,
      activeSession: true,
      videoId: 'video-live',
      step: 'idle',
      current: 2,
      total: 10,
      timestamp: Date.now(),
    });
    await session.discardSettledProgress();
    expect(store.clearProgress).not.toHaveBeenCalled();
  });

  it('status 清理超时进度并返回当前视频缓存', async () => {
    const elevenMinutes = 11 * 60 * 1000;
    const { store, session } = createHarness(() => elevenMinutes);
    const cachedResult: VideoSubtitleData = {
      videoId: 'video-1',
      timestamp: new Date(0).toISOString(),
      englishSubtitles: translatedResult.english,
      chineseSubtitles: translatedResult.chinese,
      pipelineVersion: PIPELINE_VERSION,
      targetLanguage: 'zh',
    };
    await store.saveProgress({ isTranslating: true, timestamp: 0 });
    await store.saveVideoResult('video-1', cachedResult);

    const status = await session.status({ videoId: 'video-1' });

    expect(status).toEqual({
      isTranslating: false,
      progress: null,
      cachedResult,
    });
    expect(store.clearProgress).toHaveBeenCalled();
  });

  it('错误发生时中止当前会话、清理持久化会话并记录错误状态', async () => {
    const { executor, store, defaultSessionFactory, session } = createHarness();
    const failingSession = defaultSessionFactory(async (_sec, obs) => {
      await obs.onError?.(new Error('HTTP 401 Unauthorized'));
    }, 2);
    vi.mocked(executor.createOnDemandSession).mockResolvedValueOnce(failingSession);

    await session.start({
      videoId: 'video-err',
      tabId: 42,
      subtitles: [{ startTime: 0, endTime: 1, text: 'hello' }],
    });

    expect(failingSession.dispose).toHaveBeenCalledOnce();
    expect(store.clearOnDemandSession).toHaveBeenCalled();
    expect(store.saveProgress).toHaveBeenLastCalledWith(expect.objectContaining({
      isTranslating: false,
      activeSession: false,
      error: 'HTTP 401 Unauthorized',
      videoId: 'video-err',
    }));
  });
});
