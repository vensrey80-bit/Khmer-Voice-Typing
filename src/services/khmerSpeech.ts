import type { SpeakerGender, SpeakerSegment } from "../utils/speakerBridge";
import type { DiscoveryManifest } from "../utils/ttsClient";
import {
  analyzeWithZeroKeyWhisper,
  isLocalWhisperAvailable,
  prewarmBrowserWhisper,
  type VoiceTypingEngineMode,
  type WhisperModelChoice,
  type WhisperSourceLang,
} from "./whisperLocalClient";

export type { SpeakerGender, SpeakerSegment };
export type { VoiceTypingEngineMode, WhisperModelChoice, WhisperSourceLang };

export interface SpeakerAnalysisOptions {
  engineMode?: VoiceTypingEngineMode;
  whisperModel?: WhisperModelChoice;
  sourceLang?: WhisperSourceLang;
  localServer?: DiscoveryManifest | null;
  onProgressPercent?: (percent: number) => void;
  onEngineResolved?: (info: {
    via: "local-server" | "browser-onnx" | "gemini";
    model: string;
  }) => void;
}

export type SpeechLanguageMode = "km" | "auto" | "translate-km";

export type TargetTranslationLang =
  | "km"
  | "en"
  | "zh"
  | "th"
  | "vi"
  | "ko"
  | "fil";

export interface TargetTranslationLanguageOption {
  code: TargetTranslationLang;
  labelKh: string;
  nativeLabel: string;
}

export const TARGET_TRANSLATION_LANGUAGES: TargetTranslationLanguageOption[] = [
  { code: "km", labelKh: "ខ្មែរ", nativeLabel: "ខ្មែរ" },
  { code: "en", labelKh: "អង់គ្លេស", nativeLabel: "English" },
  { code: "zh", labelKh: "ចិន", nativeLabel: "中文" },
  { code: "th", labelKh: "ថៃ", nativeLabel: "ไทย" },
  { code: "vi", labelKh: "វៀតណាម", nativeLabel: "Tiếng Việt" },
  { code: "ko", labelKh: "កូរ៉េ", nativeLabel: "한국어" },
  { code: "fil", labelKh: "ហ្វីលីពីន", nativeLabel: "Filipino" },
];

export function getTranslationLangLabelKh(code: string): string {
  const match = TARGET_TRANSLATION_LANGUAGES.find((l) => l.code === code);
  return match ? match.labelKh : code.toUpperCase();
}

function toApiLanguageHint(mode: SpeechLanguageMode): string {
  if (mode === "translate-km") return "translate-km";
  if (mode === "auto") return "km-en";
  return "km";
}

function encodeWavFromFloat32(
  chunks: Float32Array[],
  sampleRate: number
): { blob: Blob | null; reason?: "too-short" | "silent" } {
  const rate = Math.round(sampleRate) || 16000;
  let totalSamples = 0;
  let maxAmp = 0;
  for (const c of chunks) {
    totalSamples += c.length;
    for (let i = 0; i < c.length; i++) {
      const a = Math.abs(c[i]);
      if (a > maxAmp) maxAmp = a;
    }
  }
  if (totalSamples < rate * 0.25) {
    return { blob: null, reason: "too-short" };
  }
  if (maxAmp < 0.0001) {
    return { blob: null, reason: "silent" };
  }

  const dataByteLength = totalSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataByteLength, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const s = Math.max(-1, Math.min(1, chunk[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }

  return { blob: new Blob([buffer], { type: "audio/wav" }) };
}

async function postJsonApi<T>(
  url: string,
  payload: unknown,
  fallbackError: string
): Promise<T> {
  const attemptFetch = async (): Promise<{
    res: Response;
    rawText: string;
    parsed: (T & { error?: string }) | null;
  }> => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const rawText = await res.text();
    let parsed: (T & { error?: string }) | null = null;
    try {
      parsed = rawText ? (JSON.parse(rawText) as T & { error?: string }) : null;
    } catch {
      parsed = null;
    }
    return { res, rawText, parsed };
  };

  let result = await attemptFetch();
  if (!result.parsed && result.rawText.trimStart().startsWith("<")) {
    await new Promise((r) => setTimeout(r, 1200));
    result = await attemptFetch();
  }

  const { res, rawText, parsed } = result;
  if (!parsed) {
    if (res.status === 413) {
      throw new Error(
        "ទំហំឯកសារសំឡេងធំពេកមិនអាចផ្ញើបានទេ។ សូមសាកល្បងឯកសារតូចជាង 15MB។"
      );
    }
    if (rawText.trimStart().startsWith("<")) {
      throw new Error(
        "ម៉ាស៊ីនមេកំពុងរៀបចំឡើងវិញ ឬទទួលបានទំព័រ HTML ជំនួសទិន្នន័យ។ សូមផ្ទុកទំព័រឡើងវិញ (Refresh) រួចសាកល្បងម្តងទៀត។"
      );
    }
    throw new Error(fallbackError);
  }
  if (!res.ok) {
    throw new Error(parsed.error || fallbackError);
  }
  return parsed;
}

async function blobToBase64AndMime(
  blob: Blob
): Promise<{ base64: string; mimeType: string }> {
  if (!blob || blob.size < 128) {
    throw new Error(
      "ទិន្នន័យសំឡេងទទេ ឬខ្លីពេក។ សូមសាកល្បងថត ឬជ្រើសរើសឯកសារម្តងទៀត។"
    );
  }

  const base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      const raw = (commaIdx >= 0 ? result.slice(commaIdx + 1) : result).trim();
      if (!raw) {
        reject(new Error("ទិន្នន័យសំឡេងទទេ ឬមិនអាចអានបាន។"));
        return;
      }
      resolve(raw);
    };
    reader.onerror = () =>
      reject(new Error("មិនអាចអានឯកសារសំឡេងបានទេ។"));
    reader.readAsDataURL(blob);
  });

  const fileName = blob instanceof File ? blob.name.toLowerCase() : "";
  let resolvedMime = (blob.type || "").split(";")[0].trim().toLowerCase();
  if (!resolvedMime || resolvedMime === "application/octet-stream") {
    if (fileName.endsWith(".mp4")) resolvedMime = "video/mp4";
    else if (fileName.endsWith(".mov")) resolvedMime = "video/quicktime";
    else if (fileName.endsWith(".webm")) resolvedMime = "video/webm";
    else if (fileName.endsWith(".mp3")) resolvedMime = "audio/mp3";
    else if (fileName.endsWith(".wav")) resolvedMime = "audio/wav";
    else if (fileName.endsWith(".m4a")) resolvedMime = "audio/mp4";
    else if (fileName.endsWith(".aac")) resolvedMime = "audio/aac";
    else if (fileName.endsWith(".ogg")) resolvedMime = "audio/ogg";
    else if (fileName.endsWith(".flac")) resolvedMime = "audio/flac";
    else resolvedMime = "audio/wav";
  }

  return { base64, mimeType: resolvedMime };
}

export async function analyzeSpeakersInAudioBlob(
  blob: Blob,
  languageHint: SpeechLanguageMode,
  offsetSeconds = 0,
  translateToKhmer = false,
  targetLang: TargetTranslationLang = "km",
  options?: SpeakerAnalysisOptions & { onProgress?: (stage: string) => void }
): Promise<SpeakerSegment[]> {
  const engineMode = options?.engineMode ?? "whisper-auto";
  const isTranslate = translateToKhmer || languageHint === "translate-km";

  if (engineMode === "whisper-auto" || engineMode === "google-voice-whisper") {
    const fileLike =
      blob instanceof File
        ? blob
        : new File([blob], "media.wav", { type: blob.type || "audio/wav" });
    return analyzeSpeakersInMediaFile(
      fileLike,
      languageHint,
      options?.onProgress,
      isTranslate,
      targetLang,
      options
    );
  }

  options?.onEngineResolved?.({ via: "gemini", model: "gemini" });
  options?.onProgressPercent?.(20);
  const { base64, mimeType } = await blobToBase64AndMime(blob);
  options?.onProgressPercent?.(35);
  const data = await postJsonApi<{ segments?: SpeakerSegment[] }>(
    "/api/analyze-speakers",
    {
      audioBase64: base64,
      mimeType,
      languageHint: toApiLanguageHint(languageHint),
      offsetSeconds,
      translateToKhmer: isTranslate,
      targetLang,
    },
    "មិនអាចវិភាគសំឡេងតួអង្គបានទេ។"
  );
  options?.onProgressPercent?.(100);
  return Array.isArray(data.segments) ? data.segments : [];
}

export async function analyzeSpeakersInMediaFile(
  file: File,
  languageHint: SpeechLanguageMode,
  onProgress?: (stage: string) => void,
  translateToKhmer = false,
  targetLang: TargetTranslationLang = "km",
  options?: SpeakerAnalysisOptions
): Promise<SpeakerSegment[]> {
  if (!file || file.size < 128) {
    throw new Error("ឯកសារនេះទទេ ឬមានទំហំតូចពេកមិនអាចវិភាគបានទេ។");
  }

  const engineMode = options?.engineMode ?? "whisper-auto";
  const isWhisperFamily =
    engineMode === "whisper-auto" || engineMode === "google-voice-whisper";
  const whisperModel = options?.whisperModel ?? "auto";
  const isTranslate = translateToKhmer || languageHint === "translate-km";
  const targetLabel = getTranslationLangLabelKh(targetLang);
  const isVideoLike =
    file.type.startsWith("video/") ||
    /\.(mp4|mov|m4v|webm|mkv)$/i.test(file.name);

  if (isWhisperFamily) {
    prewarmBrowserWhisper(whisperModel, options?.localServer);
  }

  let decodedPcm: Float32Array | null = null;
  const targetRate = 16000;

  try {
    options?.onProgressPercent?.(8);
    onProgress?.(
      isVideoLike
        ? isTranslate
          ? `កំពុងទាញយកសំឡេងពីវីដេអូ ដើម្បីបកប្រែជា${targetLabel}...`
          : "កំពុងទាញយកសំឡេងពីវីដេអូ ដើម្បីវិភាគតួអង្គ..."
        : isTranslate
        ? `កំពុងរៀបចំសំឡេងដើមដើម្បីបកប្រែជា${targetLabel}...`
        : "កំពុងរៀបចំសំឡេងដើម្បីវិភាគតួអង្គ..."
    );
    const arrayBuffer = await file.arrayBuffer();
    const decodeCtx = new AudioContext();
    let decoded: AudioBuffer;
    try {
      decoded = await decodeCtx.decodeAudioData(arrayBuffer);
    } finally {
      await decodeCtx.close().catch(() => {});
    }

    if (!decoded || decoded.duration < 0.25 || decoded.numberOfChannels === 0) {
      throw new Error("NO_AUDIO_TRACK");
    }

    const targetLength = Math.max(1, Math.ceil(decoded.duration * targetRate));
    const offlineCtx = new OfflineAudioContext(1, targetLength, targetRate);
    const source = offlineCtx.createBufferSource();
    source.buffer = decoded;
    source.connect(offlineCtx.destination);
    source.start(0);
    const rendered = await offlineCtx.startRendering();
    decodedPcm = rendered.getChannelData(0);
    options?.onProgressPercent?.(16);
  } catch (decodeErr) {
    if (isWhisperFamily) {
      throw new Error(
        decodeErr instanceof Error && decodeErr.message === "NO_AUDIO_TRACK"
          ? isVideoLike
            ? "ឯកសារវីដេអូនេះមិនមានសំឡេង (Audio Track) សម្រាប់វិភាគទេ។"
            : "ឯកសារសំឡេងនេះទទេ ឬមិនមានសំឡេងសម្រាប់វិភាគទេ។"
          : isVideoLike
          ? "មិនអាចទាញយកសំឡេងពីឯកសារវីដេអូនេះនៅក្នុង Browser បានទេ។ សូមសាកល្បងវីដេអូ MP4/WEBM ធម្មតា។"
          : "មិនអាចអានឯកសារសំឡេងនេះនៅក្នុង Browser បានទេ។ សូមសាកល្បងឯកសារ MP3, WAV, M4A ឬ OGG ធម្មតា។"
      );
    }

    if (file.size > 15 * 1024 * 1024) {
      throw new Error(
        "មិនអាចទាញយកសំឡេងពីឯកសារ MP4 នេះដោយផ្ទាល់បានទេ ហើយឯកសារមានទំហំធំជាង 15MB។ សូមសាកល្បងឯកសារតូចជាងនេះ ឬឯកសារ MP3/WAV។"
      );
    }

    options?.onProgressPercent?.(20);
    onProgress?.(
      isTranslate
        ? `កំពុងបកប្រែសំឡេងដើមទៅជា${targetLabel}...`
        : "កំពុងវិភាគសំឡេង ប្រុស / ស្រី ពីឯកសារ..."
    );
    return analyzeSpeakersInAudioBlob(
      file,
      languageHint,
      0,
      isTranslate,
      targetLang,
      { ...options, engineMode: "gemini" }
    );
  }

  const chunkSamples = targetRate * 180;
  const totalChunks = Math.max(
    1,
    Math.ceil(decodedPcm.length / chunkSamples)
  );
  const allSegments: SpeakerSegment[] = [];

  const hasLocalWhisper = isLocalWhisperAvailable(options?.localServer);
  const wantsKhmerOrAuto =
    languageHint === "km" ||
    languageHint === "auto" ||
    options?.sourceLang === "km" ||
    !options?.sourceLang ||
    options?.sourceLang === "auto";
  const preferServerGeminiForKhmerOrAuto =
    isWhisperFamily &&
    !hasLocalWhisper &&
    whisperModel === "auto" &&
    wantsKhmerOrAuto;

  const needWavBlob =
    !isWhisperFamily ||
    hasLocalWhisper ||
    preferServerGeminiForKhmerOrAuto;

  for (let idx = 0; idx < totalChunks; idx++) {
    const start = idx * chunkSamples;
    const end = Math.min(decodedPcm.length, start + chunkSamples);
    const slice = decodedPcm.subarray(start, end);
    let wavBlob: Blob | null = null;
    if (needWavBlob) {
      const encoded = encodeWavFromFloat32([slice], targetRate);
      if (!encoded.blob) continue;
      wavBlob = encoded.blob;
    }

    const chunkStartPct = 18 + (idx / totalChunks) * 78;
    const chunkSpanPct = 78 / totalChunks;

    let handledByServerGemini = false;
    if (preferServerGeminiForKhmerOrAuto && wavBlob) {
      try {
        options?.onProgressPercent?.(
          Math.round(chunkStartPct + chunkSpanPct * 0.25)
        );
        onProgress?.(
          totalChunks > 1
            ? isTranslate
              ? `កំពុងវិភាគសំឡេងខ្មែរ/ស្វ័យប្រវត្តិ → ${targetLabel} (ភាគ ${idx + 1}/${totalChunks})...`
              : `កំពុងស្តាប់ភាសាខ្មែរ និងវិភាគតួអង្គ (ភាគ ${idx + 1}/${totalChunks})...`
            : isTranslate
            ? `កំពុងស្តាប់សំឡេងដើមដោយស្វ័យប្រវត្តិ និងបកប្រែ → ${targetLabel}...`
            : "កំពុងស្តាប់សំឡេងភាសាខ្មែរតាមអក្ខរាវិរុទ្ធ..."
        );
        const { base64, mimeType } = await blobToBase64AndMime(wavBlob);
        const data = await postJsonApi<{ segments?: SpeakerSegment[] }>(
          "/api/analyze-speakers",
          {
            audioBase64: base64,
            mimeType,
            languageHint: toApiLanguageHint(languageHint),
            offsetSeconds: idx * 180,
            translateToKhmer: isTranslate,
            targetLang,
          },
          "មិនអាចវិភាគសំឡេងតួអង្គបានទេ។"
        );
        if (Array.isArray(data.segments)) {
          options?.onEngineResolved?.({ via: "gemini", model: "gemini" });
          allSegments.push(...data.segments);
          options?.onProgressPercent?.(
            Math.round(chunkStartPct + chunkSpanPct)
          );
          handledByServerGemini = true;
        }
      } catch {
        handledByServerGemini = false;
      }
    }

    if (handledByServerGemini) {
      continue;
    }

    if (isWhisperFamily) {
      const res = await analyzeWithZeroKeyWhisper({
        audioSamples: slice,
        wavBlob,
        sampleRate: targetRate,
        languageMode: languageHint,
        sourceLang: options?.sourceLang,
        translateToTarget: isTranslate,
        targetLang,
        modelChoice: whisperModel,
        localServer: options?.localServer,
        offsetSeconds: idx * 180,
        onProgress,
        onProgressPercent: (subPct) => {
          const clamped = Math.max(0, Math.min(100, subPct));
          options?.onProgressPercent?.(
            Math.round(chunkStartPct + (clamped / 100) * chunkSpanPct)
          );
        },
      });
      options?.onEngineResolved?.({
        via: res.usedVia,
        model: res.usedModel,
      });
      allSegments.push(...res.segments);
    } else {
      options?.onProgressPercent?.(Math.round(chunkStartPct + chunkSpanPct * 0.25));
      onProgress?.(
        totalChunks > 1
          ? isTranslate
            ? `កំពុងបកប្រែសំឡេងដើម → ${targetLabel} (ភាគ ${idx + 1}/${totalChunks})...`
            : `កំពុងវិភាគសំឡេង ប្រុស/ស្រី (ភាគ ${idx + 1}/${totalChunks})...`
          : isTranslate
          ? `កំពុងវិភាគតួអង្គ និងបកប្រែសំឡេងដើម → ${targetLabel}...`
          : "កំពុងវិភាគសំឡេង ប្រុស / ស្រី តាមឃ្លា និងវិនាទី..."
      );

      if (!wavBlob) continue;
      options?.onEngineResolved?.({ via: "gemini", model: "gemini" });
      const { base64, mimeType } = await blobToBase64AndMime(wavBlob);
      const data = await postJsonApi<{ segments?: SpeakerSegment[] }>(
        "/api/analyze-speakers",
        {
          audioBase64: base64,
          mimeType,
          languageHint: toApiLanguageHint(languageHint),
          offsetSeconds: idx * 180,
          translateToKhmer: isTranslate,
          targetLang,
        },
        "មិនអាចវិភាគសំឡេងតួអង្គបានទេ។"
      );
      if (Array.isArray(data.segments)) {
        allSegments.push(...data.segments);
      }
      options?.onProgressPercent?.(Math.round(chunkStartPct + chunkSpanPct));
    }
  }

  options?.onProgressPercent?.(100);
  if (allSegments.length === 0) {
    throw new Error("មិនមានសំឡេងនិយាយត្រូវបានរកឃើញនៅក្នុងឯកសារនេះទេ។");
  }
  return allSegments;
}

export function formatTimestampSec(seconds: number): string {
  const safe = Math.max(0, seconds);
  const totalTenths = Math.round(safe * 10);
  const mins = Math.floor(totalTenths / 600);
  const wholeSecs = Math.floor((totalTenths % 600) / 10);
  const tenths = totalTenths % 10;
  return `${String(mins).padStart(2, "0")}:${String(wholeSecs).padStart(
    2,
    "0"
  )}.${tenths}`;
}

export function formatDiarizedScript(
  segments: SpeakerSegment[],
  langMode: "original" | "all" | string = "original"
): string {
  return segments
    .map((s) => {
      const header = `[${formatTimestampSec(s.startSec)} – ${formatTimestampSec(
        s.endSec
      )}] ${s.speakerLabel}:`;
      if (langMode === "original") {
        return `${header} ${s.text}`;
      }
      if (langMode === "all") {
        const trLines = Object.entries(s.translations ?? {})
          .map(([code, txt]) => {
            const label = getTranslationLangLabelKh(code);
            return `  - ${label}: ${txt}`;
          })
          .join("\n");
        return trLines
          ? `${header} ${s.text}\n${trLines}`
          : `${header} ${s.text}`;
      }
      const translated = s.translations?.[langMode];
      return `${header} ${translated || s.text}`;
    })
    .join("\n");
}

function toSrtTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalMs = Math.round(safe * 1000);
  const hrs = Math.floor(totalMs / 3600000);
  const mins = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(
    2,
    "0"
  )}:${String(secs).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

export function formatDiarizedSrt(
  segments: SpeakerSegment[],
  langMode: "original" | "all" | string = "original"
): string {
  return segments
    .map((s, i) => {
      let body = s.text;
      if (langMode === "all") {
        const extra = Object.values(s.translations ?? {}).filter(Boolean);
        body = [s.text, ...extra].join("\n");
      } else if (langMode !== "original") {
        body = s.translations?.[langMode] || s.text;
      }
      return `${i + 1}\n${toSrtTime(s.startSec)} --> ${toSrtTime(s.endSec)}\n[${
        s.speakerLabel
      }] ${body}\n`;
    })
    .join("\n");
}
