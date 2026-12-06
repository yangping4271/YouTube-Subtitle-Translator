import { describe, expect, it, vi } from 'vitest';

import { detectOriginalEnglishFromPlayerResponse } from '../../src/core/video-language.js';
import { createYouTubeSubtitleAcquirer } from '../../src/core/subtitle-acquisition.js';

describe('detectOriginalEnglishFromPlayerResponse', () => {
  it('ASR 轨为英文时判定为原始英文视频', () => {
    const result = detectOriginalEnglishFromPlayerResponse({
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { languageCode: 'en', kind: 'asr' },
            { languageCode: 'zh-Hans' },
          ],
        },
      },
    }, 'vid-en');

    expect(result).toEqual({
      status: 'ready',
      videoId: 'vid-en',
      hasEnglishTrack: true,
      isOriginalEnglish: true,
      sourceLanguage: 'en',
    });
  });

  it('中文视频即使附带人工英文字幕也不误判为原始英文视频', () => {
    const result = detectOriginalEnglishFromPlayerResponse({
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { languageCode: 'zh-Hans', kind: 'asr' },
            { languageCode: 'en' },
          ],
        },
      },
    }, 'vid-zh');

    expect(result).toEqual({
      status: 'ready',
      videoId: 'vid-zh',
      hasEnglishTrack: true,
      isOriginalEnglish: false,
      sourceLanguage: 'zh-Hans',
    });
  });

  it('没有英文字幕轨时返回 hasEnglishTrack: false', () => {
    const result = detectOriginalEnglishFromPlayerResponse({
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [{ languageCode: 'ja', kind: 'asr' }],
        },
      },
    }, 'vid-ja');

    expect(result.hasEnglishTrack).toBe(false);
    expect(result.isOriginalEnglish).toBe(false);
  });

  it('无 ASR 轨时优先参考非自动配音的默认原始音轨语言', () => {
    const englishOriginal = detectOriginalEnglishFromPlayerResponse({
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [{ languageCode: 'en-US' }, { languageCode: 'es' }],
        },
      },
      streamingData: {
        adaptiveFormats: [
          { audioTrack: { id: 'es.4', isAutoDubbed: true } },
          { audioTrack: { id: 'en-US.4', audioIsDefault: true, isAutoDubbed: false } },
        ],
      },
    }, 'vid-audio-en');
    expect(englishOriginal.isOriginalEnglish).toBe(true);
    expect(englishOriginal.sourceLanguage).toBe('en-US');

    const japaneseOriginal = detectOriginalEnglishFromPlayerResponse({
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [{ languageCode: 'en' }, { languageCode: 'ja' }],
        },
      },
      streamingData: {
        adaptiveFormats: [
          { audioTrack: { id: 'en.4', isAutoDubbed: true } },
          { audioTrack: { id: 'ja.4', audioIsDefault: true, isAutoDubbed: false } },
        ],
      },
    }, 'vid-audio-ja');
    expect(japaneseOriginal.hasEnglishTrack).toBe(true);
    expect(japaneseOriginal.isOriginalEnglish).toBe(false);
  });

  it('中文原声视频因英文自动配音附带英文 ASR 轨时，仍判定为非原始英文视频', () => {
    const zhLocale = detectOriginalEnglishFromPlayerResponse({
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { languageCode: 'en', kind: 'asr' },
            { languageCode: 'zh' },
          ],
          audioTracks: [
            { defaultCaptionTrackIndex: 1 },
            { defaultCaptionTrackIndex: 1 },
          ],
          defaultAudioTrackIndex: 1,
        },
      },
      streamingData: {
        adaptiveFormats: [
          { audioTrack: { id: 'en-US.10', audioIsDefault: false, isAutoDubbed: true } },
          { audioTrack: { id: 'zh-Hant.4', audioIsDefault: true } },
        ],
      },
    }, 'fwqStUqiuuY');
    expect(zhLocale).toEqual({
      status: 'ready',
      videoId: 'fwqStUqiuuY',
      hasEnglishTrack: true,
      isOriginalEnglish: false,
      sourceLanguage: 'zh-Hant',
    });

    // 英文界面下自动配音轨可能被标为 audioIsDefault: true，仍须以非自动配音的原始音轨为准。
    const enLocale = detectOriginalEnglishFromPlayerResponse({
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { languageCode: 'zh' },
            { languageCode: 'en', kind: 'asr' },
          ],
        },
      },
      streamingData: {
        adaptiveFormats: [
          { audioTrack: { id: 'en-US.10', audioIsDefault: true, isAutoDubbed: true } },
          { audioTrack: { id: 'zh-Hant.4', audioIsDefault: false } },
        ],
      },
    }, 'fwqStUqiuuY');
    expect(enLocale).toEqual({
      status: 'ready',
      videoId: 'fwqStUqiuuY',
      hasEnglishTrack: true,
      isOriginalEnglish: false,
      sourceLanguage: 'zh-Hant',
    });
  });

  it('全部音轨均标记为自动配音时不将其误判为原始音轨，回退到 ASR 判定', () => {
    const result = detectOriginalEnglishFromPlayerResponse({
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { languageCode: 'en' },
            { languageCode: 'zh-Hans', kind: 'asr' },
          ],
        },
      },
      streamingData: {
        adaptiveFormats: [
          { audioTrack: { id: 'en-US.10', audioIsDefault: true, isAutoDubbed: true } },
        ],
      },
    }, 'vid-only-dubbed');

    expect(result.hasEnglishTrack).toBe(true);
    expect(result.isOriginalEnglish).toBe(false);
    expect(result.sourceLanguage).toBe('zh-Hans');
  });

  it('无 ASR 与音轨元数据时，仅有英文轨判为英文，多语歧义保守跳过', () => {
    const onlyEnglish = detectOriginalEnglishFromPlayerResponse({
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [{ languageCode: 'en' }],
        },
      },
    });
    expect(onlyEnglish.isOriginalEnglish).toBe(true);

    const ambiguous = detectOriginalEnglishFromPlayerResponse({
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [{ languageCode: 'en' }, { languageCode: 'zh-Hans' }],
        },
      },
    });
    expect(ambiguous.hasEnglishTrack).toBe(true);
    expect(ambiguous.isOriginalEnglish).toBe(false);
  });
});

describe('subtitle acquisition allowPanelFallback', () => {
  it('allowPanelFallback: false 时转写接口失败后不展开页面面板', async () => {
    const acquireTranscriptPanelSubtitles = vi.fn(async () => [
      { startTime: 0, endTime: 2, text: 'should not be used' },
    ]);
    const acquirer = createYouTubeSubtitleAcquirer({
      acquireTranscriptApiSubtitles: async () => {
        throw new Error('转写接口暂不可用');
      },
      acquireTranscriptPanelSubtitles,
      reportAcquisition: async () => {},
    });

    await expect(
      acquirer.acquire('vid-auto', { allowPanelFallback: false })
    ).rejects.toThrow('转写接口暂不可用');
    expect(acquireTranscriptPanelSubtitles).not.toHaveBeenCalled();
  });
});
