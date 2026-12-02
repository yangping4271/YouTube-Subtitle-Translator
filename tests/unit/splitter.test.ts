/**
 * splitter.ts 单元测试：强句界、局部稀疏判定、超长句预切、<br> 词序列校验与确定性兜底
 */

import { describe, expect, it, vi } from 'vitest';
import { createSourceDocument } from '../../src/core/source-document.js';
import {
  alignBrokenTextToSourceRanges,
  deterministicSplitRange,
  planTranslationBatches,
  resolveBatchSpans,
} from '../../src/core/splitter.js';
import type { SubtitleEntry } from '../../src/types/index.js';

function makeWordEntries(
  words: string[],
  wordMs = 220,
  gapMs = 40,
  pauseAfter: Record<number, number> = {}
): SubtitleEntry[] {
  const out: SubtitleEntry[] = [];
  let t = 0;
  for (let i = 0; i < words.length; i++) {
    const startTime = t;
    const endTime = startTime + wordMs;
    out.push({
      index: i + 1,
      startTime,
      endTime,
      text: words[i],
      granularity: 'word',
      endTimeSource: 'explicit',
    });
    t = endTime + (pauseAfter[i] ?? gapMs);
  }
  return out;
}

describe('planTranslationBatches 局部稀疏判定与强句界', () => {
  it('保护缩写、小数、版本号和短句（No!），有标点段落全部 needsSplit=false', () => {
    const doc = createSourceDocument([
      {
        index: 1,
        startTime: 0,
        endTime: 6000,
        text: 'Dr. Smith tested GPT-5.6 in the U.S. with 3.14 ratio. No! It worked.',
        granularity: 'cue',
        endTimeSource: 'nextStart',
      },
    ]);

    const batches = planTranslationBatches(doc);
    expect(batches).toHaveLength(1);
    expect(batches[0].units.every((u) => !u.needsSplit)).toBe(true);
    expect(batches[0].units).toHaveLength(3);
  });

  it('有标点整句零断句 LLM 调用，并精确保留时间戳与跨批 nextBatchStartTime', async () => {
    const entries: SubtitleEntry[] = [
      { index: 1, startTime: 0, endTime: 3000, text: 'We shipped the new feature today.', granularity: 'cue', endTimeSource: 'explicit' },
      { index: 2, startTime: 3500, endTime: 7000, text: 'Users loved how fast it runs.', granularity: 'cue', endTimeSource: 'explicit' },
    ];
    const doc = createSourceDocument(entries);
    const batches = planTranslationBatches(doc, 7);
    expect(batches).toHaveLength(2);
    expect(batches[0].nextBatchStartTime).toBe(3500);
    expect(batches[1].nextBatchStartTime).toBeNull();

    const callChat = vi.fn();
    const spans = await resolveBatchSpans(doc, batches[0], { callChat });
    expect(callChat).not.toHaveBeenCalled();
    expect(spans.map((s) => s.text)).toEqual(['We shipped the new feature today.']);
  });

  it('超长有标点句优先在「从句标点 + 原 cue 边界 / 真实停顿」本地预切，不调断句 LLM', () => {
    const left = [
      'When', 'we', 'originally', 'designed', 'this', 'streaming', 'translation', 'pipeline',
      'for', 'long', 'form', 'technical', 'talks', 'on', 'browser', 'devices,',
    ];
    const right = [
      'we', 'realized', 'that', 'keeping', 'complete', 'clauses', 'together', 'produces',
      'far', 'more', 'natural', 'Chinese', 'subtitles', 'for', 'viewers', 'to', 'read.',
    ];
    const doc = createSourceDocument(
      makeWordEntries([...left, ...right], 220, 40, { [left.length - 1]: 420 })
    );

    const batches = planTranslationBatches(doc);
    expect(batches).toHaveLength(1);
    expect(batches[0].units).toHaveLength(2);
    expect(batches[0].units.every((u) => !u.needsSplit)).toBe(true);
  });

  it('混合批次仅对超长无标点局部区间标 needsSplit，同批正常句子不走断句 LLM', async () => {
    const normal = ['First', 'sentence', 'is', 'clean.', 'Second', 'one', 'too.'];
    const sparse = Array.from({ length: 46 }, (_, i) => `token${i}`);
    const doc = createSourceDocument(makeWordEntries([...normal, ...sparse], 150, 30));

    const batches = planTranslationBatches(doc, 120);
    expect(batches).toHaveLength(1);
    expect(batches[0].units.map((u) => u.needsSplit)).toEqual([false, false, true]);

    const callChat = vi.fn(async (_sys: string, user: string) => {
      const words = user.split(' ');
      return `${words.slice(0, 23).join(' ')}<br>${words.slice(23).join(' ')}`;
    });

    const spans = await resolveBatchSpans(doc, batches[0], { callChat });
    expect(callChat).toHaveBeenCalledTimes(1);
    expect(callChat.mock.calls[0]?.[1]).toBe(sparse.join(' '));
    expect(spans).toHaveLength(4);
    expect(spans[0].text).toBe('First sentence is clean.');
    expect(spans[1].text).toBe('Second one too.');
  });

  it('全零 gap 的 200 词无标点段落均衡切分，不再切出极短头段', () => {
    const cues: SubtitleEntry[] = Array.from({ length: 20 }, (_, c) => ({
      index: c + 1,
      startTime: c * 2000,
      endTime: (c + 1) * 2000,
      text: Array.from({ length: 10 }, (_, w) => `w${c}_${w}`).join(' '),
      granularity: 'cue',
      endTimeSource: 'nextStart',
    }));
    const doc = createSourceDocument(cues);
    const ranges = deterministicSplitRange(doc, 0, doc.tokens.length, 60);

    expect(ranges.length).toBeGreaterThanOrEqual(3);
    for (const [s, e] of ranges) {
      expect(e - s).toBeGreaterThanOrEqual(30);
      expect(e - s).toBeLessThanOrEqual(75);
    }
  });
});

describe('alignBrokenTextToSourceRanges 与局部兜底', () => {
  it('断句模型补充逗号、句号或调整大小写时仍采纳切点，英文回填自源切片', async () => {
    const sparse = Array.from({ length: 44 }, (_, i) => (i === 10 ? 'c++' : `word${i}`));
    const doc = createSourceDocument(makeWordEntries(sparse, 180, 20));
    const batches = planTranslationBatches(doc, 120);

    const callChat = vi.fn(async () => {
      const first = sparse.slice(0, 22).join(' ').replace('word5', 'Word5,').replace('c++', 'C++');
      const second = `${sparse.slice(22).join(' ')}.`;
      return `${first}<br />${second}`;
    });

    const spans = await resolveBatchSpans(doc, batches[0], { callChat });
    expect(spans).toHaveLength(2);
    // 英文完全来自源切片，不带模型补的逗号、句号或改写的大小写
    expect(spans[0].text).toBe(sparse.slice(0, 22).join(' '));
    expect(spans[1].text).toBe(sparse.slice(22).join(' '));
  });

  it('模型改词或漏词时仅对该区间退回确定性均衡切分，不丢词不改序', async () => {
    const sparse = Array.from({ length: 50 }, (_, i) => `item${i}`);
    const doc = createSourceDocument(makeWordEntries(sparse, 150, 20));
    const batches = planTranslationBatches(doc, 120);

    const callChat = vi.fn(async () => sparse.join(' ').replace('item25', 'hallucinated'));
    const spans = await resolveBatchSpans(doc, batches[0], { callChat });

    expect(spans.length).toBeGreaterThan(1);
    expect(spans.map((s) => s.text).join(' ')).toBe(sparse.join(' '));
  });

  it('普通换行转空格且不把连续单词粘连，大停顿 (>1500ms) 自动拆开', () => {
    const doc = createSourceDocument([
      { index: 1, startTime: 0, endTime: 100, text: 'alpha', granularity: 'word', endTimeSource: 'explicit' },
      { index: 2, startTime: 100, endTime: 200, text: 'beta', granularity: 'word', endTimeSource: 'explicit' },
      { index: 3, startTime: 3000, endTime: 3100, text: 'gamma', granularity: 'word', endTimeSource: 'explicit' },
      { index: 4, startTime: 3100, endTime: 3200, text: 'delta', granularity: 'word', endTimeSource: 'explicit' },
    ]);

    const ranges = alignBrokenTextToSourceRanges(doc, 0, 4, 'alpha\nbeta gamma delta');
    expect(ranges).toEqual([
      [0, 2],
      [2, 4],
    ]);
  });
});
