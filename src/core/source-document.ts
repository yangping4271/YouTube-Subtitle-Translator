/**
 * 无损源字幕文档建模：保留原 cue 边界、时间粒度、结束时间来源与真实词级停顿。
 * 纯数据模块，不依赖 DOM 或 Chrome API。
 */

import { isNonSpeechCue } from './subtitle-data.js';
import type {
  SubtitleEndTimeSource,
  SubtitleEntry,
  SubtitleTimingGranularity,
} from '../types/index.js';

/** 管线版本号：断句、分批或分屏规则变更时递增，用于自动失效旧缓存。 */
export const PIPELINE_VERSION = 2;

/** 真实词级源用于分屏与预切吸附的最小语音停顿（毫秒）。 */
export const REAL_PAUSE_THRESHOLD_MS = 250;

const PURE_ATTACHED_PUNCTUATION_RE = /^[.,!?;:…。，！？；：、]+$/;

export interface SourceCue {
  cueIndex: number;
  startTime: number;
  endTime: number;
  text: string;
  granularity: SubtitleTimingGranularity;
  endTimeSource: SubtitleEndTimeSource;
}

export interface SourceToken {
  tokenIndex: number;
  cueIndex: number;
  text: string;
  startTime: number;
  endTime: number;
  timeEstimated: boolean;
  isCueStart: boolean;
  isCueEnd: boolean;
}

export interface SourceSpan {
  startToken: number;
  endToken: number;
  startTime: number;
  endTime: number;
  text: string;
  endTimeSource: SubtitleEndTimeSource;
}

export interface SourceDocument {
  granularity: SubtitleTimingGranularity;
  cues: SourceCue[];
  tokens: SourceToken[];
  /** 每条原 cue 首个 token 的全局索引（严格递增）。 */
  cueStarts: number[];
  cueStartSet: ReadonlySet<number>;
  /** 仅真实词级源有效：相邻词间 ≥ REAL_PAUSE_THRESHOLD_MS 的停顿中点（毫秒）。 */
  realPausesMs: number[];
  /** 仅句级/未知源有效：原 cue 起点时间（毫秒，用于分屏吸附）。 */
  cueBoundariesMs: number[];
}

function detectWordTimestampHeuristic(entries: SubtitleEntry[]): boolean {
  if (entries.length === 0) return false;

  let validSegments = 0;
  for (const entry of entries) {
    const text = entry.text.trim();
    const isAsciiWord = text.split(/\s+/).length === 1 && /^[\x00-\x7F]+$/.test(text);
    const isShortSegment = text.length <= 2;
    if (isAsciiWord || isShortSegment) {
      validSegments++;
    }
  }

  return validSegments / entries.length >= 0.8;
}

function resolveDocumentGranularity(entries: SubtitleEntry[]): SubtitleTimingGranularity {
  let explicitWord = 0;
  let explicitCue = 0;

  for (const entry of entries) {
    if (entry.granularity === 'word') explicitWord++;
    else if (entry.granularity === 'cue') explicitCue++;
  }

  if (explicitWord > 0 || explicitCue > 0) {
    return explicitWord >= explicitCue ? 'word' : 'cue';
  }

  // 兼容未显式标注 granularity 的调用方（如测试或 SRV3 词级输入）。
  if (entries.length >= 2 && detectWordTimestampHeuristic(entries)) {
    return 'word';
  }

  return 'cue';
}

function resolveCueEndTimeSource(
  entry: SubtitleEntry,
  nextEntry: SubtitleEntry | undefined,
  docGranularity: SubtitleTimingGranularity
): SubtitleEndTimeSource {
  if (entry.endTimeSource) {
    return entry.endTimeSource;
  }

  if (docGranularity === 'word') {
    return 'explicit';
  }

  if (nextEntry && Math.abs(entry.endTime - nextEntry.startTime) <= 1) {
    return 'nextStart';
  }

  return 'explicit';
}

/**
 * 将原始字幕条目构建为无损 SourceDocument。
 * 标点保持附着在原词上，绝不丢失 C++、foo(bar)、版本号或真实重复词。
 */
export function createSourceDocument(entries: SubtitleEntry[]): SourceDocument {
  const cleaned = entries
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ entry }) => Boolean(entry.text && entry.text.trim() && !isNonSpeechCue(entry.text)))
    .sort((a, b) => a.entry.startTime - b.entry.startTime || a.idx - b.idx)
    .map(({ entry }) => ({
      ...entry,
      startTime: Math.round(entry.startTime),
      endTime: Math.round(Math.max(entry.startTime, entry.endTime)),
      text: entry.text.replace(/\s+/g, ' ').trim(),
    }));

  const docGranularity = resolveDocumentGranularity(cleaned);
  const cues: SourceCue[] = [];
  const tokens: SourceToken[] = [];
  const cueStarts: number[] = [];
  const cueBoundariesMs: number[] = [];

  for (let cueIndex = 0; cueIndex < cleaned.length; cueIndex++) {
    const entry = cleaned[cueIndex];
    const nextEntry = cleaned[cueIndex + 1];
    const endTimeSource = resolveCueEndTimeSource(entry, nextEntry, docGranularity);
    const cueGranularity = entry.granularity ?? docGranularity;

    cues.push({
      cueIndex,
      startTime: entry.startTime,
      endTime: entry.endTime,
      text: entry.text,
      granularity: cueGranularity,
      endTimeSource,
    });

    const rawWords = entry.text.split(/\s+/).filter((word) => word.length > 0);
    if (rawWords.length === 0) continue;

    cueStarts.push(tokens.length);
    if (cueIndex > 0) {
      cueBoundariesMs.push(entry.startTime);
    }

    if (rawWords.length === 1) {
      tokens.push({
        tokenIndex: tokens.length,
        cueIndex,
        text: rawWords[0],
        startTime: entry.startTime,
        endTime: entry.endTime,
        timeEstimated: false,
        isCueStart: true,
        isCueEnd: true,
      });
      continue;
    }

    const duration = Math.max(0, entry.endTime - entry.startTime);
    const weights = rawWords.map((word) => Math.max(1, word.length));
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);
    let consumed = 0;

    for (let i = 0; i < rawWords.length; i++) {
      const startWeight = consumed;
      consumed += weights[i];
      const tokenStart = i === 0
        ? entry.startTime
        : Math.round(entry.startTime + (duration * startWeight) / totalWeight);
      const tokenEnd = i === rawWords.length - 1
        ? entry.endTime
        : Math.round(entry.startTime + (duration * consumed) / totalWeight);

      tokens.push({
        tokenIndex: tokens.length,
        cueIndex,
        text: rawWords[i],
        startTime: tokenStart,
        endTime: Math.max(tokenStart, tokenEnd),
        timeEstimated: true,
        isCueStart: i === 0,
        isCueEnd: i === rawWords.length - 1,
      });
    }
  }

  const realPausesMs: number[] = [];
  if (docGranularity === 'word') {
    for (let i = 0; i < tokens.length - 1; i++) {
      const gap = tokens[i + 1].startTime - tokens[i].endTime;
      if (gap >= REAL_PAUSE_THRESHOLD_MS) {
        realPausesMs.push(Math.round((tokens[i].endTime + tokens[i + 1].startTime) / 2));
      }
    }
  }

  return {
    granularity: docGranularity,
    cues,
    tokens,
    cueStarts,
    cueStartSet: new Set(cueStarts),
    realPausesMs,
    cueBoundariesMs,
  };
}

/**
 * 从源文档无损切片重组英文文本。
 * 标点独立成 token 时（兼容旧词级源）紧贴前词，其余空格连接。
 */
export function sliceSourceText(
  doc: SourceDocument,
  startToken: number,
  endToken: number
): string {
  const parts: string[] = [];
  const safeStart = Math.max(0, startToken);
  const safeEnd = Math.min(doc.tokens.length, endToken);

  for (let i = safeStart; i < safeEnd; i++) {
    const text = doc.tokens[i].text;
    if (!text) continue;
    if (parts.length > 0 && PURE_ATTACHED_PUNCTUATION_RE.test(text)) {
      parts[parts.length - 1] += text;
    } else {
      parts.push(text);
    }
  }

  return parts.join(' ');
}

/**
 * 根据 token 半开区间构造 SourceSpan。
 * 仅当尾 token 恰好落在原 cue 结尾时才继承原 cue 的 endTimeSource；
 * 切在粗 cue 内部时结束时间为插值估算，标为 nextStart 以禁止静音微延。
 */
export function buildSourceSpan(
  doc: SourceDocument,
  startToken: number,
  endToken: number
): SourceSpan {
  const safeStart = Math.max(0, Math.min(startToken, doc.tokens.length));
  const safeEnd = Math.max(safeStart, Math.min(endToken, doc.tokens.length));
  if (safeStart >= safeEnd) {
    return {
      startToken: safeStart,
      endToken: safeEnd,
      startTime: 0,
      endTime: 0,
      text: '',
      endTimeSource: 'default',
    };
  }

  const first = doc.tokens[safeStart];
  const last = doc.tokens[safeEnd - 1];
  const lastCue = doc.cues[last.cueIndex];
  const endTimeSource: SubtitleEndTimeSource = last.isCueEnd
    ? (lastCue?.endTimeSource ?? 'explicit')
    : 'nextStart';

  return {
    startToken: safeStart,
    endToken: safeEnd,
    startTime: first.startTime,
    endTime: last.endTime,
    text: sliceSourceText(doc, safeStart, safeEnd),
    endTimeSource,
  };
}

function fnv1a32(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * 计算源字幕的确定性摘要，覆盖有序文本、起止时间、粒度与结束时间来源。
 */
export function computeSourceDigest(doc: SourceDocument): string {
  const serialized = [
    `g:${doc.granularity}`,
    `n:${doc.cues.length}`,
    ...doc.cues.map(
      (cue) => `${cue.startTime}-${cue.endTime}:${cue.endTimeSource}:${cue.text}`
    ),
  ].join('\u001f');

  const h1 = fnv1a32(serialized, 0x811c9dc5);
  const h2 = fnv1a32(`${serialized.length}|${serialized}`, 0x9e3779b1);
  return `${h1}${h2}`;
}

/**
 * 计算缓存与按需会话的统一计划签名（不含模型，切换模型不作废已完成缓存）。
 */
export function computePlanSignature(
  doc: SourceDocument,
  targetLanguage: string
): string {
  const normalizedLang = (targetLanguage || 'zh').trim().toLowerCase();
  return `p${PIPELINE_VERSION}:${normalizedLang}:${computeSourceDigest(doc)}`;
}

/**
 * 提取文本中的规范英文词数（排除纯标点与纯汉字）。
 */
export function countEnglishWords(text: string): number {
  const englishText = text.replace(/[\u4e00-\u9fff]/g, ' ');
  return englishText
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0 && !PURE_ATTACHED_PUNCTUATION_RE.test(token))
    .length;
}
