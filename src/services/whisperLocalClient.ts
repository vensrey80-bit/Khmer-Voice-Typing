import type { BrowserWhisperModelKey } from "../workers/whisperWorker";
import {
  buildSpeakerSegmentsFromWhisperChunks,
  type RawWhisperChunk,
} from "../utils/pitchGender";
import type { SpeakerSegment } from "../utils/speakerBridge";
import { blobToBase64, type DiscoveryManifest } from "../utils/ttsClient";
import type {
  SpeechLanguageMode,
  TargetTranslationLang,
} from "./khmerSpeech";

export type WhisperModelChoice =
  | "auto"
  | "whisper-large-v3"
  | "whisper-turbo"
  | "whisper-base";

export type VoiceTypingEngineMode =
  | "google-voice-whisper"
  | "whisper-auto"
  | "gemini";

export type WhisperSourceLang =
  | "auto"
  | "en"
  | "km"
  | "zh"
  | "th"
  | "vi"
  | "ko"
  | "ja"
  | "tl";

export const WHISPER_SOURCE_LANGUAGES: Array<{
  code: WhisperSourceLang;
  labelKh: string;
}> = [
  { code: "auto", labelKh: "ស្វ័យប្រវត្តិ (Auto)" },
  { code: "km", labelKh: "ខ្មែរ (km)" },
  { code: "en", labelKh: "អង់គ្លេស (en)" },
  { code: "zh", labelKh: "ចិន (zh)" },
  { code: "th", labelKh: "ថៃ (th)" },
  { code: "vi", labelKh: "វៀតណាម (vi)" },
  { code: "ko", labelKh: "កូរ៉េ (ko)" },
  { code: "ja", labelKh: "ជប៉ុន (ja)" },
  { code: "tl", labelKh: "ហ្វីលីពីន (tl)" },
];

export interface WhisperModelOption {
  id: WhisperModelChoice;
  labelKh: string;
  shortName: string;
}

export const WHISPER_MODEL_OPTIONS: WhisperModelOption[] = [
  {
    id: "auto",
    labelKh: "ស្វ័យប្រវត្តិ (Auto · មិនប្រើ API Key)",
    shortName: "Auto",
  },
  {
    id: "whisper-large-v3",
    labelKh: "whisper-large-v3 (គុណភាពខ្ពស់បំផុត)",
    shortName: "whisper-large-v3",
  },
  {
    id: "whisper-turbo",
    labelKh: "whisper-turbo (លឿនបំផុត & ច្បាស់)",
    shortName: "whisper-turbo",
  },
  {
    id: "whisper-base",
    labelKh: "whisper-base (ស្រាល ដំណើរការលឿនលើ CPU)",
    shortName: "whisper-base",
  },
];

export interface ResolvedWhisperConnection {
  via: "local-server" | "browser-onnx";
  model: BrowserWhisperModelKey;
  labelKh: string;
}

export function isLocalWhisperAvailable(
  localServer?: DiscoveryManifest | null
): boolean {
  if (!localServer) return false;
  return Boolean(
    localServer.engines?.stt?.some((e) => e.id === "whisper" && e.available)
  );
}

export function resolveWhisperConnection(
  choice: WhisperModelChoice,
  localServer?: DiscoveryManifest | null
): ResolvedWhisperConnection {
  if (isLocalWhisperAvailable(localServer)) {
    const model: BrowserWhisperModelKey =
      choice === "auto" ? "whisper-large-v3" : choice;
    return {
      via: "local-server",
      model,
      labelKh: `Local Faster-Whisper (${model})`,
    };
  }

  const hasGpu =
    typeof navigator !== "undefined" &&
    Boolean((navigator as Navigator & { gpu?: unknown }).gpu);
  const model: BrowserWhisperModelKey =
    choice === "auto" ? (hasGpu ? "whisper-turbo" : "whisper-base") : choice;
  return {
    via: "browser-onnx",
    model,
    labelKh: `Browser OpenAI Whisper (${model})`,
  };
}

let workerInstance: Worker | null = null;
let nextRequestId = 1;

function getWhisperWorker(): Worker {
  if (!workerInstance) {
    workerInstance = new Worker(
      new URL("../workers/whisperWorker.ts", import.meta.url),
      { type: "module" }
    );
  }
  return workerInstance;
}

function resetWhisperWorker() {
  if (workerInstance) {
    try {
      workerInstance.terminate();
    } catch {
      // ignore terminate error
    }
    workerInstance = null;
  }
}

export function prewarmBrowserWhisper(
  choice: WhisperModelChoice,
  localServer?: DiscoveryManifest | null
): void {
  const resolved = resolveWhisperConnection(choice, localServer);
  if (resolved.via !== "browser-onnx") return;
  try {
    const worker = getWhisperWorker();
    const requestId = nextRequestId++;
    worker.postMessage({
      id: requestId,
      type: "preload",
      modelKey: resolved.model,
    });
  } catch {
    // best-effort prewarm only
  }
}

interface SpeechWindow {
  startSample: number;
  endSample: number;
  offsetSec: number;
}

/**
 * Fast RMS energy VAD: skips silent intros/pauses and splits active speech
 * into <= 15s windows so Whisper runs dramatically faster with exact offsets.
 */
function splitActiveSpeechWindows(
  samples: Float32Array,
  sampleRate: number,
  maxWindowSec = 15
): SpeechWindow[] {
  const frameSamples = Math.floor(sampleRate * 0.2); // 200ms frame
  const totalFrames = Math.ceil(samples.length / frameSamples);
  if (totalFrames === 0) return [];

  const activeFlags = new Uint8Array(totalFrames);
  let anyActive = false;

  for (let f = 0; f < totalFrames; f++) {
    const s = f * frameSamples;
    const e = Math.min(samples.length, s + frameSamples);
    let sumSq = 0;
    for (let i = s; i < e; i++) {
      const v = samples[i];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, e - s));
    if (rms >= 0.008) {
      activeFlags[f] = 1;
      anyActive = true;
    }
  }

  if (!anyActive) {
    return [];
  }

  // Pad 2 frames (0.4s) before & after each active frame to preserve word boundaries
  const padded = new Uint8Array(totalFrames);
  for (let f = 0; f < totalFrames; f++) {
    if (!activeFlags[f]) continue;
    for (let k = Math.max(0, f - 2); k <= Math.min(totalFrames - 1, f + 2); k++) {
      padded[k] = 1;
    }
  }

  // Merge gaps <= 4 frames (0.8s)
  let gapCount = 0;
  let inSpeech = false;
  for (let f = 0; f < totalFrames; f++) {
    if (padded[f]) {
      if (inSpeech && gapCount > 0 && gapCount <= 4) {
        for (let g = f - gapCount; g < f; g++) padded[g] = 1;
      }
      inSpeech = true;
      gapCount = 0;
    } else if (inSpeech) {
      gapCount += 1;
    }
  }

  const rawRegions: Array<{ startFrame: number; endFrame: number }> = [];
  let regionStart = -1;
  for (let f = 0; f < totalFrames; f++) {
    if (padded[f] && regionStart === -1) {
      regionStart = f;
    } else if (!padded[f] && regionStart !== -1) {
      rawRegions.push({ startFrame: regionStart, endFrame: f });
      regionStart = -1;
    }
  }
  if (regionStart !== -1) {
    rawRegions.push({ startFrame: regionStart, endFrame: totalFrames });
  }

  const maxFramesPerWindow = Math.max(10, Math.floor((maxWindowSec * sampleRate) / frameSamples));
  const windows: SpeechWindow[] = [];

  for (const reg of rawRegions) {
    let cursor = reg.startFrame;
    while (cursor < reg.endFrame) {
      const winEnd = Math.min(reg.endFrame, cursor + maxFramesPerWindow);
      const startSample = cursor * frameSamples;
      const endSample = Math.min(samples.length, winEnd * frameSamples);
      if (endSample - startSample >= sampleRate * 0.25) {
        windows.push({
          startSample,
          endSample,
          offsetSec: startSample / sampleRate,
        });
      }
      cursor = winEnd;
    }
  }

  return windows;
}

function runBrowserWhisperSlice(params: {
  modelKey: BrowserWhisperModelKey;
  audio: Float32Array;
  language?: string | null;
  task?: "transcribe" | "translate";
  sliceLabel?: string;
  onProgress?: (stage: string) => void;
  onProgressPercent?: (percent: number) => void;
}): Promise<{ text: string; chunks: RawWhisperChunk[] }> {
  return new Promise((resolve, reject) => {
    const worker = getWhisperWorker();
    const requestId = nextRequestId++;
    let settled = false;
    let timeoutId: number | null = null;

    const inferenceTimeoutMs =
      params.modelKey === "whisper-base" ? 120_000 : 300_000;

    const armTimeout = (ms: number) => {
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
      }
      timeoutId = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resetWhisperWorker();
        reject(
          new Error(
            `OpenAI Whisper (${params.modelKey}) ចំណាយពេលយូរពេក។ សូមសាកល្បងម៉ូដែល whisper-base ឬឯកសារវីដេអូខ្លីជាងនេះ។`
          )
        );
      }, ms);
    };

    armTimeout(120_000);

    const handleMessage = (event: MessageEvent) => {
      const data = event.data as {
        id?: number;
        type?: string;
        status?: string;
        progress?: number;
        file?: string;
        text?: string;
        chunks?: RawWhisperChunk[];
        error?: string;
      };
      if (!data || data.id !== requestId) return;

      if (data.type === "progress") {
        if (data.status === "transcribing") {
          armTimeout(inferenceTimeoutMs);
          params.onProgressPercent?.(30);
          params.onProgress?.(
            params.sliceLabel
              ? `OpenAI Whisper (${params.modelKey}) កំពុងបំប្លែងសំឡេង ${params.sliceLabel}...`
              : `OpenAI Whisper (${params.modelKey}) កំពុងបំប្លែងសំឡេងដោយមិនប្រើ API Key...`
          );
        } else if (typeof data.progress === "number") {
          armTimeout(120_000);
          params.onProgressPercent?.(
            Math.max(5, Math.min(28, 5 + Math.round((data.progress / 100) * 23)))
          );
          params.onProgress?.(
            `កំពុងទាញយកម៉ូដែល ${params.modelKey} (${data.progress}%) ដោយស្វ័យប្រវត្តិ...`
          );
        } else if (data.status === "initiate" || data.status === "loading") {
          armTimeout(120_000);
          params.onProgressPercent?.(5);
          params.onProgress?.(
            `កំពុងរៀបចំ OpenAI Whisper (${params.modelKey}) ក្នុង Browser...`
          );
        }
        return;
      }

      if (data.type === "result") {
        if (settled) return;
        settled = true;
        cleanup();
        params.onProgressPercent?.(100);
        resolve({
          text: String(data.text ?? ""),
          chunks: Array.isArray(data.chunks) ? data.chunks : [],
        });
        return;
      }

      if (data.type === "error") {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new Error(
            data.error ||
              `មិនអាចដំណើរការ OpenAI Whisper (${params.modelKey}) ក្នុង Browser បានទេ។`
          )
        );
      }
    };

    const handleError = (err: ErrorEvent) => {
      if (settled) return;
      settled = true;
      cleanup();
      resetWhisperWorker();
      reject(
        new Error(err.message || "Browser Whisper Worker មានបញ្ហាបច្ចេកទេស។")
      );
    };

    const cleanup = () => {
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
        timeoutId = null;
      }
      worker.removeEventListener("message", handleMessage);
      worker.removeEventListener("error", handleError);
    };

    worker.addEventListener("message", handleMessage);
    worker.addEventListener("error", handleError);

    const audioCopy = new Float32Array(params.audio);
    worker.postMessage(
      {
        id: requestId,
        type: "transcribe",
        modelKey: params.modelKey,
        audio: audioCopy,
        language: params.language ?? "en",
        task: params.task ?? "transcribe",
      },
      [audioCopy.buffer]
    );
  });
}

async function runBrowserWhisperWindowed(params: {
  modelKey: BrowserWhisperModelKey;
  audio: Float32Array;
  sampleRate: number;
  language?: string | null;
  task?: "transcribe" | "translate";
  onProgress?: (stage: string) => void;
  onProgressPercent?: (percent: number) => void;
}): Promise<{ text: string; chunks: RawWhisperChunk[] }> {
  const windows = splitActiveSpeechWindows(params.audio, params.sampleRate, 15);
  if (windows.length === 0) {
    params.onProgressPercent?.(84);
    return { text: "", chunks: [] };
  }

  const combinedChunks: RawWhisperChunk[] = [];
  const textParts: string[] = [];

  for (let i = 0; i < windows.length; i++) {
    const win = windows[i];
    const slice = params.audio.subarray(win.startSample, win.endSample);
    const sliceDurSec = slice.length / params.sampleRate;
    const pct = Math.round(((i + 1) / windows.length) * 100);
    const sliceLabel =
      windows.length > 1
        ? `ភាគ ${i + 1}/${windows.length} (${pct}%)`
        : undefined;
    const winStartPct = 10 + (i / windows.length) * 74;
    const winSpanPct = 74 / windows.length;

    const res = await runBrowserWhisperSlice({
      modelKey: params.modelKey,
      audio: slice,
      language: params.language,
      task: params.task,
      sliceLabel,
      onProgress: params.onProgress,
      onProgressPercent: (slicePct) => {
        const clamped = Math.max(0, Math.min(100, slicePct));
        params.onProgressPercent?.(
          Math.round(winStartPct + (clamped / 100) * winSpanPct)
        );
      },
    });

    if (res.chunks.length > 0) {
      for (const c of res.chunks) {
        const cleanText = c.text.trim();
        if (!cleanText) continue;
        combinedChunks.push({
          startSec: Number((c.startSec + win.offsetSec).toFixed(2)),
          endSec: Number((c.endSec + win.offsetSec).toFixed(2)),
          text: cleanText,
        });
      }
    } else if (res.text.trim()) {
      combinedChunks.push({
        startSec: Number(win.offsetSec.toFixed(2)),
        endSec: Number((win.offsetSec + sliceDurSec).toFixed(2)),
        text: res.text.trim(),
      });
    }

    if (res.text.trim()) {
      textParts.push(res.text.trim());
    }
  }

  return {
    text: textParts.join(" ").trim(),
    chunks: combinedChunks,
  };
}

async function translateTextsKeyless(
  texts: string[],
  targetLang: TargetTranslationLang,
  sourceLang?: string
): Promise<string[] | null> {
  if (texts.length === 0) return [];
  try {
    const res = await fetch("/api/translate-segments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts, targetLang, sourceLang }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { translations?: unknown };
    if (!Array.isArray(data.translations)) return null;
    return data.translations.map((item, idx) =>
      typeof item === "string" && item.trim() ? item.trim() : texts[idx]
    );
  } catch {
    return null;
  }
}

export async function analyzeWithZeroKeyWhisper(params: {
  audioSamples: Float32Array;
  wavBlob?: Blob | null;
  sampleRate?: number;
  languageMode: SpeechLanguageMode;
  sourceLang?: WhisperSourceLang;
  translateToTarget: boolean;
  targetLang: TargetTranslationLang;
  modelChoice: WhisperModelChoice;
  localServer?: DiscoveryManifest | null;
  offsetSeconds?: number;
  onProgress?: (stage: string) => void;
  onProgressPercent?: (percent: number) => void;
}): Promise<{
  segments: SpeakerSegment[];
  usedVia: "local-server" | "browser-onnx";
  usedModel: BrowserWhisperModelKey;
}> {
  const sampleRate = params.sampleRate ?? 16000;
  const resolved = resolveWhisperConnection(
    params.modelChoice,
    params.localServer
  );

  const whisperLangHint =
    params.languageMode === "km" || params.languageMode === "auto"
      ? "km"
      : params.sourceLang ?? "auto";
  const browserWhisperLang =
    whisperLangHint === "auto" ? undefined : whisperLangHint;

  let rawChunks: RawWhisperChunk[] = [];
  let usedVia = resolved.via;

  if (resolved.via === "local-server" && params.localServer && params.wavBlob) {
    params.onProgressPercent?.(20);
    params.onProgress?.(
      `កំពុងភ្ជាប់ ${resolved.model} លើ Local Server (មិនប្រើ API Key)...`
    );
    try {
      const audioBase64 = await blobToBase64(params.wavBlob);
      const targetUrl =
        params.localServer.endpoints?.stt ||
        `${params.localServer.baseUrl}/stt`;
      const res = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          audio_base64: audioBase64,
          mime_type: "audio/wav",
          engine: "whisper",
          model: resolved.model,
          language: whisperLangHint ?? "auto",
          output_format: "text",
        }),
      });
      if (!res.ok) {
        throw new Error(`Local Faster-Whisper HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        text?: string;
        segments?: Array<{ start?: number; end?: number; text?: string }>;
      };
      if (Array.isArray(data.segments) && data.segments.length > 0) {
        rawChunks = data.segments
          .map((s) => ({
            startSec: Number(s.start ?? 0),
            endSec: Number(s.end ?? 0),
            text: String(s.text ?? "").trim(),
          }))
          .filter((c) => c.text.length > 0);
      } else if (typeof data.text === "string" && data.text.trim()) {
        const dur = params.audioSamples.length / sampleRate;
        rawChunks = [{ startSec: 0, endSec: dur, text: data.text.trim() }];
      }
      params.onProgressPercent?.(84);
    } catch {
      usedVia = "browser-onnx";
      const fallbackModel: BrowserWhisperModelKey =
        params.modelChoice === "auto" ? resolved.model : resolved.model;
      const out = await runBrowserWhisperWindowed({
        modelKey: fallbackModel,
        audio: params.audioSamples,
        sampleRate,
        language: browserWhisperLang,
        task: "transcribe",
        onProgress: params.onProgress,
        onProgressPercent: params.onProgressPercent,
      });
      rawChunks = out.chunks;
    }
  } else {
    const out = await runBrowserWhisperWindowed({
      modelKey: resolved.model,
      audio: params.audioSamples,
      sampleRate,
      language: browserWhisperLang,
      task: "transcribe",
      onProgress: params.onProgress,
      onProgressPercent: params.onProgressPercent,
    });
    rawChunks = out.chunks;
  }

  params.onProgressPercent?.(86);
  const segments = buildSpeakerSegmentsFromWhisperChunks(
    rawChunks,
    params.audioSamples,
    sampleRate,
    params.offsetSeconds ?? 0
  );

  if (params.translateToTarget && segments.length > 0) {
    params.onProgressPercent?.(90);
    params.onProgress?.("កំពុងបកប្រែឃ្លានិយាយពី Whisper...");
    let translated = await translateTextsKeyless(
      segments.map((s) => s.text),
      params.targetLang,
      whisperLangHint === "auto" ? undefined : whisperLangHint
    );

    if (
      !translated &&
      params.targetLang === "en" &&
      usedVia === "browser-onnx"
    ) {
      try {
        const enOut = await runBrowserWhisperWindowed({
          modelKey: resolved.model,
          audio: params.audioSamples,
          sampleRate,
          language: browserWhisperLang,
          task: "translate",
          onProgress: params.onProgress,
        });
        if (enOut.chunks.length === segments.length) {
          translated = enOut.chunks.map((c) => c.text.trim());
        } else if (enOut.text.trim() && segments.length === 1) {
          translated = [enOut.text.trim()];
        }
      } catch {
        // keep original text
      }
    }

    if (translated) {
      for (let i = 0; i < segments.length; i++) {
        const tr = translated[i]?.trim();
        if (tr) {
          segments[i].translations = {
            ...(segments[i].translations ?? {}),
            [params.targetLang]: tr,
          };
        }
      }
    }
    params.onProgressPercent?.(98);
  }

  return {
    segments,
    usedVia,
    usedModel: resolved.model,
  };
}
