export interface VoiceTypingLangOption {
  code: string;
  shortCode: "km" | "en" | "zh" | "th" | "vi" | "ko" | "ja" | "tl";
  labelKh: string;
}

export const GOOGLE_VOICE_TYPING_LANGS: VoiceTypingLangOption[] = [
  { code: "km-KH", shortCode: "km", labelKh: "ខ្មែរ (km-KH)" },
  { code: "en-US", shortCode: "en", labelKh: "អង់គ្លេស (en-US)" },
  { code: "zh-CN", shortCode: "zh", labelKh: "ចិន (zh-CN)" },
  { code: "th-TH", shortCode: "th", labelKh: "ថៃ (th-TH)" },
  { code: "vi-VN", shortCode: "vi", labelKh: "វៀតណាម (vi-VN)" },
  { code: "ko-KR", shortCode: "ko", labelKh: "កូរ៉េ (ko-KR)" },
  { code: "ja-JP", shortCode: "ja", labelKh: "ជប៉ុន (ja-JP)" },
  { code: "fil-PH", shortCode: "tl", labelKh: "ហ្វីលីពីន (fil-PH)" },
];

export interface WebSpeechAlternativeLike {
  transcript: string;
  confidence?: number;
}

export interface WebSpeechResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: WebSpeechAlternativeLike;
}

export interface WebSpeechResultEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: WebSpeechResultLike;
  };
}

export interface WebSpeechErrorEventLike {
  error: string;
  message?: string;
}

export interface WebSpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives?: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((ev: WebSpeechErrorEventLike) => void) | null;
  onresult: ((ev: WebSpeechResultEventLike) => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type WebSpeechCtor = new () => WebSpeechRecognitionLike;

export function getWebSpeechRecognitionCtor(): WebSpeechCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: WebSpeechCtor;
    webkitSpeechRecognition?: WebSpeechCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export function isWebSpeechSupported(): boolean {
  return getWebSpeechRecognitionCtor() !== null;
}

export function mapWebSpeechErrorToKhmer(code: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "សូមអនុញ្ញាតសិទ្ធិមីក្រូហ្វូន (Microphone Permission) ក្នុង Browser ជាមុនសិន។";
    case "audio-capture":
      return "រកមិនឃើញមីក្រូហ្វូនសម្រាប់ថតសំឡេងទេ។ សូមពិនិត្យមីក្រូហ្វូនរបស់អ្នក។";
    case "network":
      return "Google Voice Typing ត្រូវការអ៊ីនធឺណិត ឬត្រូវបានបិទក្នុង Browser នេះ — សូមសាកល្បងរបៀប OpenAI Whisper (គ្មាន API Key)។";
    case "no-speech":
      return "មិនទាន់ឮសំឡេងនិយាយទេ — សូមនិយាយឱ្យជិតមីក្រូហ្វូន។";
    case "aborted":
      return "";
    default:
      return `Google Voice Typing មានបញ្ហា (${code})។`;
  }
}

export async function decodeBlobTo16kMono(blob: Blob): Promise<Float32Array> {
  const arrayBuffer = await blob.arrayBuffer();
  const decodeCtx = new AudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await decodeCtx.decodeAudioData(arrayBuffer);
  } finally {
    await decodeCtx.close().catch(() => {});
  }
  if (!decoded || decoded.duration < 0.1 || decoded.numberOfChannels === 0) {
    throw new Error("សំឡេងថតខ្លីពេក ឬមិនមានទិន្នន័យសំឡេង។");
  }
  const targetRate = 16000;
  const targetLength = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const offlineCtx = new OfflineAudioContext(1, targetLength, targetRate);
  const source = offlineCtx.createBufferSource();
  source.buffer = decoded;
  source.connect(offlineCtx.destination);
  source.start(0);
  const rendered = await offlineCtx.startRendering();
  return rendered.getChannelData(0);
}
