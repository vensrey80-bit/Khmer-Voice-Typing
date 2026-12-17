import express from "express";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  GoogleGenAI,
  ThinkingLevel,
  Type,
} from "@google/genai";

const execFileAsync = promisify(execFile);

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === "production";

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

function isTransientUnavailable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("503") ||
    msg.includes("UNAVAILABLE") ||
    msg.includes("high demand") ||
    msg.includes("temporarily unavailable") ||
    msg.includes("DEADLINE_EXCEEDED")
  );
}

function isQuotaExhausted(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("429") ||
    msg.includes("RESOURCE_EXHAUSTED") ||
    msg.toLowerCase().includes("quota") ||
    msg.toLowerCase().includes("rate limit")
  );
}

let hydrogenCooldownUntil = 0;
function shouldSkipHydrogen(): boolean {
  return Date.now() < hydrogenCooldownUntil;
}
function markHydrogenQuotaHit(err: unknown) {
  if (isQuotaExhausted(err)) {
    hydrogenCooldownUntil = Date.now() + 10 * 60 * 1000;
  }
}

async function withRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientUnavailable(err) || attempt === retries) {
        throw err;
      }
      const delayMs =
        700 * Math.pow(2, attempt) + Math.floor(Math.random() * 250);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

const THAI_SCRIPT_REGEX = /[\u0E00-\u0E7F]/;

function stripThaiChars(input: string): string {
  return input
    .replace(/[\u0E00-\u0E7F]+/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

async function enforcePureKhmerNoThai(text: string): Promise<string> {
  if (!text || !THAI_SCRIPT_REGEX.test(text)) {
    return text;
  }
  const cleanupInstruction =
    "The following Khmer transcript accidentally contains Thai script/words due to speech recognition confusion. Convert or replace ALL Thai script (U+0E00–U+0E7F) into proper, natural Khmer Unicode script (អក្សរខ្មែរ) matching the intended Khmer speech context, or remove untranslatable Thai artifacts. Keep any valid English terms as English. Strictly output ZERO Thai characters. Output only the corrected Khmer text.";
  try {
    const response = await withRetry(() =>
      ai.models.generateContent({
        model: "gemini-3.5-flash-lite",
        contents: text,
        config: {
          systemInstruction: cleanupInstruction,
        },
      })
    );
    const cleaned = (response.text ?? "").trim();
    return stripThaiChars(cleaned || text);
  } catch {
    return stripThaiChars(text);
  }
}

function pickPrebuiltVoice(gender?: string, preset?: string): string {
  if (gender === "male") {
    if (preset === "short_reel") return "Puck";
    if (preset === "news_anchor") return "Fenrir";
    return "Charon";
  }
  if (preset === "storyteller" || preset === "short_reel") return "Zephyr";
  return "Kore";
}

function getRequestOrigin(req: express.Request): string {
  const proto =
    (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0]?.trim() ||
    req.protocol ||
    "http";
  const host =
    (req.headers["x-forwarded-host"] as string | undefined)?.split(",")[0]?.trim() ||
    req.get("host") ||
    `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function hasGeminiKey(): boolean {
  const k = process.env.GEMINI_API_KEY;
  return Boolean(k && k !== "MY_GEMINI_API_KEY");
}

function inferAudioMime(filename?: string, rawMime?: string): string {
  if (rawMime && rawMime !== "application/octet-stream") {
    return rawMime.split(";")[0].trim();
  }
  const lower = (filename || "").toLowerCase();
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".ogg") || lower.endsWith(".opus")) return "audio/ogg";
  if (lower.endsWith(".webm")) return "audio/webm";
  if (lower.endsWith(".flac")) return "audio/flac";
  return "audio/wav";
}

function parseMultipartForm(
  body: Buffer,
  contentType: string
): { fields: Record<string, string>; file?: { data: Buffer; filename: string; mimeType: string } } {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) {
    throw new Error("Missing multipart boundary in Content-Type header.");
  }
  const boundaryStr = boundaryMatch[1] || boundaryMatch[2];
  const boundaryBuf = Buffer.from(`--${boundaryStr}`);
  const fields: Record<string, string> = {};
  let parsedFile: { data: Buffer; filename: string; mimeType: string } | undefined;

  let pos = body.indexOf(boundaryBuf);
  while (pos !== -1) {
    pos += boundaryBuf.length;
    if (body[pos] === 45 && body[pos + 1] === 45) break; // -- closing boundary
    if (body[pos] === 13 && body[pos + 1] === 10) pos += 2;

    const headerEnd = body.indexOf(Buffer.from("\r\n\r\n"), pos);
    if (headerEnd === -1) break;

    const headerText = body.subarray(pos, headerEnd).toString("utf8");
    const dataStart = headerEnd + 4;
    const nextBoundary = body.indexOf(boundaryBuf, dataStart);
    if (nextBoundary === -1) break;

    let dataEnd = nextBoundary;
    if (body[dataEnd - 2] === 13 && body[dataEnd - 1] === 10) {
      dataEnd -= 2;
    }
    const partData = body.subarray(dataStart, dataEnd);

    const nameMatch = headerText.match(/name="([^"]+)"/i);
    if (nameMatch) {
      const fieldName = nameMatch[1];
      const filenameMatch = headerText.match(/filename="([^"]*)"/i);
      if (filenameMatch) {
        const ctMatch = headerText.match(/content-type:\s*([^\r\n]+)/i);
        parsedFile = {
          data: partData,
          filename: filenameMatch[1] || "audio.wav",
          mimeType: inferAudioMime(filenameMatch[1], ctMatch?.[1]),
        };
      } else {
        fields[fieldName] = partData.toString("utf8");
      }
    }

    pos = nextBoundary;
  }

  return { fields, file: parsedFile };
}

const ttsWavCache = new Map<string, { wav: Buffer; provider: string; createdAt: number }>();
const ttsModelCooldownUntil = new Map<string, number>();

function extractRetryDelayMs(err: unknown): number {
  const raw = err instanceof Error ? err.message : String(err);
  const secMatch = raw.match(/retry in\s+([0-9]+(?:\.[0-9]+)?)s/i);
  if (secMatch) {
    const parsedMs = Math.ceil(Number(secMatch[1]) * 1000) + 500;
    return Math.max(5000, Math.min(90_000, parsedMs));
  }
  return 62_000;
}

function splitTextForFallbackTts(text: string, maxLen = 175): string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  if (normalized.length <= maxLen) return [normalized];

  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < normalized.length) {
    if (normalized.length - cursor <= maxLen) {
      chunks.push(normalized.slice(cursor).trim());
      break;
    }
    let splitAt = -1;
    const windowStr = normalized.slice(cursor, cursor + maxLen);
    const punctIdx = Math.max(
      windowStr.lastIndexOf("។"),
      windowStr.lastIndexOf("."),
      windowStr.lastIndexOf("?"),
      windowStr.lastIndexOf("!"),
      windowStr.lastIndexOf(","),
      windowStr.lastIndexOf(" ")
    );
    if (punctIdx >= Math.floor(maxLen * 0.35)) {
      splitAt = cursor + punctIdx + 1;
    } else {
      splitAt = cursor + maxLen;
    }
    const piece = normalized.slice(cursor, splitAt).trim();
    if (piece) chunks.push(piece);
    cursor = splitAt;
  }
  return chunks.filter(Boolean);
}

async function synthesizeFallbackKeylessTtsWav(
  text: string,
  gender?: string
): Promise<Buffer> {
  const chunks = splitTextForFallbackTts(text, 175);
  if (chunks.length === 0) {
    throw new Error("Text is empty for fallback TTS.");
  }

  const uid = crypto.randomUUID();
  const tempFiles: string[] = [];
  const concatListPath = path.join(os.tmpdir(), `apsara_concat_${uid}.txt`);
  const outWavPath = path.join(os.tmpdir(), `apsara_tts_fb_${uid}.wav`);

  try {
    const chunkPaths: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const piece = chunks[i];
      const hasKhmer = /[\u1780-\u17FF]/.test(piece);
      const tl = hasKhmer ? "km" : "en";
      const url = `https://translate.googleapis.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${tl}&q=${encodeURIComponent(
        piece
      )}`;
      const resp = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0" },
      });
      if (!resp.ok) {
        throw new Error(`Fallback TTS HTTP ${resp.status}`);
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length === 0) continue;
      const chunkPath = path.join(os.tmpdir(), `apsara_tts_part_${uid}_${i}.mp3`);
      await fs.promises.writeFile(chunkPath, buf);
      tempFiles.push(chunkPath);
      chunkPaths.push(chunkPath);
    }

    if (chunkPaths.length === 0) {
      throw new Error("Fallback TTS returned empty audio.");
    }

    const audioFilter =
      gender === "male"
        ? "aresample=24000,asetrate=24000*0.86,aresample=48000,atempo=1.1628"
        : "aresample=48000";

    if (chunkPaths.length === 1) {
      await execFileAsync(
        "ffmpeg",
        [
          "-y",
          "-i",
          chunkPaths[0],
          "-af",
          audioFilter,
          "-c:a",
          "pcm_s16le",
          outWavPath,
        ],
        { timeout: 30000 }
      );
    } else {
      const listContent = chunkPaths
        .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
        .join("\n");
      await fs.promises.writeFile(concatListPath, listContent, "utf8");
      tempFiles.push(concatListPath);
      await execFileAsync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          concatListPath,
          "-af",
          audioFilter,
          "-c:a",
          "pcm_s16le",
          outWavPath,
        ],
        { timeout: 45000 }
      );
    }

    tempFiles.push(outWavPath);
    return await fs.promises.readFile(outWavPath);
  } finally {
    await Promise.all(
      tempFiles.map((f) => fs.promises.unlink(f).catch(() => {}))
    );
  }
}

async function synthesizeGeminiAudio(params: {
  text: string;
  gender?: string;
  preset?: string;
  style?: string;
}): Promise<Buffer> {
  const trimmedText = params.text.trim().slice(0, 1500);
  const voiceName = pickPrebuiltVoice(params.gender, params.preset);
  const cleanStyle =
    params.style && params.style.trim()
      ? params.style.trim()
      : "Clear, natural Khmer pronunciation, steady pace";

  const cacheKey = JSON.stringify([
    trimmedText,
    params.gender ?? "",
    params.preset ?? "",
    cleanStyle,
  ]);
  const cached = ttsWavCache.get(cacheKey);
  if (cached && Date.now() - cached.createdAt < 30 * 60 * 1000) {
    return cached.wav;
  }

  const candidateModels = [
    "gemini-3.8-flash-lite-tts",
    "gemini-3.8-flash-tts",
  ];

  let lastError: unknown = null;
  const now = Date.now();

  if (hasGeminiKey()) {
    for (const model of candidateModels) {
      const cooldownUntil = ttsModelCooldownUntil.get(model) ?? 0;
      if (now < cooldownUntil) {
        continue;
      }

      try {
        const response = await ttsAi.models.generateContent({
          model,
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: trimmedText,
                  speechMetadata: { style: cleanStyle },
                },
              ],
            },
          ],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
          },
        });

        const parts = response.candidates?.[0]?.content?.parts ?? [];
        const audioPart = parts.find((p) => p.inlineData?.data);
        const base64Audio = audioPart?.inlineData?.data;
        if (!base64Audio) {
          lastError = new Error("No audio payload returned from speech synthesizer.");
          continue;
        }

        const wavBuffer = Buffer.from(base64Audio, "base64");
        if (wavBuffer.length === 0) {
          lastError = new Error("Empty WAV buffer returned from speech synthesizer.");
          continue;
        }

        if (ttsWavCache.size >= 60) {
          const oldestKey = ttsWavCache.keys().next().value;
          if (oldestKey) ttsWavCache.delete(oldestKey);
        }
        ttsWavCache.set(cacheKey, {
          wav: wavBuffer,
          provider: model,
          createdAt: Date.now(),
        });
        return wavBuffer;
      } catch (error) {
        lastError = error;
        const msg = error instanceof Error ? error.message : String(error);
        const isQuotaOrRate =
          msg.includes("429") ||
          msg.includes("RESOURCE_EXHAUSTED") ||
          msg.toLowerCase().includes("quota") ||
          msg.toLowerCase().includes("rate limit");
        if (isQuotaOrRate) {
          ttsModelCooldownUntil.set(
            model,
            Date.now() + extractRetryDelayMs(error)
          );
          continue;
        }
        const isTransient =
          msg.includes("503") ||
          msg.includes("UNAVAILABLE") ||
          msg.includes("high demand");
        if (!isTransient) break;
      }
    }
  }

  // Automatic zero-quota fallback when Gemini TTS Free Tier (3 RPM) is exhausted
  try {
    const fallbackWav = await synthesizeFallbackKeylessTtsWav(
      trimmedText,
      params.gender
    );
    if (ttsWavCache.size >= 60) {
      const oldestKey = ttsWavCache.keys().next().value;
      if (oldestKey) ttsWavCache.delete(oldestKey);
    }
    ttsWavCache.set(cacheKey, {
      wav: fallbackWav,
      provider: "keyless-fallback",
      createdAt: Date.now(),
    });
    return fallbackWav;
  } catch {
    throw lastError instanceof Error
      ? lastError
      : new Error("Failed to synthesize Khmer audio preview.");
  }
}

async function transcribeWithGemini(params: {
  audioBase64: string;
  mimeType: string;
  language?: string;
  outputFormat?: "text" | "srt";
}): Promise<{ text: string; model: string }> {
  const langLabel =
    params.language === "en"
      ? "English"
      : params.language === "auto"
      ? "Khmer (or English if spoken in English)"
      : "Khmer (ភាសាខ្មែរ, preserving exact Khmer script, spelling, and punctuation ។ ៕)";

  const prompt =
    params.outputFormat === "srt"
      ? `Transcribe this audio accurately in ${langLabel}. Output valid SRT subtitle blocks with accurate timestamps (HH:MM:SS,mmm --> HH:MM:SS,mmm). Return only the SRT content with no markdown fences.`
      : `Transcribe this audio verbatim in ${langLabel}. Preserve natural spacing and Khmer punctuation where appropriate. Return only the transcription text without commentary.`;

  const audioPart = {
    inlineData: {
      mimeType: inferAudioMime(undefined, params.mimeType),
      data: params.audioBase64,
    },
  };

  const models = ["gemini-3.5-transcribe", "gemini-4-hydrogen"];
  let lastError: unknown = null;

  for (const model of models) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: { parts: [audioPart, { text: prompt }] },
      });
      const out = (response.text ?? "").trim();
      if (out) {
        return { text: out, model };
      }
      lastError = new Error(`Empty transcription returned by ${model}.`);
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Audio transcription failed.");
}

async function convertAudioBuffer(
  inputBuffer: Buffer,
  targetFormat: "mp3" | "wav",
  inputExt = ".bin"
): Promise<Buffer> {
  const uid = crypto.randomUUID();
  const safeExt = inputExt.startsWith(".") ? inputExt : `.${inputExt}`;
  const inPath = path.join(os.tmpdir(), `apsara_in_${uid}${safeExt}`);
  const outPath = path.join(os.tmpdir(), `apsara_out_${uid}.${targetFormat}`);
  await fs.promises.writeFile(inPath, inputBuffer);

  try {
    const args =
      targetFormat === "mp3"
        ? ["-y", "-i", inPath, "-vn", "-c:a", "libmp3lame", "-b:a", "192k", "-ar", "48000", outPath]
        : ["-y", "-i", inPath, "-vn", "-c:a", "pcm_s16le", "-ar", "48000", outPath];
    await execFileAsync("ffmpeg", args, { timeout: 30000 });
    return await fs.promises.readFile(outPath);
  } finally {
    await Promise.all([
      fs.promises.unlink(inPath).catch(() => {}),
      fs.promises.unlink(outPath).catch(() => {}),
    ]);
  }
}

function formatUpstreamError(err: unknown, fallback: string): { status: number; message: string } {
  let message = fallback;
  let status = 502;
  if (err instanceof Error) {
    message = err.message;
    try {
      const parsed = JSON.parse(err.message);
      if (parsed?.error?.message) message = parsed.error.message;
      if (parsed?.error?.code === 429) status = 429;
      else if (parsed?.error?.code === 503) status = 503;
    } catch {
      if (
        err.message.includes("429") ||
        err.message.includes("RESOURCE_EXHAUSTED") ||
        err.message.toLowerCase().includes("quota")
      ) {
        status = 429;
      } else if (err.message.includes("503") || err.message.includes("UNAVAILABLE")) {
        status = 503;
      }
    }
  }
  return { status, message };
}

async function createApp() {
  const app = express();
  app.set("trust proxy", true);

  app.use((req, res, next) => {
    if (
      req.path.startsWith("/.well-known/") ||
      req.path.startsWith("/api/") ||
      req.path.startsWith("/v1/")
    ) {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  app.use(express.json({ limit: "50mb" }));

  const buildDiscoveryPayload = (req: express.Request) => {
    const origin = getRequestOrigin(req);
    const geminiReady = hasGeminiKey();
    return {
      service: "ApsaraVox Studio",
      protocolVersion: "1.0.0",
      mode: "web-bridge",
      baseUrl: origin,
      openaiBaseUrl: `${origin}/v1`,
      localDefaultUrl: "http://127.0.0.1:8765",
      mdnsServiceType: "_apsaravox._tcp.local.",
      capabilities: {
        tts: true,
        stt: true,
        liveVoiceTyping: true,
        speakerDiarization: true,
        khmerPolish: true,
        voiceCloning: "local-voxcpm2",
        streaming: true,
      },
      endpoints: {
        discover: `${origin}/.well-known/apsaravox.json`,
        health: `${origin}/api/health`,
        voices: `${origin}/api/catalog`,
        ttsPreview: `${origin}/api/tts/listen`,
        audioConvert: `${origin}/api/audio/convert`,
        sttTranscribe: `${origin}/api/stt/transcribe`,
        analyzeSpeakers: `${origin}/api/analyze-speakers`,
        openaiSpeech: `${origin}/v1/audio/speech`,
        openaiTranscriptions: `${origin}/v1/audio/transcriptions`,
        openaiModels: `${origin}/v1/models`,
      },
      engines: {
        tts: [
          { id: "gemini-preview", name: "Gemini TTS Preview", available: geminiReady, local: false },
          { id: "voxcpm2", name: "VoxCPM2 23 Apsara Cloner (via Local Server)", available: false, local: true },
        ],
        stt: [
          { id: "gemini", name: "Gemini Audio Transcription (gemini-3.5-transcribe)", available: geminiReady, local: false },
          { id: "whisper", name: "Faster-Whisper (via Local Server / Offline)", available: false, local: true },
          { id: "mms", name: "Meta MMS-1B-All Khmer (via Local Server / Offline)", available: false, local: true },
        ],
      },
    };
  };

  app.get("/.well-known/apsaravox.json", (req, res) => {
    res.json(buildDiscoveryPayload(req));
  });

  app.get("/api/discover", (req, res) => {
    res.json(buildDiscoveryPayload(req));
  });

  app.get("/api/health", (_req, res) => {
    const ready = hasGeminiKey();
    res.json({
      ok: true,
      mode: "local-zero-api-key",
      ttsPreviewReady: ready,
      sttGeminiReady: ready,
    });
  });

  app.get("/api/catalog", (_req, res) => {
    try {
      const assetsDir = path.resolve(__dirname, "public", "assets", "aistudio");
      const voicesManifest = JSON.parse(
        fs.readFileSync(path.join(assetsDir, "voices-manifest_0c1e0dff.json"), "utf-8")
      );
      const voicePresets = JSON.parse(
        fs.readFileSync(path.join(assetsDir, "voice_presets_d9d76a60.json"), "utf-8")
      );
      const sampleStoryboard = JSON.parse(
        fs.readFileSync(path.join(assetsDir, "sample_storyboard_e156eaf0.json"), "utf-8")
      );

      res.json({
        voicesManifest,
        voicePresets,
        sampleStoryboard,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : "Failed to load unified catalog.",
      });
    }
  });

  app.get("/v1/models", (_req, res) => {
    res.json({
      object: "list",
      data: [
        { id: "gemini-3.5-transcribe", object: "model", owned_by: "apsaravox-cloud" },
        { id: "gemini-3.8-flash-lite-tts", object: "model", owned_by: "apsaravox-cloud" },
        { id: "whisper-large-v3", object: "model", owned_by: "apsaravox-local-required" },
        { id: "mms-1b-all", object: "model", owned_by: "apsaravox-local-required" },
        { id: "voxcpm2", object: "model", owned_by: "apsaravox-local-required" },
      ],
    });
  });

  app.post("/api/tts/listen", async (req, res) => {

    const { text, gender, preset, style, format } = req.body ?? {};
    if (typeof text !== "string" || !text.trim()) {
      res.status(400).json({ error: "Text is required for audio synthesis." });
      return;
    }

    try {
      const wavBuffer = await synthesizeGeminiAudio({
        text,
        gender: typeof gender === "string" ? gender : undefined,
        preset: typeof preset === "string" ? preset : undefined,
        style: typeof style === "string" ? style : undefined,
      });
      if (format === "mp3") {
        const mp3Buffer = await convertAudioBuffer(wavBuffer, "mp3", ".wav");
        res.setHeader("Content-Type", "audio/mpeg");
        res.setHeader("Cache-Control", "no-store");
        res.send(mp3Buffer);
        return;
      }
      res.setHeader("Content-Type", "audio/wav");
      res.setHeader("Cache-Control", "no-store");
      res.send(wavBuffer);
    } catch (error) {
      const { status, message } = formatUpstreamError(
        error,
        "Failed to synthesize Khmer audio preview."
      );
      res.status(status).json({ error: message });
    }
  });

  app.post("/api/audio/convert", async (req, res) => {
    const { audioBase64, targetFormat, sourceExt } = req.body ?? {};
    if (typeof audioBase64 !== "string" || !audioBase64.trim()) {
      res.status(400).json({ error: "audioBase64 payload is required." });
      return;
    }
    if (targetFormat !== "mp3" && targetFormat !== "wav") {
      res.status(400).json({ error: "targetFormat must be 'mp3' or 'wav'." });
      return;
    }
    try {
      const inBuf = Buffer.from(audioBase64.trim(), "base64");
      if (inBuf.length === 0) {
        res.status(400).json({ error: "Decoded audio buffer is empty." });
        return;
      }
      const cleanExt =
        typeof sourceExt === "string" && /^[a-z0-9.]{2,6}$/i.test(sourceExt)
          ? sourceExt
          : ".bin";
      const outBuf = await convertAudioBuffer(inBuf, targetFormat, cleanExt);
      res.setHeader(
        "Content-Type",
        targetFormat === "mp3" ? "audio/mpeg" : "audio/wav"
      );
      res.setHeader("Cache-Control", "no-store");
      res.send(outBuf);
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : "FFmpeg audio conversion failed.",
      });
    }
  });

  app.post("/v1/audio/speech", async (req, res) => {
    if (!hasGeminiKey()) {
      res.status(503).json({ error: "Speech preview key is not configured on this server." });
      return;
    }
    const { input, response_format } = req.body ?? {};
    if (typeof input !== "string" || !input.trim()) {
      res.status(400).json({ error: "'input' text is required." });
      return;
    }
    try {
      const wavBuffer = await synthesizeGeminiAudio({ text: input });
      if (response_format === "mp3") {
        const mp3Buffer = await convertAudioBuffer(wavBuffer, "mp3", ".wav");
        res.setHeader("Content-Type", "audio/mpeg");
        res.send(mp3Buffer);
        return;
      }
      res.setHeader("Content-Type", "audio/wav");
      res.send(wavBuffer);
    } catch (error) {
      const { status, message } = formatUpstreamError(error, "Speech generation failed.");
      res.status(status).json({ error: message });
    }
  });

  app.post("/api/stt/transcribe", async (req, res) => {
    if (!hasGeminiKey()) {
      res.status(503).json({
        error: "Gemini transcription key is not configured on this server. Connect a local ApsaraVox server for offline Whisper/MMS.",
      });
      return;
    }

    const { audioBase64, mimeType, language, outputFormat } = req.body ?? {};
    if (typeof audioBase64 !== "string" || !audioBase64.trim()) {
      res.status(400).json({ error: "audioBase64 payload is required." });
      return;
    }

    const t0 = Date.now();
    try {
      const result = await transcribeWithGemini({
        audioBase64: audioBase64.trim(),
        mimeType: typeof mimeType === "string" ? mimeType : "audio/wav",
        language: typeof language === "string" ? language : "km",
        outputFormat: outputFormat === "srt" ? "srt" : "text",
      });
      res.json({
        text: result.text,
        engine: "gemini",
        model: result.model,
        language: language || "km",
        format: outputFormat === "srt" ? "srt" : "text",
        latencyMs: Date.now() - t0,
      });
    } catch (error) {
      const { status, message } = formatUpstreamError(
        error,
        "Failed to transcribe audio with Gemini."
      );
      res.status(status).json({ error: message });
    }
  });

  app.post(
    "/v1/audio/transcriptions",
    express.raw({ type: "multipart/form-data", limit: "25mb" }),
    async (req, res) => {
      if (!hasGeminiKey()) {
        res.status(503).json({
          error: "Cloud Gemini transcription key unavailable. Point OPENAI_BASE_URL to your local http://127.0.0.1:8765/v1 for offline Whisper/MMS.",
        });
        return;
      }

      try {
        const contentType = String(req.headers["content-type"] || "");
        let audioBase64 = "";
        let mimeType = "audio/wav";
        let language = "km";
        let responseFormat = "json";

        if (contentType.includes("multipart/form-data") && Buffer.isBuffer(req.body)) {
          const parsed = parseMultipartForm(req.body, contentType);
          if (!parsed.file || parsed.file.data.length === 0) {
            res.status(400).json({ error: "Multipart 'file' audio field is required." });
            return;
          }
          audioBase64 = parsed.file.data.toString("base64");
          mimeType = parsed.file.mimeType;
          language = parsed.fields.language || "km";
          responseFormat = parsed.fields.response_format || "json";
        } else if (req.body && typeof req.body === "object" && typeof req.body.audioBase64 === "string") {
          audioBase64 = req.body.audioBase64;
          mimeType = req.body.mimeType || "audio/wav";
          language = req.body.language || "km";
          responseFormat = req.body.response_format || "json";
        } else {
          res.status(400).json({ error: "Send multipart/form-data with 'file' or JSON with 'audioBase64'." });
          return;
        }

        const outFormat = responseFormat === "srt" ? "srt" : "text";
        const result = await transcribeWithGemini({
          audioBase64,
          mimeType,
          language,
          outputFormat: outFormat,
        });

        if (responseFormat === "text" || responseFormat === "srt") {
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.send(result.text);
          return;
        }
        res.json({
          text: result.text,
          engine: "gemini",
          model: result.model,
        });
      } catch (error) {
        const { status, message } = formatUpstreamError(error, "Transcription request failed.");
        res.status(status).json({ error: message });
      }
    }
  );

  // Multilingual batch translation for OpenAI Whisper segments (no user API key required)
  app.post("/api/translate-segments", async (req, res) => {
    try {
      const { texts, targetLang, sourceLang } = req.body ?? {};
      if (!Array.isArray(texts) || texts.length === 0) {
        return res.status(400).json({ error: "texts array is required." });
      }

      const targetInfoMap: Record<
        string,
        { gtx: string; myMemory: string; name: string; rule: string }
      > = {
        km: {
          gtx: "km",
          myMemory: "km",
          name: "Khmer",
          rule: "pure standard Khmer Unicode script (អក្សរខ្មែរ U+1780–U+17FF) with zero Thai characters.",
        },
        en: {
          gtx: "en",
          myMemory: "en",
          name: "English",
          rule: "natural, fluent English.",
        },
        zh: {
          gtx: "zh-CN",
          myMemory: "zh-CN",
          name: "Simplified Chinese",
          rule: "natural Simplified Chinese (简体中文).",
        },
        th: {
          gtx: "th",
          myMemory: "th",
          name: "Thai",
          rule: "natural standard Thai (ภาษาไทย).",
        },
        vi: {
          gtx: "vi",
          myMemory: "vi",
          name: "Vietnamese",
          rule: "natural standard Vietnamese (Tiếng Việt).",
        },
        ko: {
          gtx: "ko",
          myMemory: "ko",
          name: "Korean",
          rule: "natural standard Korean (한국어).",
        },
        fil: {
          gtx: "tl",
          myMemory: "tl",
          name: "Filipino",
          rule: "natural standard Filipino (Tagalog).",
        },
      };

      const rawLang =
        typeof targetLang === "string" ? targetLang.trim().toLowerCase() : "km";
      const targetMeta = targetInfoMap[rawLang] || targetInfoMap.km;

      const rawSrc =
        typeof sourceLang === "string" ? sourceLang.trim().toLowerCase() : "en";
      const srcPairMap: Record<string, string> = {
        en: "en",
        km: "km",
        zh: "zh-CN",
        th: "th",
        vi: "vi",
        ko: "ko",
        ja: "ja",
        tl: "tl",
        fil: "tl",
      };
      const srcCode = srcPairMap[rawSrc] || "en";

      const cleanTexts = texts
        .slice(0, 120)
        .map((t) => (typeof t === "string" ? t.trim() : ""));

      // 1. Primary: Batch JSON translation via built-in server Gemini (no user API key needed, zero CAPTCHA)
      if (hasGeminiKey()) {
        try {
          const response = await withRetry(() =>
            ai.models.generateContent({
              model: "gemini-3.5-flash-lite",
              contents: JSON.stringify({ texts: cleanTexts }),
              config: {
                systemInstruction: `You are an accurate translator. Translate each string in the input "texts" array into ${targetMeta.name} (${targetMeta.rule}). Preserve exact array length and order. If an item is empty, return an empty string. Return JSON with a "translations" string array.`,
                responseMimeType: "application/json",
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    translations: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                  },
                  required: ["translations"],
                },
              },
            })
          );
          const parsed = JSON.parse((response.text ?? "{}").trim()) as {
            translations?: unknown;
          };
          if (
            Array.isArray(parsed.translations) &&
            parsed.translations.length === cleanTexts.length
          ) {
            const out = parsed.translations.map((item, idx) => {
              const str = typeof item === "string" ? item.trim() : "";
              const cleaned =
                rawLang === "km" && str ? stripThaiChars(str) : str;
              return cleaned || cleanTexts[idx];
            });
            return res.json({
              translations: out,
              targetLang: rawLang,
              provider: "gemini",
            });
          }
        } catch {
          // Fall through to keyless web translation fallbacks
        }
      }

      // 2. Fallback: Keyless MyMemory + GTX translation
      const translateWithMyMemory = async (text: string): Promise<string | null> => {
        if (!text || srcCode === targetMeta.myMemory) return text;
        const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(
          text
        )}&langpair=${encodeURIComponent(`${srcCode}|${targetMeta.myMemory}`)}`;
        const resp = await fetch(url);
        if (!resp.ok) return null;
        const data = (await resp.json()) as {
          responseData?: { translatedText?: string };
        };
        const out = data?.responseData?.translatedText?.trim();
        if (!out || /MYMEMORY WARNING/i.test(out)) return null;
        return rawLang === "km" ? stripThaiChars(out) || out : out;
      };

      const translateWithGtx = async (text: string): Promise<string | null> => {
        if (!text) return "";
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(
          targetMeta.gtx
        )}&dt=t&q=${encodeURIComponent(text)}`;
        const resp = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0" },
        });
        if (!resp.ok) return null;
        const data = (await resp.json()) as unknown[];
        const sentences = Array.isArray(data?.[0]) ? (data[0] as unknown[]) : [];
        const joined = sentences
          .map((part) => (Array.isArray(part) && typeof part[0] === "string" ? part[0] : ""))
          .join("")
          .trim();
        return joined || null;
      };

      const translated: string[] = new Array(cleanTexts.length).fill("");
      const batchSize = 4;
      for (let i = 0; i < cleanTexts.length; i += batchSize) {
        const batch = cleanTexts.slice(i, i + batchSize);
        const results = await Promise.all(
          batch.map(async (line) => {
            if (!line) return "";
            try {
              const mm = await translateWithMyMemory(line);
              if (mm) return mm;
            } catch {
              // ignore
            }
            try {
              const gtx = await translateWithGtx(line);
              if (gtx) return gtx;
            } catch {
              // ignore
            }
            return line;
          })
        );
        for (let j = 0; j < results.length; j++) {
          translated[i + j] = results[j];
        }
      }

      return res.json({
        translations: translated,
        targetLang: rawLang,
        provider: "keyless-fallback",
      });
    } catch (error) {
      return res.status(500).json({
        error:
          error instanceof Error ? error.message : "Translation failed.",
      });
    }
  });

  // Analyze speakers (Male / Female), split by phrase, with second-level timestamps
  app.post("/api/analyze-speakers", async (req, res) => {
    try {
      const {
        audioBase64,
        mimeType,
        languageHint,
        offsetSeconds,
        translateToKhmer,
        targetLang,
      } = req.body ?? {};
      if (!audioBase64 || typeof audioBase64 !== "string") {
        return res
          .status(400)
          .json({ error: "សូមផ្ញើទិន្នន័យសំឡេងជាមុនសិន។" });
      }
      if (!hasGeminiKey()) {
        return res
          .status(503)
          .json({ error: "GEMINI_API_KEY មិនទាន់ត្រូវបានកំណត់នៅលើ Server ទេ។" });
      }

      const cleanBase64 = audioBase64
        .replace(/^data:[^;]+;base64,/, "")
        .replace(/\s+/g, "");
      const decodedBytes = Buffer.from(cleanBase64, "base64");
      if (!cleanBase64 || decodedBytes.length < 128) {
        return res.status(400).json({
          error:
            "ទិន្នន័យសំឡេងទទេ ឬខ្លីពេក។ សូមថត ឬជ្រើសរើសឯកសារសំឡេងត្រឹមត្រូវ។",
        });
      }

      const rawMime =
        typeof mimeType === "string"
          ? mimeType.split(";")[0].trim().toLowerCase()
          : "";
      const mimeMap: Record<string, string> = {
        "audio/x-wav": "audio/wav",
        "audio/wave": "audio/wav",
        "audio/x-m4a": "audio/mp4",
        "audio/m4a": "audio/mp4",
        "audio/mpeg": "audio/mp3",
        "video/mp4": "video/mp4",
        "video/quicktime": "video/quicktime",
        "video/webm": "video/webm",
      };
      const normalizedMime =
        mimeMap[rawMime] ||
        (rawMime.startsWith("audio/") || rawMime.startsWith("video/")
          ? rawMime
          : "audio/wav");

      const baseOffset = Number.isFinite(Number(offsetSeconds))
        ? Math.max(0, Number(offsetSeconds))
        : 0;

      const TARGET_LANG_RULES: Record<
        string,
        { name: string; instruction: string }
      > = {
        km: {
          name: "Khmer",
          instruction:
            "pure standard Khmer Unicode script (អក្សរខ្មែរ U+1780–U+17FF) with natural Khmer punctuation (។, ?). CRITICAL STRICT RULE: NEVER output Thai script (U+0E00–U+0E7F) inside `translatedText` or `speakerLabel`.",
        },
        en: {
          name: "English",
          instruction:
            "natural, fluent English with standard English punctuation.",
        },
        zh: {
          name: "Chinese",
          instruction:
            "natural Simplified Chinese (简体中文) with standard Chinese punctuation.",
        },
        th: {
          name: "Thai",
          instruction:
            "natural standard Thai (ภาษาไทย) using proper Thai script and natural spacing.",
        },
        vi: {
          name: "Vietnamese",
          instruction:
            "natural standard Vietnamese (Tiếng Việt) with accurate diacritics and punctuation.",
        },
        ko: {
          name: "Korean",
          instruction:
            "natural standard Korean (한국어) with appropriate phrasing and punctuation.",
        },
        fil: {
          name: "Filipino",
          instruction:
            "natural standard Filipino (Tagalog) with clear phrasing and punctuation.",
        },
      };

      const rawTargetLang =
        typeof targetLang === "string" ? targetLang.trim().toLowerCase() : "km";
      const resolvedTargetLang = TARGET_LANG_RULES[rawTargetLang]
        ? rawTargetLang
        : "km";
      const targetSpec = TARGET_LANG_RULES[resolvedTargetLang];

      const shouldTranslate =
        Boolean(translateToKhmer) || languageHint === "translate-km";

      const langDesc = shouldTranslate
        ? `The spoken audio may be in ANY original language (Khmer, English, Chinese, Thai, Vietnamese, Korean, Filipino, Japanese, French, or mixed). Transcribe \`text\` accurately in the ORIGINAL spoken language/script AND provide \`translatedText\` translated naturally into ${targetSpec.name}: ${targetSpec.instruction}`
        : languageHint === "km-en"
        ? "The primary spoken language is Khmer (អក្សរខ្មែរ) with occasional English terms (keep English words in English)."
        : "The spoken language is Khmer (អក្សរខ្មែរ Unicode U+1780–U+17FF).";

      const sysInst = [
        "You are an expert audio diarization, voice analyst, and multilingual translator.",
        langDesc,
        "Analyze the audio/video carefully and split every spoken utterance into chronological phrases.",
        "For each phrase:",
        '1) Identify the distinct speaker consistently using speakerId (e.g. "S1", "S2", "S3"). Keep the same speakerId whenever the same voice speaks again.',
        '2) Classify the speaker vocal gender strictly as "male", "female", or "unknown".',
        '3) Provide a natural Khmer speakerLabel including gender and character number, e.g. "តួអង្គប្រុស ១", "តួអង្គស្រី ១", "តួអង្គប្រុស ២", or "តួអង្គ ១" if gender is truly unclear. Keep `speakerLabel` in pure Khmer without Thai script.',
        "4) Provide accurate timestamps in seconds from the start of THIS audio clip: startSec and endSec (numbers in seconds, e.g., 0.4, 4.8). Ensure startSec >= 0 and endSec >= startSec.",
        shouldTranslate
          ? `5) Transcribe the exact spoken phrase in \`text\` using its original spoken language/script, and set \`translatedText\` to the natural ${targetSpec.name} translation (${targetSpec.instruction}).`
          : "5) Transcribe the exact spoken phrase cleanly in standard Khmer Unicode script with natural Khmer punctuation (។, ?). CRITICAL STRICT RULE: NEVER output Thai script or Thai words (អក្សរថៃ U+0E00–U+0E7F) and NEVER mix Thai with Khmer under any circumstances.",
      ].join(" ");

      const segmentProperties: Record<string, { type: Type }> = {
        speakerId: { type: Type.STRING },
        speakerLabel: { type: Type.STRING },
        gender: { type: Type.STRING },
        startSec: { type: Type.NUMBER },
        endSec: { type: Type.NUMBER },
        text: { type: Type.STRING },
      };
      const segmentRequired = [
        "speakerId",
        "speakerLabel",
        "gender",
        "startSec",
        "endSec",
        "text",
      ];
      if (shouldTranslate) {
        segmentProperties.translatedText = { type: Type.STRING };
        segmentRequired.push("translatedText");
      }

      const schema = {
        type: Type.OBJECT,
        properties: {
          segments: {
            type: Type.ARRAY,
            description:
              "Chronological list of spoken phrases with speaker gender and timestamps in seconds.",
            items: {
              type: Type.OBJECT,
              properties: segmentProperties,
              required: segmentRequired,
            },
          },
        },
        required: ["segments"],
      };

      const contentsPayload = {
        parts: [
          {
            inlineData: {
              mimeType: normalizedMime,
              data: cleanBase64,
            },
          },
          {
            text: shouldTranslate
              ? `Analyze all speakers (Male/Female) in this media, split by spoken phrase, and return startSec, endSec, speakerLabel, gender, original spoken text, and ${targetSpec.name} translation (translatedText) as JSON.`
              : "Analyze all speakers (Male/Female) in this media, split by spoken phrase, and return startSec, endSec, speakerLabel, gender, and Khmer text as JSON.",
          },
        ],
      };

      let response;
      if (!shouldSkipHydrogen()) {
        try {
          response = await withRetry(() =>
            ai.models.generateContent({
              model: "gemini-4-hydrogen",
              contents: contentsPayload,
              config: {
                thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
                systemInstruction: sysInst,
                responseMimeType: "application/json",
                responseSchema: schema,
              },
            })
          );
        } catch (err) {
          markHydrogenQuotaHit(err);
          if (!isTransientUnavailable(err) && !isQuotaExhausted(err)) throw err;
          response = await withRetry(() =>
            ai.models.generateContent({
              model: "gemini-3.5-flash-lite",
              contents: contentsPayload,
              config: {
                systemInstruction: sysInst,
                responseMimeType: "application/json",
                responseSchema: schema,
              },
            })
          );
        }
      } else {
        response = await withRetry(() =>
          ai.models.generateContent({
            model: "gemini-3.5-flash-lite",
            contents: contentsPayload,
            config: {
              systemInstruction: sysInst,
              responseMimeType: "application/json",
              responseSchema: schema,
            },
          })
        );
      }

      const rawJson = (response.text ?? "{}").trim();
      const parsed = JSON.parse(rawJson);
      const rawSegments = Array.isArray(parsed?.segments)
        ? parsed.segments
        : [];

      const cleanedSegments = await Promise.all(
        rawSegments.map(
          async (
            seg: {
              speakerId?: string;
              speakerLabel?: string;
              gender?: string;
              startSec?: number;
              endSec?: number;
              text?: string;
              translatedText?: string;
            },
            index: number
          ) => {
            const rawGender = String(seg.gender ?? "").trim().toLowerCase();
            const gender: "male" | "female" | "unknown" =
              rawGender === "male" ||
              rawGender === "m" ||
              rawGender.includes("ប្រុស")
                ? "male"
                : rawGender === "female" ||
                  rawGender === "f" ||
                  rawGender.includes("ស្រី")
                ? "female"
                : "unknown";

            let txt = String(seg.text ?? "").trim();
            if (!shouldTranslate) {
              if (THAI_SCRIPT_REGEX.test(txt)) {
                txt = await enforcePureKhmerNoThai(txt);
              }
              txt = stripThaiChars(txt);
            }

            let trText = String(seg.translatedText ?? "").trim();
            if (shouldTranslate && resolvedTargetLang === "km" && trText) {
              if (THAI_SCRIPT_REGEX.test(trText)) {
                trText = await enforcePureKhmerNoThai(trText);
              }
              trText = stripThaiChars(trText);
            }

            let label = stripThaiChars(String(seg.speakerLabel ?? "").trim());
            if (!label) {
              label =
                gender === "male"
                  ? "តួអង្គប្រុស"
                  : gender === "female"
                  ? "តួអង្គស្រី"
                  : "តួអង្គមិនច្បាស់";
            }

            const startVal = Number.isFinite(Number(seg.startSec))
              ? Math.max(0, Number(seg.startSec))
              : 0;
            const endVal = Number.isFinite(Number(seg.endSec))
              ? Math.max(startVal, Number(seg.endSec))
              : startVal;

            return {
              id: `seg-${Math.round(baseOffset)}-${index}-${Date.now()}`,
              speakerId:
                String(seg.speakerId ?? `S${index + 1}`).trim() ||
                `S${index + 1}`,
              speakerLabel: label,
              gender,
              startSec: Math.round((baseOffset + startVal) * 10) / 10,
              endSec: Math.round((baseOffset + endVal) * 10) / 10,
              text: txt,
              ...(trText
                ? { translations: { [resolvedTargetLang]: trText } }
                : {}),
            };
          }
        )
      );

      const validSegments = cleanedSegments.filter((s) => s.text.length > 0);
      return res.json({ segments: validSegments });
    } catch (error: unknown) {
      const errMsg =
        error instanceof Error ? error.message : "Speaker analysis failed";
      if (
        errMsg.includes("INVALID_ARGUMENT") ||
        errMsg.includes("empty, corrupted, or malformed")
      ) {
        return res.status(400).json({
          error:
            "ឯកសារសំឡេងទទេ ឬខូចទ្រង់ទ្រាយ។ សូមសាកល្បងថតម្តងទៀត ឬប្រើឯកសារ MP4 / WAV / MP3 ត្រឹមត្រូវ។",
        });
      }
      if (isQuotaExhausted(error)) {
        return res.status(429).json({
          error:
            "កូតាប្រើប្រាស់ AI ឥតគិតថ្លៃប្រចាំថ្ងៃសម្រាប់មុខងារវិភាគសំឡេងតួអង្គត្រូវបានប្រើអស់ហើយ។",
        });
      }
      if (isTransientUnavailable(error)) {
        return res.status(503).json({
          error:
            "សេវាកម្មវិភាគសំឡេងកំពុងមានអ្នកប្រើប្រាស់ច្រើនបណ្តោះអាសន្ន។ សូមរង់ចាំបន្តិច រួចសាកល្បងម្តងទៀត។",
        });
      }
      return res.status(500).json({ error: errMsg });
    }
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("/{*path}", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  const server = http.createServer(app);
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`ApsaraVox Studio running on http://0.0.0.0:${PORT}`);
  });
}

createApp();
