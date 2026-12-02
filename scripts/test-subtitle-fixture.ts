/**
 * 使用项目内的字幕夹具验证字幕采集规范化与断句/双轨分屏不变量，不调用远程 API。
 *
 * 示例：
 * bun run test:subtitle-fixture
 * bun run test:subtitle-fixture -- --srt /path/to/subtitle.srt
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeSubtitleTiming } from '../src/core/subtitle-acquisition.js';
import { SubtitleParser } from '../src/core/subtitle-parser.js';
import {
  OnDemandTranslationSession,
  type ChatCompletionPort,
} from '../src/core/translation-session.js';
import type { SubtitleEntry, TranslatorConfig } from '../src/types/index.js';

const DEFAULT_FIXTURE = resolve(
  process.cwd(),
  'tests/fixtures/sample.srt'
);
const REAL_SAMPLES_FIXTURE = resolve(
  process.cwd(),
  'tests/fixtures/real-samples.json'
);

function readArgument(name: string): string | undefined {
  const exactIndex = process.argv.indexOf(`--${name}`);
  if (exactIndex >= 0) {
    return process.argv[exactIndex + 1];
  }

  const prefix = `--${name}=`;
  return process.argv.find(argument => argument.startsWith(prefix))?.slice(prefix.length);
}

const subtitlePath = resolve(
  readArgument('srt') || DEFAULT_FIXTURE
);
const content = readFileSync(subtitlePath, 'utf8');
const subtitles = SubtitleParser.parseSRT(content);

if (subtitles.length === 0) {
  throw new Error(`字幕夹具为空: ${subtitlePath}`);
}

const normalized = normalizeSubtitleTiming(subtitles);
if (normalized.length !== subtitles.length) {
  throw new Error(
    `字幕经过一次规范化后数量发生变化: ${subtitles.length} -> ${normalized.length}`
  );
}

const duplicatedInput = normalizeSubtitleTiming([...subtitles, ...subtitles]);
if (duplicatedInput.length !== subtitles.length) {
  throw new Error(
    `重复字幕去重失败: ${subtitles.length * 2} -> ${duplicatedInput.length}，期望 ${subtitles.length}`
  );
}

console.log(`字幕夹具通过: ${subtitlePath}`);
console.log(`- 原始字幕: ${subtitles.length} 条`);
console.log(`- 复制输入: ${subtitles.length * 2} 条 -> 去重后 ${duplicatedInput.length} 条`);

interface RealSample {
  name: string;
  expectSplitCalls: number;
  entries: Array<Omit<SubtitleEntry, 'index'>>;
  mockSplit?: string;
  translations?: Record<string, string>;
}

const { samples } = JSON.parse(readFileSync(REAL_SAMPLES_FIXTURE, 'utf8')) as {
  samples: RealSample[];
};

const offlineConfig: TranslatorConfig = {
  openaiBaseUrl: 'https://api.example.com/v1',
  openaiApiKey: '',
  model: 'offline-fixture',
  providerType: 'custom',
  targetLanguage: 'zh',
  threadNum: 2,
  batchSize: 10,
};

for (const sample of samples) {
  let splitCalls = 0;
  const entries: SubtitleEntry[] = sample.entries.map((entry, idx) => ({
    index: idx + 1,
    ...entry,
  }));

  const client: ChatCompletionPort = {
    async callChat(_systemPrompt, userPrompt) {
      if (!userPrompt.includes('<subtitles>')) {
        splitCalls++;
        return sample.mockSplit ?? userPrompt;
      }
      const match = userPrompt.match(/<subtitles>([\s\S]*?)<\/subtitles>/);
      const input = JSON.parse(match?.[1] || '{}') as Record<string, string>;
      const output: Record<string, string> = {};
      for (const [k, v] of Object.entries(input)) {
        output[k] = sample.translations?.[v] ?? `这是一条针对测试样本生成的自然中文翻译，包含前后两个分句以验证分屏逻辑。`;
      }
      return JSON.stringify(output);
    },
  };

  const session = new OnDemandTranslationSession(offlineConfig, client, {
    subtitles: entries,
    lookaheadMs: 120_000,
    maxWindowBatches: 10,
  });
  await session.ensurePlaybackTime(0);
  const result = session.getAggregatedResult();

  if (splitCalls !== sample.expectSplitCalls) {
    throw new Error(
      `样本 ${sample.name} 断句调用次数不符: 实际 ${splitCalls}，期望 ${sample.expectSplitCalls}`
    );
  }

  const expectedWords = entries.map((e) => e.text).join(' ').replace(/\s+/g, ' ').trim();
  const actualWords = result.english.map((e) => e.text).join(' ').replace(/\s+/g, ' ').trim();
  if (actualWords !== expectedWords) {
    throw new Error(`样本 ${sample.name} 英文原文覆写或丢失:\n实际: ${actualWords}\n期望: ${expectedWords}`);
  }

  for (const [trackName, track] of [['english', result.english], ['chinese', result.chinese]] as const) {
    for (let i = 0; i < track.length; i++) {
      if (track[i].endTime < track[i].startTime) {
        throw new Error(`样本 ${sample.name} ${trackName}[${i}] 出现倒置时间`);
      }
      if (i > 0 && track[i].startTime < track[i - 1].startTime) {
        throw new Error(`样本 ${sample.name} ${trackName}[${i}] 时间非单调`);
      }
    }
  }

  console.log(
    `- 样本 ${sample.name}: splitCalls=${splitCalls}, en=${result.english.length}屏, zh=${result.chinese.length}屏`
  );
}
