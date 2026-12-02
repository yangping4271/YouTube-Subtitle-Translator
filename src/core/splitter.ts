/**
 * 断句与批次规划模块：
 * - 有标点段落：本地强句界扫描 + 超长句安全预切，零 LLM 断句直通翻译；
 * - 局部稀疏无标点区间：纯文本 <br> 断句 + 词序列等价校验 + 源切片切点回填，失败局部确定性兜底。
 */

import { setupLogger } from '../utils/logger.js';
import { buildSplitPrompt } from './prompts.js';
import {
  buildSourceSpan,
  REAL_PAUSE_THRESHOLD_MS,
  sliceSourceText,
  type SourceDocument,
  type SourceSpan,
} from './source-document.js';
import type { CancellationSignal } from '../utils/cancellation.js';
import type { ChatOptions } from '../types/index.js';

const logger = setupLogger('splitter');

export const MAX_GAP_MS = 1500;
export const LONG_SENTENCE_MAX_WORDS = 32;
export const LONG_SENTENCE_MAX_MS = 11_000;
export const LONG_SENTENCE_HARD_COMMA_WORDS = 45;
export const SPARSE_RUN_MIN_WORDS = 40;
export const SPARSE_RUN_MIN_DURATION_MS = 15_000;
export const SPARSE_RUN_DURATION_MIN_WORDS = 25;
export const SPLIT_LLM_TARGET_MAX_WORDS = 35;
export const SPLIT_LLM_POST_MAX_WORDS = 45;
export const DETERMINISTIC_FALLBACK_MAX_WORDS = 24;
export const ON_DEMAND_BATCH_MAX_DURATION_MS = 45_000;

const COMMON_ABBREVIATIONS = new Set([
  'mr.', 'mrs.', 'ms.', 'dr.', 'prof.', 'sr.', 'jr.', 'st.', 'vs.', 'etc.',
  'e.g.', 'i.e.', 'fig.', 'no.', 'inc.', 'ltd.', 'corp.',
  'jan.', 'feb.', 'mar.', 'apr.', 'jun.', 'jul.', 'aug.', 'sep.', 'sept.', 'oct.', 'nov.', 'dec.',
]);

const LEADING_CLAUSE_WORDS = new Set([
  'and', 'but', 'or', 'so', 'yet', 'because', 'although', 'though',
  'while', 'whereas', 'when', 'if', 'unless', 'since', 'before', 'after',
  'which', 'that', 'who', 'where',
]);

const PURE_PUNCTUATION_RE = /^[.,!?;:…。，！？；：、]+$/;
const EDGE_COMPARE_PUNCT_RE = /^[.,!?;:…。，！？；：、"“”'‘’]+|[.,!?;:…。，！？；：、"“”'‘’]+$/g;
const TRAILING_CLOSERS_RE = /["'”’)\]]+$/;

export interface PlannedUnit {
  startToken: number;
  endToken: number;
  startTime: number;
  endTime: number;
  wordCount: number;
  needsSplit: boolean;
}

export interface PlannedBatch {
  index: number;
  units: PlannedUnit[];
  startTime: number;
  endTime: number;
  nextBatchStartTime: number | null;
}

export interface SplitChatClient {
  callChat(
    systemPrompt: string,
    userPrompt: string,
    options?: ChatOptions
  ): Promise<string>;
}

function isWordToken(text: string): boolean {
  return text.length > 0 && !PURE_PUNCTUATION_RE.test(text);
}

function countRangeWords(doc: SourceDocument, start: number, end: number): number {
  let count = 0;
  for (let i = start; i < end; i++) {
    if (isWordToken(doc.tokens[i].text)) {
      count++;
    }
  }
  return count;
}

function stripTrailingClosers(text: string): string {
  return text.replace(TRAILING_CLOSERS_RE, '');
}

function isAbbreviationToken(core: string): boolean {
  const lower = core.toLowerCase();
  if (COMMON_ABBREVIATIONS.has(lower)) return true;
  // U.S. / U.K. / a.m. / p.m.
  if (/^(?:[a-z]\.){2,}$/i.test(core)) return true;
  // 单大写字母缩写（如 J. K. Rowling）
  if (/^[A-Z]\.$/.test(core)) return true;
  return false;
}

function isStrongSentenceEndAt(doc: SourceDocument, index: number): boolean {
  const token = doc.tokens[index];
  if (!token) return false;
  const raw = token.text.trim();
  if (!raw) return false;

  const core = stripTrailingClosers(raw);
  if (!core) return false;

  const nextToken = doc.tokens[index + 1];
  const prevToken = doc.tokens[index - 1];

  // 独立点号 token 夹在数字之间（如旧词级源 "5" "." "6"）不是句末
  if (core === '.') {
    if (prevToken && nextToken && /\d$/.test(prevToken.text) && /^\d/.test(nextToken.text)) {
      return false;
    }
    return true;
  }

  // 省略号：后接小写字母时保留为句内停顿
  if (core.endsWith('...') || core.endsWith('…')) {
    if (nextToken && /^[a-z]/.test(nextToken.text)) {
      return false;
    }
    return true;
  }

  const lastChar = core[core.length - 1];
  if (lastChar === '!' || lastChar === '?' || lastChar === '。' || lastChar === '！' || lastChar === '？') {
    return true;
  }

  if (lastChar === '.') {
    if (isAbbreviationToken(core)) {
      return false;
    }
    return true;
  }

  return false;
}

function hasClausePunctuationAt(doc: SourceDocument, index: number): boolean {
  const token = doc.tokens[index];
  if (!token) return false;
  const core = stripTrailingClosers(token.text.trim());
  if (!core) return false;
  const last = core[core.length - 1];
  return last === ',' || last === ';' || last === ':' || last === '，' || last === '；' || last === '：';
}

function countInternalClausePunctuation(doc: SourceDocument, start: number, end: number): number {
  let count = 0;
  for (let i = start; i < end - 1; i++) {
    if (hasClausePunctuationAt(doc, i)) {
      count++;
    }
  }
  return count;
}

function hasReliableBreakAfter(doc: SourceDocument, index: number): boolean {
  const nextIndex = index + 1;
  if (nextIndex >= doc.tokens.length) return false;
  if (doc.granularity === 'word') {
    return doc.tokens[nextIndex].startTime - doc.tokens[index].endTime >= REAL_PAUSE_THRESHOLD_MS;
  }
  return doc.cueStartSet.has(nextIndex);
}

/**
 * 第一阶段：沿 token 流按强句末标点与 >1500ms 大停顿扫描初始区间。
 */
function scanStrongRanges(doc: SourceDocument): Array<[number, number]> {
  const n = doc.tokens.length;
  if (n === 0) return [];

  const ranges: Array<[number, number]> = [];
  let start = 0;

  for (let i = 0; i < n; i++) {
    const isLast = i === n - 1;
    const gapToNext = !isLast
      ? doc.tokens[i + 1].startTime - doc.tokens[i].endTime
      : 0;

    // 若下一个 token 是纯独立附着标点（如老 SRV3 独立 '.'），等消费到它再判断。
    const nextIsStandaloneStrong = !isLast && /^[.!?。！？]+$/.test(doc.tokens[i + 1].text);
    const shouldBreak = isLast
      || gapToNext > MAX_GAP_MS
      || (!nextIsStandaloneStrong && isStrongSentenceEndAt(doc, i));

    if (shouldBreak) {
      if (i + 1 > start) {
        ranges.push([start, i + 1]);
      }
      start = i + 1;
    }
  }

  return ranges;
}

function isSparseUnpunctuatedRange(doc: SourceDocument, start: number, end: number): boolean {
  const words = countRangeWords(doc, start, end);
  if (words < SPARSE_RUN_DURATION_MIN_WORDS) return false;

  const durationMs = doc.tokens[end - 1].endTime - doc.tokens[start].startTime;
  const exceedsLength = words > SPARSE_RUN_MIN_WORDS
    || (durationMs > SPARSE_RUN_MIN_DURATION_MS && words >= SPARSE_RUN_DURATION_MIN_WORDS);
  if (!exceedsLength) return false;

  const clausePuncts = countInternalClausePunctuation(doc, start, end);
  return clausePuncts < Math.floor(words / 15);
}

/**
 * 超长有标点句的本地安全预切：
 * 优先在「从句标点 + 原 cue 边界 / 真实停顿」切；极端长句（>45词）退而在居中逗号切。
 */
function presplitLongPunctuatedRange(
  doc: SourceDocument,
  start: number,
  end: number,
  depth = 0
): Array<[number, number]> {
  if (depth >= 2) return [[start, end]];

  const words = countRangeWords(doc, start, end);
  const durationMs = doc.tokens[end - 1].endTime - doc.tokens[start].startTime;
  if (words <= LONG_SENTENCE_MAX_WORDS && durationMs <= LONG_SENTENCE_MAX_MS) {
    return [[start, end]];
  }

  const minSideTokens = 6;
  if (end - start < minSideTokens * 2) {
    return [[start, end]];
  }

  const mid = start + Math.floor((end - start) / 2);
  let bestReliableCut: number | null = null;
  let bestReliableDist = Number.POSITIVE_INFINITY;
  let bestPlainCut: number | null = null;
  let bestPlainDist = Number.POSITIVE_INFINITY;

  for (let i = start + minSideTokens - 1; i < end - minSideTokens; i++) {
    if (!hasClausePunctuationAt(doc, i)) continue;
    const cut = i + 1;
    if (countRangeWords(doc, start, cut) < 6 || countRangeWords(doc, cut, end) < 6) {
      continue;
    }

    const dist = Math.abs(cut - mid);
    if (dist < bestPlainDist) {
      bestPlainDist = dist;
      bestPlainCut = cut;
    }

    if (hasReliableBreakAfter(doc, i) && dist < bestReliableDist) {
      bestReliableDist = dist;
      bestReliableCut = cut;
    }
  }

  const chosenCut = bestReliableCut
    ?? (words > LONG_SENTENCE_HARD_COMMA_WORDS ? bestPlainCut : null);
  if (chosenCut === null) {
    return [[start, end]];
  }

  return [
    ...presplitLongPunctuatedRange(doc, start, chosenCut, depth + 1),
    ...presplitLongPunctuatedRange(doc, chosenCut, end, depth + 1),
  ];
}

function isLeadingClauseWord(text: string): boolean {
  const normalized = text.replace(EDGE_COMPARE_PUNCT_RE, '').toLowerCase();
  return LEADING_CLAUSE_WORDS.has(normalized);
}

/**
 * 确定性均衡切分（修复旧实现全零 gap 切在最前面的问题）：
 * 在每个理想切点附近按「真实正 gap > 原 cue 边界 > 从句标点 > 连词前 > 最居中位置」选点。
 */
export function deterministicSplitRange(
  doc: SourceDocument,
  start: number,
  end: number,
  maxWordsPerPart: number = DETERMINISTIC_FALLBACK_MAX_WORDS
): Array<[number, number]> {
  const totalWords = countRangeWords(doc, start, end);
  if (totalWords <= maxWordsPerPart || end - start <= 2) {
    return [[start, end]];
  }

  const numParts = Math.ceil(totalWords / maxWordsPerPart);
  const totalTokens = end - start;
  const cuts: number[] = [];
  let prevCut = start;

  for (let part = 1; part < numParts; part++) {
    const remainingParts = numParts - part;
    const ideal = start + Math.round((totalTokens * part) / numParts);
    const minCut = prevCut + 4;
    const maxCut = end - remainingParts * 4;
    if (minCut > maxCut) break;

    const searchRadius = Math.max(5, Math.floor(totalTokens / (numParts * 3)));
    const searchLo = Math.max(minCut, ideal - searchRadius);
    const searchHi = Math.min(maxCut, ideal + searchRadius);

    let bestCut = Math.min(Math.max(ideal, minCut), maxCut);
    let bestScore = Number.NEGATIVE_INFINITY;

    for (let cut = searchLo; cut <= searchHi; cut++) {
      // 不把独立附着标点切到下一段开头
      if (PURE_PUNCTUATION_RE.test(doc.tokens[cut].text)) continue;

      const gap = doc.tokens[cut].startTime - doc.tokens[cut - 1].endTime;
      const isCueBoundary = doc.cueStartSet.has(cut);
      const afterClausePunct = hasClausePunctuationAt(doc, cut - 1);
      const beforeClauseWord = isLeadingClauseWord(doc.tokens[cut].text);

      let score = 0;
      if (gap >= REAL_PAUSE_THRESHOLD_MS) {
        score += 30 + Math.min(gap / 100, 20);
      } else if (gap > 0) {
        score += 8 + Math.min(gap / 50, 5);
      }
      if (afterClausePunct) score += 18;
      if (isCueBoundary) score += 14;
      if (beforeClauseWord) score += 8;

      const distPenalty = Math.abs(cut - ideal) * 0.6;
      score -= distPenalty;

      if (score > bestScore) {
        bestScore = score;
        bestCut = cut;
      }
    }

    cuts.push(bestCut);
    prevCut = bestCut;
  }

  const out: Array<[number, number]> = [];
  let cursor = start;
  for (const cut of cuts) {
    if (cut > cursor && cut < end) {
      out.push([cursor, cut]);
      cursor = cut;
    }
  }
  if (cursor < end) {
    out.push([cursor, end]);
  }
  return out.length > 0 ? out : [[start, end]];
}

/**
 * 构建带局部稀疏路由标记的规划单元，并按词数与时长确定性装批。
 */
export function planTranslationBatches(
  doc: SourceDocument,
  maxBatchWords: number = 120,
  maxBatchDurationMs: number = ON_DEMAND_BATCH_MAX_DURATION_MS
): PlannedBatch[] {
  if (doc.tokens.length === 0) return [];

  const strongRanges = scanStrongRanges(doc);
  const units: PlannedUnit[] = [];

  const pushUnit = (start: number, end: number, needsSplit: boolean): void => {
    if (start >= end) return;
    units.push({
      startToken: start,
      endToken: end,
      startTime: doc.tokens[start].startTime,
      endTime: doc.tokens[end - 1].endTime,
      wordCount: countRangeWords(doc, start, end),
      needsSplit,
    });
  };

  for (const [start, end] of strongRanges) {
    if (isSparseUnpunctuatedRange(doc, start, end)) {
      const subRanges = countRangeWords(doc, start, end) > maxBatchWords
        ? deterministicSplitRange(doc, start, end, maxBatchWords)
        : [[start, end] as [number, number]];
      for (const [s, e] of subRanges) {
        pushUnit(s, e, true);
      }
      continue;
    }

    const presplit = presplitLongPunctuatedRange(doc, start, end, 0);
    for (const [ps, pe] of presplit) {
      const words = countRangeWords(doc, ps, pe);
      if (isSparseUnpunctuatedRange(doc, ps, pe)) {
        const subRanges = words > maxBatchWords
          ? deterministicSplitRange(doc, ps, pe, maxBatchWords)
          : [[ps, pe] as [number, number]];
        for (const [s, e] of subRanges) {
          pushUnit(s, e, true);
        }
      } else if (words > maxBatchWords) {
        for (const [s, e] of deterministicSplitRange(doc, ps, pe, maxBatchWords)) {
          pushUnit(s, e, false);
        }
      } else {
        pushUnit(ps, pe, false);
      }
    }
  }

  const rawBatches: PlannedUnit[][] = [];
  let current: PlannedUnit[] = [];
  let currentWords = 0;

  for (const unit of units) {
    const currentStart = current[0]?.startTime ?? unit.startTime;
    const projectedDuration = unit.endTime - currentStart;
    const exceedsWords = currentWords + unit.wordCount > maxBatchWords;
    const exceedsDuration = projectedDuration > maxBatchDurationMs;

    if (current.length > 0 && (exceedsWords || exceedsDuration)) {
      rawBatches.push(current);
      current = [unit];
      currentWords = unit.wordCount;
    } else {
      current.push(unit);
      currentWords += unit.wordCount;
    }
  }

  if (current.length > 0) {
    rawBatches.push(current);
  }

  return rawBatches.map((batchUnits, index) => {
    const nextBatch = rawBatches[index + 1];
    return {
      index,
      units: batchUnits,
      startTime: batchUnits[0].startTime,
      endTime: batchUnits[batchUnits.length - 1].endTime,
      nextBatchStartTime: nextBatch ? nextBatch[0].startTime : null,
    };
  });
}

function extractComparableWords(text: string): string[] {
  const words: string[] = [];
  for (const raw of text.trim().split(/\s+/)) {
    const normalized = raw.replace(EDGE_COMPARE_PUNCT_RE, '').toLowerCase();
    if (normalized.length > 0) {
      words.push(normalized);
    }
  }
  return words;
}

function snapCutToNearbyCueBoundary(
  doc: SourceDocument,
  cut: number,
  rangeStart: number,
  rangeEnd: number
): number {
  if (doc.granularity === 'word' || doc.cueStartSet.has(cut)) {
    return cut;
  }

  let best: number | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let delta = -2; delta <= 2; delta++) {
    const candidate = cut + delta;
    if (candidate <= rangeStart || candidate >= rangeEnd) continue;
    if (!doc.cueStartSet.has(candidate)) continue;
    if (countRangeWords(doc, rangeStart, candidate) < 4 || countRangeWords(doc, candidate, rangeEnd) < 4) {
      continue;
    }
    const dist = Math.abs(delta);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }

  return best ?? cut;
}

function splitRangeByLargeGaps(
  doc: SourceDocument,
  start: number,
  end: number
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let cursor = start;
  for (let i = start; i < end - 1; i++) {
    const gap = doc.tokens[i + 1].startTime - doc.tokens[i].endTime;
    if (gap > MAX_GAP_MS) {
      out.push([cursor, i + 1]);
      cursor = i + 1;
    }
  }
  if (cursor < end) {
    out.push([cursor, end]);
  }
  return out;
}

/**
 * 将 <br> 断句模型输出按「忽略大小写与外围句读标点的逐词等价」映射回源 token 切点。
 * 校验通过时只取切点下标，不采纳模型改写的文本；校验失败返回 null。
 */
export function alignBrokenTextToSourceRanges(
  doc: SourceDocument,
  startToken: number,
  endToken: number,
  llmResponse: string
): Array<[number, number]> | null {
  const cleaned = llmResponse.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const segments = cleaned
    .split(/<br\s*\/?>/i)
    .map((segment) => segment.replace(/\s+/g, ' ').trim())
    .filter((segment) => segment.length > 0);

  if (segments.length === 0) {
    return null;
  }

  const tokenWords: string[][] = [];
  const sourceComparable: string[] = [];
  for (let i = startToken; i < endToken; i++) {
    const words = extractComparableWords(doc.tokens[i].text);
    tokenWords.push(words);
    sourceComparable.push(...words);
  }

  const segmentWordLists = segments.map(extractComparableWords).filter((list) => list.length > 0);
  const llmComparable = segmentWordLists.flat();

  if (llmComparable.length !== sourceComparable.length) {
    return null;
  }
  for (let i = 0; i < sourceComparable.length; i++) {
    if (llmComparable[i] !== sourceComparable[i]) {
      return null;
    }
  }

  // 按每段词数推进源 token 游标，紧随的 0-词独立标点归入前段。
  const rawCuts: number[] = [];
  let tokenCursor = 0;
  let consumedWords = 0;
  let targetWords = 0;

  for (let segIdx = 0; segIdx < segmentWordLists.length - 1; segIdx++) {
    targetWords += segmentWordLists[segIdx].length;
    while (tokenCursor < tokenWords.length && consumedWords < targetWords) {
      consumedWords += tokenWords[tokenCursor].length;
      tokenCursor++;
    }
    while (tokenCursor < tokenWords.length && tokenWords[tokenCursor].length === 0) {
      tokenCursor++;
    }
    const cut = startToken + tokenCursor;
    if (cut > startToken && cut < endToken) {
      rawCuts.push(cut);
    }
  }

  const finalRanges: Array<[number, number]> = [];
  let cursor = startToken;
  for (const rawCut of rawCuts) {
    const snapped = snapCutToNearbyCueBoundary(doc, rawCut, cursor, endToken);
    if (snapped > cursor && snapped < endToken) {
      finalRanges.push([cursor, snapped]);
      cursor = snapped;
    }
  }
  if (cursor < endToken) {
    finalRanges.push([cursor, endToken]);
  }

  // 保障不跨大停顿，且对模型漏切的超长段兜底补切。
  const refined: Array<[number, number]> = [];
  for (const [s, e] of finalRanges) {
    for (const [gs, ge] of splitRangeByLargeGaps(doc, s, e)) {
      if (countRangeWords(doc, gs, ge) > SPLIT_LLM_POST_MAX_WORDS) {
        refined.push(...deterministicSplitRange(doc, gs, ge, DETERMINISTIC_FALLBACK_MAX_WORDS));
      } else {
        refined.push([gs, ge]);
      }
    }
  }

  return refined.length > 0 ? refined : [[startToken, endToken]];
}

function isFatalApiOrAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || error.name === 'ApiRequestError') {
    return true;
  }
  return typeof (error as Error & { status?: unknown }).status === 'number';
}

/**
 * 仅对标记 needsSplit 的局部稀疏区间调用 <br> 断句模型；
 * 校验失败或非致命异常时局部退回确定性切分，绝不改写源词与时间。
 */
export async function resolveBatchSpans(
  doc: SourceDocument,
  batch: PlannedBatch,
  client: SplitChatClient,
  batchIndex?: number,
  signal?: CancellationSignal
): Promise<SourceSpan[]> {
  const spans: SourceSpan[] = [];
  const batchPrefix = batchIndex !== undefined ? `[批次${batchIndex}] ` : '';

  for (const unit of batch.units) {
    if (!unit.needsSplit) {
      for (const [gs, ge] of splitRangeByLargeGaps(doc, unit.startToken, unit.endToken)) {
        const span = buildSourceSpan(doc, gs, ge);
        if (span.text) spans.push(span);
      }
      continue;
    }

    const sourceText = sliceSourceText(doc, unit.startToken, unit.endToken);
    let resolvedRanges: Array<[number, number]> | null = null;

    try {
      const response = await client.callChat(
        buildSplitPrompt({ maxWordCountEnglish: SPLIT_LLM_TARGET_MAX_WORDS }),
        sourceText,
        {
          temperature: 0.2,
          timeout: 80000,
          signal,
        }
      );

      if (response) {
        resolvedRanges = alignBrokenTextToSourceRanges(
          doc,
          unit.startToken,
          unit.endToken,
          response
        );
      }
      if (!resolvedRanges) {
        logger.info(`${batchPrefix}稀疏区间断句校验未通过，使用本地确定性切分`);
      }
    } catch (error) {
      if (isFatalApiOrAbortError(error)) {
        throw error;
      }
      logger.info(`${batchPrefix}稀疏区间断句失败，回退本地确定性切分`);
    }

    const ranges = resolvedRanges ?? deterministicSplitRange(
      doc,
      unit.startToken,
      unit.endToken,
      DETERMINISTIC_FALLBACK_MAX_WORDS
    );

    for (const [s, e] of ranges) {
      for (const [gs, ge] of splitRangeByLargeGaps(doc, s, e)) {
        const span = buildSourceSpan(doc, gs, ge);
        if (span.text) spans.push(span);
      }
    }
  }

  return spans;
}
