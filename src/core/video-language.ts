import type { VideoLanguageDetection } from '../types/index.js';

interface CaptionTrackLike {
  languageCode?: string;
  kind?: string;
}

interface AudioTrackLike {
  defaultCaptionTrackIndex?: number;
}

interface AdaptiveFormatLike {
  audioTrack?: {
    id?: string;
    audioIsDefault?: boolean;
    isAutoDubbed?: boolean;
  };
}

interface PlayerResponseLike {
  captions?: {
    playerCaptionsTracklistRenderer?: {
      captionTracks?: CaptionTrackLike[];
      audioTracks?: AudioTrackLike[];
      defaultAudioTrackIndex?: number;
    };
  };
  streamingData?: {
    adaptiveFormats?: AdaptiveFormatLike[];
  };
}

export function isEnglishLanguageCode(languageCode?: string): boolean {
  return /^en(?:-|$)/i.test((languageCode || '').trim());
}

function parseAudioTrackLanguageCode(trackId?: string): string | undefined {
  if (typeof trackId !== 'string') return undefined;
  const trimmed = trackId.trim();
  if (!trimmed) return undefined;
  const language = trimmed.split('.')[0]?.trim();
  return language || undefined;
}

function detectOriginalAudioLanguage(playerResponse: PlayerResponseLike): string | undefined {
  const formats = playerResponse.streamingData?.adaptiveFormats;
  if (!Array.isArray(formats) || formats.length === 0) {
    return undefined;
  }

  const audioTracks = formats
    .map((format) => format?.audioTrack)
    .filter((track): track is NonNullable<AdaptiveFormatLike['audioTrack']> => Boolean(track?.id));
  if (audioTracks.length === 0) {
    return undefined;
  }

  const nonDubbed = audioTracks.filter((track) => track.isAutoDubbed !== true);
  if (nonDubbed.length === 0) {
    return undefined;
  }

  const preferred =
    nonDubbed.find((track) => track.audioIsDefault) ||
    nonDubbed[0];

  return parseAudioTrackLanguageCode(preferred?.id);
}

/**
 * 基于 YouTube playerResponse 判定当前视频是否具备英文源字幕且原始语言为英文。
 * 优先依据原始（非自动配音）音轨语言，再回退到 ASR 轨，
 * 避免中文等视频因自动配音附带的英文 ASR 轨或人工英文字幕误触发自动翻译。
 */
export function detectOriginalEnglishFromPlayerResponse(
  playerResponse: unknown,
  videoId?: string
): VideoLanguageDetection {
  if (!playerResponse || typeof playerResponse !== 'object') {
    return {
      status: 'unavailable',
      videoId,
      hasEnglishTrack: false,
      isOriginalEnglish: false,
    };
  }

  const response = playerResponse as PlayerResponseLike;
  const renderer = response.captions?.playerCaptionsTracklistRenderer;
  const captionTracks = Array.isArray(renderer?.captionTracks)
    ? renderer.captionTracks
    : [];

  const englishTracks = captionTracks.filter((track) =>
    isEnglishLanguageCode(track.languageCode)
  );
  const hasEnglishTrack = englishTracks.length > 0;
  if (!hasEnglishTrack) {
    return {
      status: 'ready',
      videoId,
      hasEnglishTrack: false,
      isOriginalEnglish: false,
    };
  }

  // 1. 优先依据原始（非自动配音）音轨语言：多音轨/自动配音视频可能为英文配音生成英文 ASR 轨。
  const audioLanguage = detectOriginalAudioLanguage(response);
  if (audioLanguage) {
    return {
      status: 'ready',
      videoId,
      hasEnglishTrack: true,
      isOriginalEnglish: isEnglishLanguageCode(audioLanguage),
      sourceLanguage: audioLanguage,
    };
  }

  // 2. 无多音轨元数据时，ASR 自动语音识别轨反映原声语言。
  const asrTracks = captionTracks.filter((track) => track.kind === 'asr' && track.languageCode);
  if (asrTracks.length > 0) {
    const englishAsr = asrTracks.find((track) => isEnglishLanguageCode(track.languageCode));
    return {
      status: 'ready',
      videoId,
      hasEnglishTrack: true,
      isOriginalEnglish: Boolean(englishAsr),
      sourceLanguage: englishAsr?.languageCode || asrTracks[0].languageCode,
    };
  }

  // 3. 兜底：若仅存在英文轨，或默认字幕轨为英文，则判定为英文。
  if (captionTracks.length === englishTracks.length) {
    return {
      status: 'ready',
      videoId,
      hasEnglishTrack: true,
      isOriginalEnglish: true,
      sourceLanguage: englishTracks[0].languageCode,
    };
  }

  const defaultAudioIndex = typeof renderer?.defaultAudioTrackIndex === 'number'
    ? renderer.defaultAudioTrackIndex
    : 0;
  const defaultCaptionIndex = renderer?.audioTracks?.[defaultAudioIndex]?.defaultCaptionTrackIndex;
  const defaultTrack = typeof defaultCaptionIndex === 'number'
    ? captionTracks[defaultCaptionIndex]
    : undefined;
  if (defaultTrack && isEnglishLanguageCode(defaultTrack.languageCode)) {
    return {
      status: 'ready',
      videoId,
      hasEnglishTrack: true,
      isOriginalEnglish: true,
      sourceLanguage: defaultTrack.languageCode,
    };
  }

  return {
    status: 'ready',
    videoId,
    hasEnglishTrack: true,
    isOriginalEnglish: false,
    sourceLanguage: defaultTrack?.languageCode,
  };
}
