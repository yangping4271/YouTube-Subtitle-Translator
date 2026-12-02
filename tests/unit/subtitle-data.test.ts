/**
 * source-document.ts & subtitle-data.ts 单元测试
 */

import { describe, expect, it } from 'vitest';
import {
  computePlanSignature,
  createSourceDocument,
  sliceSourceText,
} from '../../src/core/source-document.js';
import { isNonSpeechCue } from '../../src/core/subtitle-data.js';
import type { SubtitleEntry } from '../../src/types/index.js';

describe('SourceDocument 无损源字幕建模', () => {
  it('保留附着标点、版本号、百分比、C++、foo(bar) 与连续重复词，并精确记录原 cue 边界', () => {
    const input: SubtitleEntry[] = [
      {
        index: 1,
        startTime: 0,
        endTime: 3000,
        text: 'GPT-5.6 uses Python 3.12.1, C++, foo(bar) and 30% very very fast.',
        granularity: 'cue',
        endTimeSource: 'nextStart',
      },
      {
        index: 2,
        startTime: 3000,
        endTime: 6000,
        text: 'Next cue starts right here.',
        granularity: 'cue',
        endTimeSource: 'default',
      },
    ];

    const doc = createSourceDocument(input);
    expect(doc.granularity).toBe('cue');
    expect(doc.cueStarts).toEqual([0, 11]);
    expect(doc.tokens[0].isCueStart).toBe(true);
    expect(doc.tokens[0].startTime).toBe(0);
    expect(doc.tokens[10].isCueEnd).toBe(true);
    expect(doc.tokens[10].endTime).toBe(3000);
    expect(doc.tokens[11].isCueStart).toBe(true);
    expect(doc.tokens[11].startTime).toBe(3000);
    expect(sliceSourceText(doc, 0, 11)).toBe(input[0].text);
    expect(sliceSourceText(doc, 11, doc.tokens.length)).toBe(input[1].text);
  });

  it('真实词级源（SRV3）保持原词时间戳并提取 ≥250ms 的真实停顿中点', () => {
    const words: SubtitleEntry[] = [
      { index: 1, startTime: 0, endTime: 200, text: 'Hello' },
      { index: 2, startTime: 220, endTime: 450, text: 'world,' },
      { index: 3, startTime: 850, endTime: 1050, text: 'welcome' },
      { index: 4, startTime: 1100, endTime: 1400, text: 'back.' },
    ];

    const doc = createSourceDocument(words);
    expect(doc.granularity).toBe('word');
    expect(doc.tokens.every((t) => !t.timeEstimated)).toBe(true);
    expect(doc.realPausesMs).toEqual([650]);
    expect(sliceSourceText(doc, 0, doc.tokens.length)).toBe('Hello world, welcome back.');
  });

  it('过滤整段声音提示，保留 [React] 和 foo(bar)', () => {
    expect(isNonSpeechCue('[music]')).toBe(true);
    expect(isNonSpeechCue('(snorts)')).toBe(true);
    expect(isNonSpeechCue('[React]')).toBe(false);

    const doc = createSourceDocument([
      { index: 1, startTime: 0, endTime: 100, text: '[music]' },
      { index: 2, startTime: 100, endTime: 200, text: '[React]' },
      { index: 3, startTime: 200, endTime: 300, text: '(snorts)' },
      { index: 4, startTime: 300, endTime: 400, text: 'works' },
    ]);

    expect(doc.tokens.map((t) => t.text)).toEqual(['[React]', 'works']);
  });

  it('planSignature 随源文本、时间、粒度或目标语言变化而改变', () => {
    const base: SubtitleEntry[] = [
      { index: 1, startTime: 0, endTime: 2000, text: 'Hello world.', granularity: 'cue', endTimeSource: 'nextStart' },
    ];
    const doc1 = createSourceDocument(base);
    const docChangedText = createSourceDocument([
      { ...base[0], text: 'Hello there.' },
    ]);
    const docChangedTiming = createSourceDocument([
      { ...base[0], endTime: 2500 },
    ]);

    expect(computePlanSignature(doc1, 'zh')).not.toBe(computePlanSignature(doc1, 'ja'));
    expect(computePlanSignature(doc1, 'zh')).not.toBe(computePlanSignature(docChangedText, 'zh'));
    expect(computePlanSignature(doc1, 'zh')).not.toBe(computePlanSignature(docChangedTiming, 'zh'));
  });
});
