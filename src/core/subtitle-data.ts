/**
 * 非语音标注识别工具（如 [music]、(applause)）。
 */

const NON_SPEECH_CUES = new Set([
  'applause',
  'background noise',
  'cheering',
  'cheers',
  'chuckling',
  'chuckles',
  'clapping',
  'coughing',
  'coughs',
  'inaudible',
  'laughing',
  'laughter',
  'laughs',
  'music',
  'noise',
  'sighing',
  'sighs',
  'silence',
  'snort',
  'snorts',
]);

export function isNonSpeechCue(text: string): boolean {
  const match = text.trim().match(/^(?:\[([^\]]+)\]|\(([^)]+)\))$/);
  if (!match) return false;

  const cue = (match[1] || match[2]).trim().toLowerCase();
  return NON_SPEECH_CUES.has(cue);
}
