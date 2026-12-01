import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  BilingualSubtitles,
  TranslatorConfig,
} from '../../src/types/index.js';

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  buildTranslatorConfig: vi.fn(),
  sessionCtor: vi.fn(),
  ensurePlaybackTime: vi.fn(),
  getAggregatedResult: vi.fn(),
  clientCtor: vi.fn(),
}));

vi.mock('../../src/extension/config.js', () => ({
  loadConfig: mocks.loadConfig,
  buildTranslatorConfig: mocks.buildTranslatorConfig,
}));

vi.mock('../../src/core/translation-session.js', () => ({
  OnDemandTranslationSession: mocks.sessionCtor,
}));

vi.mock('../../src/services/openai-client.js', () => ({
  OpenAIClient: mocks.clientCtor,
}));

import {
  TranslationSessionAdapter,
  type ExtensionBilingualSubtitles,
} from '../../src/extension/translator.js';

function createConfig(model: string): TranslatorConfig {
  return {
    openaiBaseUrl: 'https://api.openai.com/v1',
    openaiApiKey: 'test-key',
    model,
    targetLanguage: 'zh',
    maxWordCountEnglish: 19,
    threadNum: 3,
    batchSize: 20,
    toleranceMultiplier: 1.2,
    warningMultiplier: 1.5,
    maxMultiplier: 2,
  };
}

const coreResult: BilingualSubtitles = {
  english: [
    { index: 1, startTime: 1_000, endTime: 2_000, text: 'hello' },
  ],
  chinese: [
    { index: 1, startTime: 1_000, endTime: 2_000, text: '你好' },
  ],
};

describe('TranslationSessionAdapter interface', () => {
  beforeEach(() => {
    Object.values(mocks).forEach((mock) => mock.mockReset());
    mocks.getAggregatedResult.mockReturnValue(coreResult);
    mocks.ensurePlaybackTime.mockResolvedValue(undefined);
    mocks.sessionCtor.mockImplementation(function MockOnDemandSession() {
      return {
        totalBatches: 1,
        hasInFlight: false,
        isComplete: () => true,
        getCompletedBatchIndices: () => [0],
        getInFlightBatchIndices: () => [],
        getAggregatedResult: mocks.getAggregatedResult,
        ensurePlaybackTime: mocks.ensurePlaybackTime,
        dispose: vi.fn(),
      };
    });
    mocks.clientCtor.mockImplementation(function MockChatCompletionAdapter() {
      return {};
    });
    mocks.buildTranslatorConfig.mockImplementation((apiConfig) =>
      createConfig(apiConfig?.llmModel || 'default-model')
    );
  });

  it('每个 session 都加载最新配置并创建新的生产 adapter', async () => {
    mocks.loadConfig
      .mockResolvedValueOnce(createConfig('old-model'))
      .mockResolvedValueOnce(createConfig('new-model'));
    const adapter = new TranslationSessionAdapter();
    const request = {
      subtitles: [{ startTime: 0, endTime: 1, text: 'hello world' }],
    };

    await adapter.createOnDemandSession(request);
    await adapter.createOnDemandSession(request);

    expect(mocks.loadConfig).toHaveBeenCalledTimes(2);
    expect(mocks.clientCtor).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ model: 'old-model' })
    );
    expect(mocks.clientCtor).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ model: 'new-model' })
    );
    expect(mocks.sessionCtor).toHaveBeenCalledTimes(2);
  });

  it('请求对象中的配置优先于 storage 配置', async () => {
    const adapter = new TranslationSessionAdapter();

    await adapter.createOnDemandSession({
      subtitles: [{ startTime: 0, endTime: 1, text: 'hello world' }],
      apiConfig: { llmModel: 'request-model', openaiApiKey: 'test-key' },
    });

    expect(mocks.buildTranslatorConfig).toHaveBeenCalledWith(
      expect.objectContaining({ llmModel: 'request-model' })
    );
    expect(mocks.loadConfig).not.toHaveBeenCalled();
    expect(mocks.sessionCtor).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'request-model' }),
      expect.anything(),
      expect.anything()
    );
  });

  it('通过同一个 interface 转换时间单位并桥接 partial 与 aggregated 结果', async () => {
    mocks.loadConfig.mockResolvedValue(createConfig('model'));
    const adapter = new TranslationSessionAdapter();
    const partials: ExtensionBilingualSubtitles[] = [];
    mocks.ensurePlaybackTime.mockImplementation(async (_ms, observer) => {
      await observer.onPartialResult?.(coreResult);
    });

    const session = await adapter.createOnDemandSession({
      subtitles: [{ startTime: 1, endTime: 2, text: 'hello' }],
      context: { videoTitle: 'video title' },
    });

    expect(mocks.sessionCtor).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        subtitles: [
          { index: 1, startTime: 1_000, endTime: 2_000, text: 'hello' },
        ],
        context: { videoTitle: 'video title' },
      })
    );

    await session.ensurePlaybackTime(15, {
      onPartialResult: (partial) => {
        partials.push(partial);
      },
    });

    expect(mocks.ensurePlaybackTime).toHaveBeenCalledWith(15_000, expect.anything());
    expect(session.getAggregatedResult().english[0]).toMatchObject({ startTime: 1, endTime: 2 });
    expect(partials[0].chinese[0]).toMatchObject({ startTime: 1, endTime: 2 });
  });
});
