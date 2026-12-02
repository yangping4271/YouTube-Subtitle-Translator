/**
 * 双轨联合分屏与双轨同步静音微延模块（纯函数，无 DOM 依赖）。
 * - 中文按自然标点与阅读长度分屏，向原 cue 边界或真实停顿吸附；
 * - 长英文与中文协同共享源时间翻页点，短轨允许整句跨页留屏；
 * - 仅在明确源结束时间且存在真实正空隙时，双轨同步向静音借最多 500ms。
 */

import { isChinese, normalizeChinesePunctuation } from '../utils/punctuation.js';
import {
  countEnglishWords,
  REAL_PAUSE_THRESHOLD_MS,
  sliceSourceText,
  type SourceDocument,
  type SourceSpan,
} from './source-document.js';
import type { BilingualSubtitles, SubtitleEntry } from '../types/index.js';

export const ZH_MAX_SINGLE_SCREEN_UNITS = 22;
export const ZH_MIN_CHUNK_UNITS = 6;
export const EN_MAX_SINGLE_SCREEN_CHARS = 64;
export const EN_MAX_SINGLE_SCREEN_WORDS = 14;
export const EN_MIN_CHUNK_WORDS = 4;
export const MIN_SCREEN_DURATION_MS = 1200;
export const CUE_SNAP_RADIUS_MS = 1000;
export const WORD_SNAP_RADIUS_MS = 600;
export const TARGET_ZH_UNITS_PER_SECOND = 9.0;
export const MAX_SILENCE_EXTENSION_MS = 500;

const STRONG_ZH_BREAKS = new Set(['。', '！', '？', '；', '.', '!', '?', ';']);
const SOFT_ZH_BREAKS = new Set(['，', '、', '：', ',', ':']);
const CLOSING_QUOTES_BRACKETS = new Set(['"', "'", '”', '’', '」', '』', '》', ')', '）', ']', '】']);
const PURE_PUNCTUATION_RE = /^[.,!?;:…。，！？；：、]+$/;
const EDGE_PUNCT_RE = /^[.,!?;:…。，！？；：、"“”'‘’]+|[.,!?;:…。，！？；：、"“”'‘’]+$/g;
const LEADING_PHRASE_WORDS = new Set([
  'and', 'but', 'or', 'so', 'with', 'for', 'in', 'on', 'to', 'from',
  'that', 'which', 'when', 'while', 'because', 'although', 'if', 'where',
]);

export interface TranslatedSpanInput {
  span: SourceSpan;
  rawTranslation: string;
}

interface TextSlice {
  text: string;
  startTime: number;
  endTime: number;
}

function isCjkCodePoint(code: number): boolean {
  return (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf);
}

function isAsciiAlphaNum(char: string): boolean {
  return /^[A-Za-z0-9]$/.test(char);
}

/**
 * 估算中文字幕的有效阅读长度（中文汉字按 1，英文/数字词按 2，忽略标点空白）。
 */
export function countReadingUnits(text: string): number {
  let count = 0;
  let inAsciiWord = false;

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isCjkCodePoint(code)) {
      if (inAsciiWord) {
        count += 2;
        inAsciiWord = false;
      }
      count += 1;
    } else if (isAsciiAlphaNum(text[i])) {
      inAsciiWord = true;
    } else if (inAsciiWord) {
      count += 2;
      inAsciiWord = false;
    }
  }

  if (inAsciiWord) {
    count += 2;
  }

  return count;
}

/**
 * 压缩空白并补齐中英间距，保留句内/句尾标点供分屏判断。
 */
function prepareChineseForSplitting(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, '$1 $2');
}

function findChineseBreakIndices(text: string): Array<{ index: number; isStrong: boolean }> {
  const candidates: Array<{ index: number; isStrong: boolean }> = [];

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = i + 1;
    if (next >= text.length) continue;

    let isStrong: boolean | null = null;
    if (STRONG_ZH_BREAKS.has(ch)) {
      const isInnerDot = ch === '.'
        && i > 0
        && isAsciiAlphaNum(text[i - 1])
        && isAsciiAlphaNum(text[next]);
      if (!isInnerDot) {
        isStrong = true;
      }
    } else if (SOFT_ZH_BREAKS.has(ch)) {
      const isNumericComma = ch === ','
        && i > 0
        && /\d/.test(text[i - 1])
        && /\d/.test(text[next]);
      if (!isNumericComma) {
        isStrong = false;
      }
    }

    if (isStrong === null) continue;

    // 紧随的闭引号/右括号归入前屏，避免孤立出现在后屏开头。
    let cutIndex = next;
    while (cutIndex < text.length && CLOSING_QUOTES_BRACKETS.has(text[cutIndex])) {
      cutIndex++;
    }
    if (cutIndex < text.length) {
      candidates.push({ index: cutIndex, isStrong });
    }
  }

  return candidates;
}

function snapCutTime(
  idealMs: number,
  startMs: number,
  endMs: number,
  anchors: number[],
  snapRadiusMs: number
): number {
  let best = idealMs;
  let bestDist = Number.POSITIVE_INFINITY;

  for (const anchor of anchors) {
    if (anchor - startMs < MIN_SCREEN_DURATION_MS || endMs - anchor < MIN_SCREEN_DURATION_MS) {
      continue;
    }
    const dist = Math.abs(anchor - idealMs);
    if (dist <= snapRadiusMs && dist < bestDist) {
      bestDist = dist;
      best = anchor;
    }
  }

  return best;
}

function splitChineseRecursive(
  text: string,
  startTime: number,
  endTime: number,
  anchors: number[],
  snapRadiusMs: number,
  depth: number
): TextSlice[] {
  const units = countReadingUnits(text);
  const duration = endTime - startTime;

  if (
    depth >= 2
    || units <= ZH_MAX_SINGLE_SCREEN_UNITS
    || duration < MIN_SCREEN_DURATION_MS * 2
  ) {
    return [{ text, startTime, endTime }];
  }

  const candidates = findChineseBreakIndices(text);
  if (candidates.length === 0) {
    return [{ text, startTime, endTime }];
  }

  let best: { left: string; right: string; cutMs: number; score: number } | null = null;

  for (const { index, isStrong } of candidates) {
    const left = text.slice(0, index).trim();
    const right = text.slice(index).trim();
    const lUnits = countReadingUnits(left);
    const rUnits = countReadingUnits(right);
    if (lUnits < ZH_MIN_CHUNK_UNITS || rUnits < ZH_MIN_CHUNK_UNITS) continue;

    const totalUnits = lUnits + rUnits;
    const idealMs = startTime + Math.round((duration * lUnits) / totalUnits);
    const cutMs = snapCutTime(idealMs, startTime, endTime, anchors, snapRadiusMs);
    if (cutMs - startTime < MIN_SCREEN_DURATION_MS || endTime - cutMs < MIN_SCREEN_DURATION_MS) {
      continue;
    }

    const imbalance = Math.abs(lUnits - rUnits) / totalUnits;
    const score = (isStrong ? 0.25 : 0) - imbalance;
    if (!best || score > best.score) {
      best = { left, right, cutMs, score };
    }
  }

  if (!best) {
    return [{ text, startTime, endTime }];
  }

  const leftAnchors = anchors.filter((t) => t > startTime && t < best!.cutMs);
  const rightAnchors = anchors.filter((t) => t > best!.cutMs && t < endTime);
  return [
    ...splitChineseRecursive(best.left, startTime, best.cutMs, leftAnchors, snapRadiusMs, depth + 1),
    ...splitChineseRecursive(best.right, best.cutMs, endTime, rightAnchors, snapRadiusMs, depth + 1),
  ];
}

function hasClausePunctuation(tokenText: string): boolean {
  const stripped = tokenText.replace(/["'”’)\]]+$/, '');
  const last = stripped[stripped.length - 1];
  return last === ',' || last === ';' || last === ':' || last === '，' || last === '；' || last === '：';
}

function isLeadingPhraseWord(tokenText: string): boolean {
  const normalized = tokenText.replace(EDGE_PUNCT_RE, '').toLowerCase();
  return LEADING_PHRASE_WORDS.has(normalized);
}

function countSpanRangeWords(doc: SourceDocument, start: number, end: number): number {
  let count = 0;
  for (let i = start; i < end; i++) {
    if (doc.tokens[i].text && !PURE_PUNCTUATION_RE.test(doc.tokens[i].text)) {
      count++;
    }
  }
  return count;
}

function estimateIdealEnglishCut(
  doc: SourceDocument,
  subStart: number,
  subEnd: number,
  targetMs: number,
  windowStartMs: number,
  windowEndMs: number
): number {
  if (doc.granularity === 'word') {
    for (let i = subStart; i < subEnd; i++) {
      const mid = (doc.tokens[i].startTime + doc.tokens[i].endTime) / 2;
      if (mid >= targetMs) {
        return i;
      }
    }
    return subEnd - 1;
  }

  const duration = Math.max(1, windowEndMs - windowStartMs);
  const ratio = Math.max(0, Math.min(1, (targetMs - windowStartMs) / duration));
  return subStart + Math.round((subEnd - subStart) * ratio);
}

interface EnglishCutSelection {
  tokenCut: number;
  cutMs: number;
}

/**
 * 在英文源 token 区间内寻找最合适的切点，返回英文切点索引与对应真实源时间。
 * 两侧必须满足最短屏长与最少词数，避免短闪屏与词组撕裂。
 */
function findEnglishTokenCut(
  doc: SourceDocument,
  subStart: number,
  subEnd: number,
  targetMs: number,
  minCutMs: number,
  maxCutMs: number,
  remainingAfter: number
): EnglishCutSelection | null {
  const lo = subStart + EN_MIN_CHUNK_WORDS;
  const hi = subEnd - remainingAfter * EN_MIN_CHUNK_WORDS;
  if (lo > hi) return null;

  const ideal = Math.min(
    Math.max(
      estimateIdealEnglishCut(
        doc,
        subStart,
        subEnd,
        targetMs,
        doc.tokens[subStart].startTime,
        doc.tokens[subEnd - 1].endTime
      ),
      lo
    ),
    hi
  );

  const searchLo = Math.max(lo, ideal - 4);
  const searchHi = Math.min(hi, ideal + 4);

  let best: (EnglishCutSelection & { score: number }) | null = null;

  for (let cut = searchLo; cut <= searchHi; cut++) {
    if (PURE_PUNCTUATION_RE.test(doc.tokens[cut].text)) continue;
    if (countSpanRangeWords(doc, subStart, cut) < EN_MIN_CHUNK_WORDS) continue;
    if (countSpanRangeWords(doc, cut, subEnd) < remainingAfter * EN_MIN_CHUNK_WORDS) continue;

    const cutMs = doc.tokens[cut].startTime;
    if (cutMs < minCutMs || cutMs > maxCutMs) continue;

    const isCueBoundary = doc.cueStartSet.has(cut);
    const afterClause = hasClausePunctuation(doc.tokens[cut - 1].text);
    const beforeLead = isLeadingPhraseWord(doc.tokens[cut].text);
    const gap = doc.tokens[cut].startTime - doc.tokens[cut - 1].endTime;

    let score = 0;
    if (isCueBoundary && afterClause) score += 42;
    else if (isCueBoundary) score += 28;
    else if (afterClause) score += 24;

    if (doc.granularity === 'word' && gap >= REAL_PAUSE_THRESHOLD_MS) {
      score += 24;
    }
    if (beforeLead) {
      score += 12;
    }

    score -= Math.abs(cut - ideal) * 1.6;
    if (!best || score > best.score) {
      best = { tokenCut: cut, cutMs, score };
    }
  }

  return best ? { tokenCut: best.tokenCut, cutMs: best.cutMs } : null;
}

function isEnglishTooLong(text: string): boolean {
  return text.length > EN_MAX_SINGLE_SCREEN_CHARS || countEnglishWords(text) > EN_MAX_SINGLE_SCREEN_WORDS;
}

function splitEnglishRecursive(
  doc: SourceDocument,
  startToken: number,
  endToken: number,
  startTime: number,
  endTime: number,
  depth: number
): TextSlice[] {
  const text = sliceSourceText(doc, startToken, endToken);
  if (!text) return [];
  const tooLong = depth === 0
    ? isEnglishTooLong(text)
    : text.length > 72 || countEnglishWords(text) > 16;
  if (depth >= 2 || !tooLong || endTime - startTime < MIN_SCREEN_DURATION_MS * 2) {
    return [{ text, startTime, endTime }];
  }

  const midMs = Math.round((startTime + endTime) / 2);
  const cut = findEnglishTokenCut(
    doc,
    startToken,
    endToken,
    midMs,
    startTime + MIN_SCREEN_DURATION_MS,
    endTime - MIN_SCREEN_DURATION_MS,
    1
  );
  if (!cut) {
    return [{ text, startTime, endTime }];
  }

  const left = splitEnglishRecursive(doc, startToken, cut.tokenCut, startTime, cut.cutMs, depth + 1);
  const right = splitEnglishRecursive(doc, cut.tokenCut, endToken, cut.cutMs, endTime, depth + 1);
  const merged = left.length > 0 && right.length > 0
    ? [...left, ...right]
    : [{ text, startTime, endTime }];
  return merged.length <= 3 ? merged : [
    { text: sliceSourceText(doc, startToken, cut.tokenCut), startTime, endTime: cut.cutMs },
    { text: sliceSourceText(doc, cut.tokenCut, endToken), startTime: cut.cutMs, endTime },
  ];
}

function finalizeChineseText(text: string, targetIsChinese: boolean): string {
  return targetIsChinese ? normalizeChinesePunctuation(text) : text.trim();
}

function layoutSingleSentence(
  doc: SourceDocument,
  span: SourceSpan,
  rawTranslation: string,
  targetIsChinese: boolean
): { english: TextSlice[]; chinese: TextSlice[] } {
  const duration = span.endTime - span.startTime;
  const trimmedTranslation = rawTranslation.trim();
  const anchors = doc.granularity === 'word'
    ? doc.realPausesMs.filter((t) => t > span.startTime && t < span.endTime)
    : doc.cueBoundariesMs.filter((t) => t > span.startTime && t < span.endTime);
  const snapRadiusMs = doc.granularity === 'word' ? WORD_SNAP_RADIUS_MS : CUE_SNAP_RADIUS_MS;

  // 1. 中文分屏（仅中文目标语言）
  let zhSlices: TextSlice[];
  if (!trimmedTranslation) {
    zhSlices = [];
  } else if (targetIsChinese) {
    const prepared = prepareChineseForSplitting(trimmedTranslation);
    zhSlices = splitChineseRecursive(
      prepared,
      span.startTime,
      span.endTime,
      anchors,
      snapRadiusMs,
      0
    );
  } else {
    zhSlices = [{ text: trimmedTranslation, startTime: span.startTime, endTime: span.endTime }];
  }

  const enTooLong = isEnglishTooLong(span.text);

  // 2. 英文不超长：保留 1 屏贯穿整句，允许中文独立多屏翻页
  if (!enTooLong) {
    const finalizedZh = zhSlices
      .map((slice) => ({
        ...slice,
        text: finalizeChineseText(slice.text, targetIsChinese),
      }))
      .filter((slice) => slice.text.length > 0);
    return {
      english: [{ text: span.text, startTime: span.startTime, endTime: span.endTime }],
      chinese: finalizedZh,
    };
  }

  // 3. 英文超长且中文只有 1 屏（或空）：按源边界递归拆分（最多 3 屏），中文保持 1 屏
  if (zhSlices.length <= 1) {
    const finalizedZh = zhSlices
      .map((slice) => ({
        ...slice,
        text: finalizeChineseText(slice.text, targetIsChinese),
      }))
      .filter((slice) => slice.text.length > 0);

    return {
      english: splitEnglishRecursive(
        doc,
        span.startToken,
        span.endToken,
        span.startTime,
        span.endTime,
        0
      ),
      chinese: finalizedZh,
    };
  }

  // 4. 中英文都超长：联合配对切点，共同翻页时间采用最终英文切点的真实源时间
  const pairedCuts: Array<{ zhBoundaryIndex: number; tokenCut: number; cutMs: number }> = [];
  let tokenCursor = span.startToken;
  let timeCursor = span.startTime;

  for (let i = 0; i < zhSlices.length - 1; i++) {
    const remaining = zhSlices.length - 1 - i;
    const zhTargetMs = zhSlices[i].endTime;
    const minCutMs = timeCursor + MIN_SCREEN_DURATION_MS;
    const maxCutMs = span.endTime - remaining * MIN_SCREEN_DURATION_MS;
    if (minCutMs > maxCutMs) continue;

    const cut = findEnglishTokenCut(
      doc,
      tokenCursor,
      span.endToken,
      zhTargetMs,
      minCutMs,
      maxCutMs,
      remaining
    );
    if (!cut) continue;

    pairedCuts.push({
      zhBoundaryIndex: i,
      tokenCut: cut.tokenCut,
      cutMs: cut.cutMs,
    });
    tokenCursor = cut.tokenCut;
    timeCursor = cut.cutMs;
  }

  // 若全部或部分中文切点成功与英文对齐，更新中文对应翻页点为英文真实源时间，实现同帧同步翻页。
  const syncedZh = zhSlices.map((slice) => ({ ...slice }));
  for (const pair of pairedCuts) {
    syncedZh[pair.zhBoundaryIndex].endTime = pair.cutMs;
    syncedZh[pair.zhBoundaryIndex + 1].startTime = pair.cutMs;
  }

  // 验证调整后的中文所有分屏均保持有效正时长；若出现倒置则回退为原中文切点、英文独立单屏。
  const zhValid = syncedZh.every((slice) => slice.endTime - slice.startTime >= MIN_SCREEN_DURATION_MS);
  if (pairedCuts.length > 0 && zhValid) {
    const enSlices: TextSlice[] = [];
    let startTok = span.startToken;
    let startT = span.startTime;

    for (const pair of pairedCuts) {
      const pieceText = sliceSourceText(doc, startTok, pair.tokenCut);
      if (pieceText) {
        enSlices.push({ text: pieceText, startTime: startT, endTime: pair.cutMs });
      }
      startTok = pair.tokenCut;
      startT = pair.cutMs;
    }

    const tailText = sliceSourceText(doc, startTok, span.endToken);
    if (tailText) {
      enSlices.push({ text: tailText, startTime: startT, endTime: span.endTime });
    }

    if (enSlices.length > 0) {
      return {
        english: enSlices,
        chinese: syncedZh
          .map((slice) => ({
            ...slice,
            text: finalizeChineseText(slice.text, targetIsChinese),
          }))
          .filter((slice) => slice.text.length > 0),
      };
    }
  }

  // 配对失败（如语序倒装或时长不足）：英文保持整句跨页留屏，中文仍按合法切点翻页。
  return {
    english: [{ text: span.text, startTime: span.startTime, endTime: span.endTime }],
    chinese: zhSlices
      .map((slice) => ({
        ...slice,
        text: finalizeChineseText(slice.text, targetIsChinese),
      }))
      .filter((slice) => slice.text.length > 0),
  };
}

/**
 * 将已翻译的整句列表排版为双语显示轨道，并执行安全的双轨同步静音微延。
 * partial 与 final 复用此纯函数，保证屏幕切点完全一致。
 */
export function layoutBilingualBatch(
  doc: SourceDocument,
  items: TranslatedSpanInput[],
  targetLanguage: string,
  nextBoundaryStartTimeMs: number | null = null
): BilingualSubtitles {
  const targetIsChinese = isChinese(targetLanguage);
  const english: SubtitleEntry[] = [];
  const chinese: SubtitleEntry[] = [];

  interface SentenceTailRef {
    span: SourceSpan;
    lastEnIndex: number;
    lastZhIndex: number;
  }
  const tailRefs: SentenceTailRef[] = [];

  for (const { span, rawTranslation } of items) {
    if (!span.text) continue;

    const laidOut = layoutSingleSentence(doc, span, rawTranslation, targetIsChinese);
    let lastEnIndex = -1;
    let lastZhIndex = -1;

    for (const enSlice of laidOut.english) {
      lastEnIndex = english.length;
      english.push({
        index: english.length + 1,
        startTime: enSlice.startTime,
        endTime: enSlice.endTime,
        text: enSlice.text,
      });
    }

    for (const zhSlice of laidOut.chinese) {
      lastZhIndex = chinese.length;
      chinese.push({
        index: chinese.length + 1,
        startTime: zhSlice.startTime,
        endTime: zhSlice.endTime,
        text: zhSlice.text,
      });
    }

    tailRefs.push({ span, lastEnIndex, lastZhIndex });
  }

  // 安全静音微延：仅对明确源结束时间（explicit）且存在真实正空隙的句末双轨同步微延。
  for (let i = 0; i < tailRefs.length; i++) {
    const ref = tailRefs[i];
    if (ref.span.endTimeSource !== 'explicit') continue;
    if (ref.lastZhIndex < 0) continue;

    const nextStartMs = i + 1 < tailRefs.length
      ? tailRefs[i + 1].span.startTime
      : nextBoundaryStartTimeMs;
    if (nextStartMs === null || nextStartMs <= ref.span.endTime) continue;

    const lastZh = chinese[ref.lastZhIndex];
    const shownDuration = lastZh.endTime - lastZh.startTime;
    const units = countReadingUnits(lastZh.text);
    const desiredMs = Math.max(
      MIN_SCREEN_DURATION_MS,
      Math.round((units / TARGET_ZH_UNITS_PER_SECOND) * 1000)
    );
    if (shownDuration >= desiredMs) continue;

    const availableGap = nextStartMs - ref.span.endTime;
    const extendMs = Math.min(
      MAX_SILENCE_EXTENSION_MS,
      desiredMs - shownDuration,
      availableGap
    );

    if (extendMs > 0) {
      lastZh.endTime += extendMs;
      if (ref.lastEnIndex >= 0 && english[ref.lastEnIndex].endTime === ref.span.endTime) {
        english[ref.lastEnIndex].endTime += extendMs;
      }
    }
  }

  return { english, chinese };
}
