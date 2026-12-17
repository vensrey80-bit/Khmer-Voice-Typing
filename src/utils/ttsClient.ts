import { VOICE_PRESETS, type ApsaraVoice, type PresetKey } from "../data/unifiedCatalog";

export type SttEngine = "auto" | "whisper" | "mms" | "gemini";

export interface DiscoveryEngineInfo {
  id: string;
  name: string;
  available: boolean;
  local: boolean;
}

export interface DiscoveryManifest {
  service: string;
  protocolVersion: string;
  mode: string;
  baseUrl: string;
  openaiBaseUrl: string;
  mdnsServiceType?: string;
  mdnsActive?: boolean;
  endpoints: Record<string, string>;
  engines: {
    tts: DiscoveryEngineInfo[];
    stt: DiscoveryEngineInfo[];
  };
}

export interface DiscoveryState {
  localServer: DiscoveryManifest | null;
  webServer: DiscoveryManifest | null;
}

export async function probeApsaraManifest(
  baseUrl: string,
  timeoutMs = 900
): Promise<DiscoveryManifest | null> {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (!clean) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${clean}/.well-known/apsaravox.json`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as DiscoveryManifest;
    return { ...data, baseUrl: clean };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverApsaraEndpoints(
  customLocalUrl?: string
): Promise<DiscoveryState> {
  const localCandidates = [
    ...(customLocalUrl ? [customLocalUrl] : []),
    "http://127.0.0.1:8765",
    "http://localhost:8765",
  ];

  const uniqueLocal = Array.from(
    new Set(localCandidates.map((u) => u.trim().replace(/\/+$/, "")).filter(Boolean))
  );

  const [webServer, ...localResults] = await Promise.all([
    probeApsaraManifest(window.location.origin, 2000),
    ...uniqueLocal.map((url) => probeApsaraManifest(url, 800)),
  ]);

  const localServer = localResults.find((r) => r !== null) ?? null;
  return { localServer, webServer };
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

const ttsBlobCache = new Map<
  string,
  { blob: Blob; source: "local-voxcpm2" | "cloud-preview" }
>();

export async function synthesizeKhmerPreview(params: {
  text: string;
  voice?: ApsaraVoice;
  preset?: PresetKey;
  styleOverride?: string;
  localServerUrl?: string;
}): Promise<{ url: string; blob: Blob; source: "local-voxcpm2" | "cloud-preview" }> {
  const presetObj = params.preset ? VOICE_PRESETS[params.preset] : undefined;
  const cacheKey = JSON.stringify([
    params.text.trim(),
    params.voice?.name ?? "Sophon",
    params.voice?.gender ?? "female",
    params.preset ?? params.voice?.recommendedPreset ?? "teacher",
    params.styleOverride ?? presetObj?.style ?? "",
    params.localServerUrl ?? "",
  ]);
  const cached = ttsBlobCache.get(cacheKey);
  if (cached) {
    return {
      url: URL.createObjectURL(cached.blob),
      blob: cached.blob,
      source: cached.source,
    };
  }

  if (params.localServerUrl) {
    const localClean = params.localServerUrl.replace(/\/+$/, "");
    const localRes = await fetch(`${localClean}/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: params.text,
        voice: params.voice?.name ?? "Sophon",
        preset: params.preset ?? params.voice?.recommendedPreset ?? "teacher",
        clone_mode: "continuation",
        style: params.styleOverride,
      }),
    });
    if (localRes.ok) {
      const blob = await localRes.blob();
      if (blob.size > 0) {
        if (ttsBlobCache.size >= 40) {
          const oldest = ttsBlobCache.keys().next().value;
          if (oldest) ttsBlobCache.delete(oldest);
        }
        ttsBlobCache.set(cacheKey, { blob, source: "local-voxcpm2" });
        return { url: URL.createObjectURL(blob), blob, source: "local-voxcpm2" };
      }
    }
  }

  const res = await fetch("/api/tts/listen", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: params.text,
      gender: params.voice?.gender ?? "female",
      preset: params.preset ?? params.voice?.recommendedPreset ?? "teacher",
      style: params.styleOverride ?? presetObj?.style,
    }),
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(errBody.error || `Speech preview failed (HTTP ${res.status})`);
  }

  const contentType = res.headers.get("content-type") || "";
  if (!contentType.startsWith("audio/")) {
    throw new Error("Unexpected response format from speech preview endpoint.");
  }

  const blob = await res.blob();
  if (blob.size === 0) {
    throw new Error("Received empty audio buffer.");
  }

  if (ttsBlobCache.size >= 40) {
    const oldest = ttsBlobCache.keys().next().value;
    if (oldest) ttsBlobCache.delete(oldest);
  }
  ttsBlobCache.set(cacheKey, { blob, source: "cloud-preview" });

  return {
    url: URL.createObjectURL(blob),
    blob,
    source: "cloud-preview",
  };
}

const voxcpm2OnlyCache = new Map<string, Blob>();

export async function checkVoxCpm2KhmerServer(serverUrl: string): Promise<{
  online: boolean;
  baseUrl: string;
  modelLabel: string;
}> {
  const clean = serverUrl.trim().replace(/\/+$/, "") || "http://127.0.0.1:8765";
  const manifest = await probeApsaraManifest(clean, 1500);
  if (manifest) {
    const voxEngine = manifest.engines?.tts?.find((e) => e.id === "voxcpm2");
    return {
      online: Boolean(voxEngine?.available ?? true),
      baseUrl: clean,
      modelLabel: voxEngine?.name || "VoxCPM2 (ravuthz/VoxCPM2-khmer)",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`${clean}/health`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (res.ok) {
      return {
        online: true,
        baseUrl: clean,
        modelLabel: "VoxCPM2 (ravuthz/VoxCPM2-khmer)",
      };
    }
  } catch {
    // offline
  } finally {
    clearTimeout(timer);
  }

  return {
    online: false,
    baseUrl: clean,
    modelLabel: "ravuthz/VoxCPM2-khmer",
  };
}

export async function synthesizeVoxCpm2KhmerOnly(params: {
  text: string;
  voice?: ApsaraVoice;
  preset?: PresetKey;
  cloneMode?: "continuation" | "zeroshot" | "style_only";
  styleOverride?: string;
  normalize?: boolean;
  voxcpmServerUrl?: string;
}): Promise<{
  url: string;
  blob: Blob;
  source: "local-voxcpm2";
  model: "ravuthz/VoxCPM2-khmer";
}> {
  const cleanUrl =
    params.voxcpmServerUrl?.trim().replace(/\/+$/, "") ||
    "http://127.0.0.1:8765";
  const voiceName = params.voice?.name ?? "Sophon";
  const preset = params.preset ?? params.voice?.recommendedPreset ?? "teacher";
  const cloneMode = params.cloneMode ?? "continuation";
  const normalize = params.normalize ?? true;

  const cacheKey = JSON.stringify([
    cleanUrl,
    params.text.trim(),
    voiceName,
    preset,
    cloneMode,
    normalize,
    params.styleOverride ?? "",
  ]);
  const cachedBlob = voxcpm2OnlyCache.get(cacheKey);
  if (cachedBlob) {
    return {
      url: URL.createObjectURL(cachedBlob),
      blob: cachedBlob,
      source: "local-voxcpm2",
      model: "ravuthz/VoxCPM2-khmer",
    };
  }

  let res: Response;
  try {
    res = await fetch(`${cleanUrl}/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: params.text,
        voice: voiceName,
        preset,
        clone_mode: cloneMode,
        normalize,
        style: params.styleOverride,
        response_format: "wav",
      }),
    });
  } catch {
    throw new Error(
      `មិនអាចភ្ជាប់ទៅ VoxCPM2-khmer Server (${cleanUrl}/tts) បានទេ។ មុខងារ ApsaraVox 23 នេះភ្ជាប់ផ្តាច់មុខជាមួយ ravuthz/VoxCPM2-khmer តែមួយគត់ (មិនប្រើ Gemini/Google TTS) — សូមបើក "python scripts/tts_server.py" នៅលើម៉ាស៊ីនអ្នក ឬបញ្ចូល URL របស់ VoxCPM2-khmer Server។`
    );
  }

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({ detail: res.statusText }));
    const errMsg =
      errBody.detail || errBody.error || `HTTP ${res.status} ${res.statusText}`;
    throw new Error(`VoxCPM2-khmer Error (${cleanUrl}): ${errMsg}`);
  }

  const blob = await res.blob();
  if (blob.size === 0) {
    throw new Error("VoxCPM2-khmer Server បានត្រឡប់ឯកសារសំឡេងទទេ។");
  }

  if (voxcpm2OnlyCache.size >= 40) {
    const oldest = voxcpm2OnlyCache.keys().next().value;
    if (oldest) voxcpm2OnlyCache.delete(oldest);
  }
  voxcpm2OnlyCache.set(cacheKey, blob);

  return {
    url: URL.createObjectURL(blob),
    blob,
    source: "local-voxcpm2",
    model: "ravuthz/VoxCPM2-khmer",
  };
}

export async function transcribeKhmerAudio(params: {
  audioBlob: Blob;
  mimeType?: string;
  engine: SttEngine;
  language: "km" | "en" | "auto";
  outputFormat: "text" | "srt";
  localServer?: DiscoveryManifest | null;
}): Promise<{
  text: string;
  engine: string;
  model: string;
  latencyMs: number;
  via: string;
}> {
  const mime = params.mimeType || params.audioBlob.type || "audio/wav";
  const audioBase64 = await blobToBase64(params.audioBlob);

  const shouldTryLocal =
    Boolean(params.localServer) &&
    (params.engine === "whisper" || params.engine === "mms" || params.engine === "auto");

  if (shouldTryLocal && params.localServer) {
    const target =
      params.localServer.endpoints?.stt || `${params.localServer.baseUrl}/stt`;
    try {
      const res = await fetch(target, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          audio_base64: audioBase64,
          mime_type: mime,
          engine: params.engine,
          language: params.language,
          output_format: params.outputFormat,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        return {
          text: String(data.text || ""),
          engine: String(data.engine || params.engine),
          model: String(data.model || ""),
          latencyMs: Number(data.latency_ms ?? data.latencyMs ?? 0),
          via: params.localServer.baseUrl,
        };
      }
      if (params.engine !== "auto") {
        const err = await res.json().catch(() => ({ detail: res.statusText }));
        throw new Error(err.detail || `Local STT failed (HTTP ${res.status})`);
      }
    } catch (err) {
      if (params.engine === "whisper" || params.engine === "mms") {
        throw err instanceof Error
          ? err
          : new Error("Failed to reach local STT server.");
      }
    }
  }

  if (params.engine === "whisper" && !params.localServer) {
    const t0 = performance.now();
    const [{ analyzeWithZeroKeyWhisper }, { decodeBlobTo16kMono }, { formatDiarizedSrt }] =
      await Promise.all([
        import("../services/whisperLocalClient"),
        import("./webSpeechVoiceTyping"),
        import("../services/khmerSpeech"),
      ]);
    const samples = await decodeBlobTo16kMono(params.audioBlob);
    const res = await analyzeWithZeroKeyWhisper({
      audioSamples: samples,
      wavBlob: params.audioBlob,
      sampleRate: 16000,
      languageMode:
        params.language === "km"
          ? "km"
          : params.language === "auto"
          ? "auto"
          : "translate-km",
      sourceLang: params.language === "en" ? "en" : params.language === "km" ? "km" : "auto",
      translateToTarget: false,
      targetLang: "km",
      modelChoice: "auto",
      localServer: null,
    });
    const text =
      params.outputFormat === "srt"
        ? formatDiarizedSrt(res.segments, "original")
        : res.segments.map((s) => s.text).join("\n").trim();
    return {
      text,
      engine: "browser-whisper",
      model: res.usedModel,
      latencyMs: Math.round(performance.now() - t0),
      via: "browser-onnx (no-api-key)",
    };
  }

  if (params.engine === "mms" && !params.localServer) {
    throw new Error(
      `ម៉ាស៊ីន MMS ដំណើរការ Offline លើកុំព្យូទ័រផ្ទាល់។ សូមបើក "python scripts/tts_server.py" នៅលើម៉ាស៊ីនអ្នក ឬជ្រើស "Auto" / "Whisper" / "Gemini"។`
    );
  }

  const res = await fetch("/api/stt/transcribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      audioBase64,
      mimeType: mime,
      language: params.language,
      outputFormat: params.outputFormat,
      engine: "gemini",
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || `Gemini transcription failed (HTTP ${res.status})`);
  }

  const data = await res.json();
  return {
    text: String(data.text || ""),
    engine: String(data.engine || "gemini"),
    model: String(data.model || "gemini-3.5-transcribe"),
    latencyMs: Number(data.latencyMs ?? 0),
    via: window.location.origin,
  };
}

export async function downloadAudioAsFormat(
  src: string,
  downloadName: string,
  targetFormat: "mp3" | "wav"
): Promise<void> {
  const res = await fetch(src);
  if (!res.ok) {
    throw new Error(`Failed to fetch audio stream (HTTP ${res.status})`);
  }
  const blob = await res.blob();
  const base = downloadName.replace(/\.[^.]+$/, "") || "apsaravox_audio";
  const finalName = `${base}.${targetFormat}`;

  const mime = (blob.type || "").toLowerCase();
  const srcLower = `${src} ${downloadName}`.toLowerCase();
  const alreadyMp3 = mime.includes("mpeg") || mime.includes("mp3") || srcLower.includes(".mp3");
  const alreadyWav = mime.includes("wav") || srcLower.includes(".wav");

  let outBlob = blob;
  if (
    (targetFormat === "mp3" && !alreadyMp3) ||
    (targetFormat === "wav" && !alreadyWav)
  ) {
    const audioBase64 = await blobToBase64(blob);
    const sourceExt = alreadyMp3
      ? ".mp3"
      : alreadyWav
      ? ".wav"
      : mime.includes("webm")
      ? ".webm"
      : mime.includes("ogg")
      ? ".ogg"
      : mime.includes("mp4") || mime.includes("m4a")
      ? ".m4a"
      : ".bin";

    const convRes = await fetch("/api/audio/convert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ audioBase64, targetFormat, sourceExt }),
    });
    if (!convRes.ok) {
      const err = await convRes.json().catch(() => ({ error: convRes.statusText }));
      throw new Error(err.error || `Failed to convert audio to ${targetFormat.toUpperCase()}`);
    }
    outBlob = await convRes.blob();
  }

  const url = URL.createObjectURL(outBlob);
  const a = document.createElement("a");
  a.href = url;
  a.download = finalName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

