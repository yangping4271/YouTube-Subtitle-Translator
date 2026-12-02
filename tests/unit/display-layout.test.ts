/**
 * display-layout.ts 单元测试：双轨联合分屏、源时间翻页点、防闪屏与双轨同步静音微延
 */

import { describe, expect, it } from 'vitest';
import {
  countReadingUnits,
  layoutBilingualBatch,
  MIN_SCREEN_DURATION_MS,
} from '../../src/core/display-layout.js';
import {
  buildSourceSpan,
  createSourceDocument,
} from '../../src/core/source-document.js';
import type { SubtitleEntry } from '../../src/types/index.js';

function makeWords(
  tokens: string[],
  wordMs = 220,
  gapMs = 40,
  pauseAfter: Record<number, number> = {}
): SubtitleEntry[] {
  const out: SubtitleEntry[] = [];
  let t = 0;
  for (let i = 0; i < tokens.length; i++) {
    const startTime = t;
    const endTime = startTime + wordMs;
    out.push({
      index: i + 1,
      startTime,
      endTime,
      text: tokens[i],
      granularity: 'word',
      endTimeSource: 'explicit',
    });
    t = endTime + (pauseAfter[i] ?? gapMs);
  }
  return out;
}

describe('display-layout 双轨联合分屏与静音微延', () => {
  it('中文长句按自然标点分屏并向真实停顿吸附，英文短轨跨页留屏 (1:2)', () => {
    const entries = makeWords(
      ['This', 'feature', 'is', 'in', 'preview,', 'and', 'everyone', 'loves', 'it.'],
      500,
      50,
      { 4: 600 } // 索引 4 结束在 2700ms，索引 5 开始在 3300ms，停顿中点 3000ms
    );
    const doc = createSourceDocument(entries);
    const span = buildSourceSpan(doc, 0, doc.tokens.length);

    const result = layoutBilingualBatch(
      doc,
      [{
        span,
        rawTranslation: '这项功能现已在桌面应用和命令行工具中进入预览阶段，并迅速成为团队和社区最喜爱的功能。',
      }],
      'zh'
    );

    expect(result.english).toHaveLength(1);
    expect(result.chinese).toHaveLength(2);
    expect(result.chinese[0].text).toBe('这项功能现已在桌面应用和命令行工具中进入预览阶段');
    expect(result.chinese[1].text).toBe('并迅速成为团队和社区最喜爱的功能');
    expect(result.chinese[0].endTime).toBe(3000);
    expect(result.chinese[1].startTime).toBe(3000);
    expect(result.chinese[0].endTime - result.chinese[0].startTime).toBeGreaterThanOrEqual(MIN_SCREEN_DURATION_MS);
  });

  it('总时长不足 2.4 秒时不强拆，避免短闪屏', () => {
    const doc = createSourceDocument([
      { index: 1, startTime: 0, endTime: 2000, text: 'Short duration long translation.', granularity: 'cue', endTimeSource: 'nextStart' },
    ]);
    const span = buildSourceSpan(doc, 0, doc.tokens.length);
    const result = layoutBilingualBatch(
      doc,
      [{
        span,
        rawTranslation: '虽然这句话的中文翻译看起来比较长，但视频里只念了两秒钟不能硬拆。',
      }],
      'zh'
    );

    expect(result.english).toHaveLength(1);
    expect(result.chinese).toHaveLength(1);
  });

  it('中英文都长时联合配对，共同翻页时间采用英文最终切点的真实源时间 (2:2 同步翻页)', () => {
    const cues: SubtitleEntry[] = [
      {
        index: 1,
        startTime: 0,
        endTime: 3000,
        text: 'First up, since introducing Gemini 4 Argon last episode,',
        granularity: 'cue',
        endTimeSource: 'nextStart',
      },
      {
        index: 2,
        startTime: 3000,
        endTime: 6500,
        text: 'we expanded the Gemini 4 family with three new models built for your workflow.',
        granularity: 'cue',
        endTimeSource: 'nextStart',
      },
    ];
    const doc = createSourceDocument(cues);
    const span = buildSourceSpan(doc, 0, doc.tokens.length);

    const result = layoutBilingualBatch(
      doc,
      [{
        span,
        rawTranslation: '首先自上期推出新版本以来，我们扩展了三款面向你工作流打造的全新模型。',
      }],
      'zh'
    );

    expect(result.english).toHaveLength(2);
    expect(result.chinese).toHaveLength(2);
    // 共同翻页时间精确落在原 cue 边界 3000ms，两轨同帧翻页
    expect(result.english[0].endTime).toBe(3000);
    expect(result.english[1].startTime).toBe(3000);
    expect(result.chinese[0].endTime).toBe(3000);
    expect(result.chinese[1].startTime).toBe(3000);
    expect(result.english[0].text).toBe('First up, since introducing Gemini 4 Argon last episode,');
  });

  it('超长三段复合句支持同步拆 3 屏且两轨同帧翻页 (3:3)', () => {
    const cues: SubtitleEntry[] = [
      {
        index: 1,
        startTime: 0,
        endTime: 2200,
        text: 'First up, since introducing Gemini 4 Argon last episode,',
        granularity: 'cue',
        endTimeSource: 'nextStart',
      },
      {
        index: 2,
        startTime: 2200,
        endTime: 4400,
        text: 'we expanded the Gemini 4 family across desktop apps,',
        granularity: 'cue',
        endTimeSource: 'nextStart',
      },
      {
        index: 3,
        startTime: 4400,
        endTime: 6800,
        text: 'with three new models built specifically for your workflow.',
        granularity: 'cue',
        endTimeSource: 'nextStart',
      },
    ];
    const doc = createSourceDocument(cues);
    const span = buildSourceSpan(doc, 0, doc.tokens.length);

    const result = layoutBilingualBatch(
      doc,
      [{
        span,
        rawTranslation: '首先，自上期推出 Gemini 4 Argon 以来，我们扩展了桌面端的 Gemini 4 系列，新增了三款面向你工作流打造的全新模型。',
      }],
      'zh'
    );

    expect(result.english).toHaveLength(3);
    expect(result.chinese).toHaveLength(3);
    expect(result.english.map((e) => e.endTime)).toEqual(result.chinese.map((c) => c.endTime));
    expect(result.english.map((e) => e.startTime)).toEqual(result.chinese.map((c) => c.startTime));
  });

  it('长英文配短中文时英文拆 2 屏、中文 1 屏跨页留屏 (2:1)', () => {
    const cues: SubtitleEntry[] = [
      {
        index: 1,
        startTime: 0,
        endTime: 3000,
        text: 'We built a deterministic streaming subtitle pipeline for long videos,',
        granularity: 'cue',
        endTimeSource: 'nextStart',
      },
      {
        index: 2,
        startTime: 3000,
        endTime: 6000,
        text: 'so every playback seek stays completely stable and fast.',
        granularity: 'cue',
        endTimeSource: 'nextStart',
      },
    ];
    const doc = createSourceDocument(cues);
    const span = buildSourceSpan(doc, 0, doc.tokens.length);

    const result = layoutBilingualBatch(
      doc,
      [{ span, rawTranslation: '这套流式字幕管线跳播稳定且迅速。' }],
      'zh'
    );

    expect(result.english).toHaveLength(2);
    expect(result.chinese).toHaveLength(1);
    expect(result.chinese[0].startTime).toBe(0);
    expect(result.chinese[0].endTime).toBe(6000);
  });

  it('双轨同步安全静音微延：批内不盖下一句、批尾可借下一批起点前静音、0-gap/nextStart 不延', () => {
    // 明确结束时间且存在真实正空隙
    const explicitEntries: SubtitleEntry[] = [
      { index: 1, startTime: 0, endTime: 1000, text: 'First fast line.', granularity: 'cue', endTimeSource: 'explicit' },
      { index: 2, startTime: 1350, endTime: 2350, text: 'Second fast line.', granularity: 'cue', endTimeSource: 'explicit' },
    ];
    const doc = createSourceDocument(explicitEntries);
    const span1 = buildSourceSpan(doc, 0, 3);
    const span2 = buildSourceSpan(doc, 3, 6);

    const extended = layoutBilingualBatch(
      doc,
      [
        { span: span1, rawTranslation: '这是一条需要稍微延长一点的字幕。' },
        { span: span2, rawTranslation: '这是第二条需要稍微延长一点的字幕。' },
      ],
      'zh',
      3250 // 下一批首个源起点在 3250ms（距批尾 900ms，最多借 500ms）
    );

    // 第 1 条：空隙 350ms -> 双轨同步延到 1350ms
    expect(extended.chinese[0].endTime).toBe(1350);
    expect(extended.english[0].endTime).toBe(1350);
    // 第 2 条：批尾有 900ms 空隙，最多借 500ms -> 双轨同步延到 2850ms
    expect(extended.chinese[1].endTime).toBe(2850);
    expect(extended.english[1].endTime).toBe(2850);

    // 推断结束时间（nextStart）即使有空隙也绝不微延
    const inferredDoc = createSourceDocument([
      { index: 1, startTime: 0, endTime: 1000, text: 'Inferred end line.', granularity: 'cue', endTimeSource: 'nextStart' },
    ]);
    const inferredRes = layoutBilingualBatch(
      inferredDoc,
      [{ span: buildSourceSpan(inferredDoc, 0, 3), rawTranslation: '这是一条推断结束时间的字幕。' }],
      'zh',
      3000
    );
    expect(inferredRes.chinese[0].endTime).toBe(1000);
    expect(inferredRes.english[0].endTime).toBe(1000);
  });

  it('countReadingUnits 正确估算中英混排阅读长度', () => {
    expect(countReadingUnits('你好世界')).toBe(4);
    expect(countReadingUnits('使用 GPT-5.6 测试')).toBe(4 + 2 + 2 + 2);
  });
});
