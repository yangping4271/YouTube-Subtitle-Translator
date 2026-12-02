import { describe, expect, it, vi } from 'vitest';

import {
  OnDemandTranslationSession,
  type ChatCompletionPort,
} from '../../src/core/translation-session.js';
import type {
  BilingualSubtitles,
  SubtitleEntry,
  TranslatorConfig,
} from '../../src/types/index.js';

function createConfig(overrides: Partial<TranslatorConfig> = {}): TranslatorConfig {
  return {
    openaiBaseUrl: 'https://api.example.com/v1',
    openaiApiKey: 'test-key',
    model: 'test-model',
    providerType: 'custom',
    targetLanguage: 'zh',
    threadNum: 3,
    batchSize: 10,
    disableThinking: true,
    ...overrides,
  };
}

function createSubtitles(count: number, wordPrefix = 'word'): SubtitleEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    index: idx + 1,
    startTime: idx * 5_000,
    endTime: idx * 5_000 + 4_000,
    text: `${wordPrefix}${idx} sentence number ${idx} ends here.`,
  }));
}

function respondJson(userPrompt: string, prefix = '译:'): string {
  const match = userPrompt.match(/<subtitles>([\s\S]*?)<\/subtitles>/);
  const input = JSON.parse(match?.[1] || '{}') as Record<string, string>;
  const output: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    output[k] = `${prefix}${v}`;
  }
  return JSON.stringify(output);
}

describe('OnDemandTranslationSession core integration', () => {
  it('后续先完成的翻译子批立即流式发送 partial，不等待更慢的子批', async () => {
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => { releaseSecondChunk = resolve; });
    const partials: string[] = [];

    const client: ChatCompletionPort = {
      callChat: vi.fn(async (_sys, userPrompt) => {
        if (!userPrompt.includes('<subtitles>')) {
          return 'First line here.<br>Second line here.<br>Third line here.';
        }
        if (userPrompt.includes('Second line')) {
          await secondChunkGate;
        }
        return respondJson(userPrompt);
      }),
    };

    const session = new OnDemandTranslationSession(
      createConfig({ batchSize: 1, threadNum: 3 }),
      client,
      {
        subtitles: [
          { index: 1, startTime: 0, endTime: 2_000, text: 'First line here.' },
          { index: 2, startTime: 2_000, endTime: 4_000, text: 'Second line here.' },
          { index: 3, startTime: 4_000, endTime: 6_000, text: 'Third line here.' },
        ],
      }
    );

    const running = session.ensurePlaybackTime(0, {
      onPartialResult: (partial) => {
        partials.push(partial.chinese.map((c) => c.text).join('|'));
      },
    });

    try {
      await vi.waitFor(() => {
        expect(partials).toContain('译:Third line here');
      });
      expect(partials).not.toContain('译:Second line here');
    } finally {
      releaseSecondChunk();
    }

    await running;
    expect(partials).toHaveLength(3);
    expect(session.getAggregatedResult().chinese.map((c) => c.text)).toEqual([
      '译:First line here',
      '译:Second line here',
      '译:Third line here',
    ]);
  });

  it('子批失败后取消 sibling，并阻止 sibling 发布 partial', async () => {
    let siblingAborted = false;
    const partials: BilingualSubtitles[] = [];
    const errors: Error[] = [];

    const client: ChatCompletionPort = {
      callChat: vi.fn(async (_sys, userPrompt, options) => {
        if (!userPrompt.includes('<subtitles>')) {
          return 'Fast fail line.<br>Slow sibling line.';
        }
        if (userPrompt.includes('Fast fail')) {
          const err = new Error('HTTP 401 Unauthorized') as Error & { status?: number };
          err.status = 401;
          throw err;
        }
        await new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            siblingAborted = true;
            const err = new Error('翻译已取消');
            err.name = 'AbortError';
            reject(err);
          });
        });
        return respondJson(userPrompt);
      }),
    };

    const session = new OnDemandTranslationSession(
      createConfig({ batchSize: 1, threadNum: 3 }),
      client,
      {
        subtitles: [
          { index: 1, startTime: 0, endTime: 2_000, text: 'Fast fail line.' },
          { index: 2, startTime: 2_000, endTime: 4_000, text: 'Slow sibling line.' },
        ],
      }
    );

    await session.ensurePlaybackTime(0, {
      onPartialResult: (p) => { partials.push(p); },
      onError: (e) => { errors.push(e); },
    });

    expect(siblingAborted).toBe(true);
    expect(partials).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain('401');
  });

  it('多个 session（含不同 host 或 model）共享同一全局 Chat 并发上限', async () => {
    let active = 0;
    let peak = 0;

    const createSlowClient = (): ChatCompletionPort => ({
      callChat: vi.fn(async (_sys, userPrompt) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 25));
        active--;
        return userPrompt.includes('<subtitles>') ? respondJson(userPrompt) : userPrompt;
      }),
    });

    const s1 = new OnDemandTranslationSession(
      createConfig({ openaiBaseUrl: 'https://host-a.example/v1', model: 'model-a', threadNum: 2 }),
      createSlowClient(),
      { subtitles: createSubtitles(6, 'alpha'), batchMaxWords: 8, lookaheadMs: 60_000, maxWindowBatches: 3 }
    );
    const s2 = new OnDemandTranslationSession(
      createConfig({ openaiBaseUrl: 'https://host-b.example/v1', model: 'model-b', threadNum: 2 }),
      createSlowClient(),
      { subtitles: createSubtitles(6, 'beta'), batchMaxWords: 8, lookaheadMs: 60_000, maxWindowBatches: 3 }
    );

    await Promise.all([s1.ensurePlaybackTime(0), s2.ensurePlaybackTime(0)]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(s1.getCompletedBatchIndices().length).toBeGreaterThan(0);
    expect(s2.getCompletedBatchIndices().length).toBeGreaterThan(0);
  });

  it('同一个 session 不会为每个子批重复探测不支持的 JSON Schema', async () => {
    let schemaAttempts = 0;
    const client: ChatCompletionPort = {
      callChat: vi.fn(async (_sys, userPrompt, options) => {
        if (!userPrompt.includes('<subtitles>')) {
          return 'Line one.<br>Line two.<br>Line three.';
        }
        if (options?.responseFormat?.type === 'json_schema') {
          schemaAttempts++;
          const err = new Error('HTTP 400: response_format json_schema is not supported') as Error & { status?: number };
          err.status = 400;
          throw err;
        }
        return respondJson(userPrompt);
      }),
    };

    const session = new OnDemandTranslationSession(
      createConfig({ batchSize: 1, threadNum: 3 }),
      client,
      {
        subtitles: [
          { index: 1, startTime: 0, endTime: 1_000, text: 'Line one.' },
          { index: 2, startTime: 1_000, endTime: 2_000, text: 'Line two.' },
          { index: 3, startTime: 2_000, endTime: 3_000, text: 'Line three.' },
        ],
      }
    );

    await session.ensurePlaybackTime(0);
    expect(schemaAttempts).toBe(1);
    expect(session.getAggregatedResult().chinese).toHaveLength(3);
  });

  it('观察器异常不会破坏按需会话的最终聚合结果', async () => {
    const client: ChatCompletionPort = {
      callChat: vi.fn(async (_sys, userPrompt) =>
        userPrompt.includes('<subtitles>') ? respondJson(userPrompt) : 'Hello world.'
      ),
    };

    const session = new OnDemandTranslationSession(createConfig(), client, {
      subtitles: [{ index: 1, startTime: 0, endTime: 2_000, text: 'Hello world.' }],
    });

    await session.ensurePlaybackTime(0, {
      onWindowStart: () => { throw new Error('observer boom'); },
      onPartialResult: () => { throw new Error('partial boom'); },
      onBatchComplete: () => { throw new Error('complete boom'); },
    });

    expect(session.isComplete()).toBe(true);
    expect(session.getAggregatedResult().chinese[0].text).toBe('译:Hello world');
  });

  it('SRV3 词级字幕在断句模型改写文本时仍保持原词序和时间', async () => {
    // 构造超过稀疏阈值的无标点 SRV3 词级字幕，确保触发断句模型且改写时回退原文
    const wordSubtitles: SubtitleEntry[] = Array.from({ length: 45 }, (_, idx) => ({
      index: idx + 1,
      startTime: 1_000 + idx * 250,
      endTime: 1_000 + idx * 250 + 200,
      text: `word${idx}`,
      granularity: 'word',
      endTimeSource: 'explicit',
    }));

    const client: ChatCompletionPort = {
      callChat: vi.fn(async (_sys, userPrompt) => {
        if (!userPrompt.includes('<subtitles>')) {
          return 'Rewritten hallucinated text completely different.';
        }
        return respondJson(userPrompt);
      }),
    };

    const session = new OnDemandTranslationSession(createConfig(), client, {
      subtitles: wordSubtitles,
    });

    await session.ensurePlaybackTime(1_000);
    const result = session.getAggregatedResult();
    expect(result.english.map((e) => e.text).join(' ')).toBe(
      wordSubtitles.map((w) => w.text).join(' ')
    );
    expect(result.english[0].startTime).toBe(1_000);
    expect(result.english.at(-1)?.endTime).toBeGreaterThanOrEqual(
      wordSubtitles.at(-1)!.endTime
    );
  });

  it('有标点字幕跳过断句 LLM，双轨不等长分屏时独立聚合且 partial 与 final 一致', async () => {
    const splitCalls: string[] = [];
    const partials: BilingualSubtitles[] = [];

    const client: ChatCompletionPort = {
      callChat: vi.fn(async (_sys, userPrompt) => {
        if (!userPrompt.includes('<subtitles>')) {
          splitCalls.push(userPrompt);
          return userPrompt;
        }
        return JSON.stringify({
          '1': '这套架构现已在桌面应用和命令行中进入预览阶段，并迅速成为团队和社区最喜爱的功能。',
        });
      }),
    };

    const session = new OnDemandTranslationSession(createConfig(), client, {
      subtitles: [
        {
          index: 1,
          startTime: 0,
          endTime: 6_000,
          text: 'The new architecture is now in preview.',
          granularity: 'cue',
          endTimeSource: 'nextStart',
        },
      ],
    });

    await session.ensurePlaybackTime(0, {
      onPartialResult: (partial) => {
        partials.push(partial);
      },
    });

    expect(splitCalls).toHaveLength(0);
    const finalResult = session.getAggregatedResult();
    // 英文短保持 1 屏，中文长拆成 2 屏，双轨条数 1:2 且均完整保留
    expect(finalResult.english).toHaveLength(1);
    expect(finalResult.chinese).toHaveLength(2);
    expect(finalResult.chinese.map((c) => c.index)).toEqual([1, 2]);
    expect(partials).toHaveLength(1);
    expect(partials[0]).toEqual(finalResult);
  });

  it('空字幕构建按需会话时抛出明确错误', () => {
    const client: ChatCompletionPort = { callChat: vi.fn() };
    expect(() => new OnDemandTranslationSession(createConfig(), client, { subtitles: [] }))
      .toThrow('SRT文件为空，无法进行翻译');
  });
});
