import {
  env,
  pipeline,
  type AutomaticSpeechRecognitionPipeline,
} from "@huggingface/transformers";

env.allowLocalModels = false;
env.useBrowserCache = true;

// Prevent multi-threaded WASM hangs inside cross-origin-isolated-disabled iframes
const onnxWasm = (
  env.backends as {
    onnx?: {
      wasm?: {
        proxy?: boolean;
        numThreads?: number;
      };
    };
  }
)?.onnx?.wasm;
if (onnxWasm) {
  onnxWasm.proxy = false;
  if (typeof self !== "undefined") {
    onnxWasm.numThreads = self.crossOriginIsolated
      ? Math.min(4, self.navigator?.hardwareConcurrency || 4)
      : 1;
  }
}

export type BrowserWhisperModelKey =
  | "whisper-large-v3"
  | "whisper-turbo"
  | "whisper-base";

const MODEL_REPO_MAP: Record<BrowserWhisperModelKey, string> = {
  "whisper-large-v3": "onnx-community/whisper-large-v3-ONNX",
  "whisper-turbo": "onnx-community/whisper-large-v3-turbo",
  "whisper-base": "onnx-community/whisper-base",
};

type WorkerRequest =
  | {
      id: number;
      type: "preload";
      modelKey: BrowserWhisperModelKey;
    }
  | {
      id: number;
      type: "transcribe";
      modelKey: BrowserWhisperModelKey;
      audio: Float32Array;
      language?: string | null;
      task?: "transcribe" | "translate";
    };

let cachedModelKey: BrowserWhisperModelKey | null = null;
let cachedUseWebGpu = false;
let cachedPipeline: AutomaticSpeechRecognitionPipeline | null = null;
let loadingPromise: Promise<AutomaticSpeechRecognitionPipeline> | null = null;

async function getWebGpuCapabilities(): Promise<{
  available: boolean;
  hasF16: boolean;
}> {
  try {
    const nav = self.navigator as Navigator & {
      gpu?: {
        requestAdapter?: () => Promise<{
          features?: { has?: (name: string) => boolean };
        } | null>;
      };
    };
    if (!nav?.gpu?.requestAdapter) return { available: false, hasF16: false };
    const adapter = await nav.gpu.requestAdapter();
    if (!adapter) return { available: false, hasF16: false };
    const hasF16 = Boolean(adapter.features?.has?.("shader-f16"));
    return { available: true, hasF16 };
  } catch {
    return { available: false, hasF16: false };
  }
}

async function createPipeline(
  modelKey: BrowserWhisperModelKey,
  useWebGpu: boolean,
  hasF16: boolean,
  requestId: number
): Promise<AutomaticSpeechRecognitionPipeline> {
  const repoId = MODEL_REPO_MAP[modelKey];
  const dtype =
    modelKey === "whisper-base"
      ? useWebGpu
        ? { encoder_model: "fp32" as const, decoder_model_merged: "q4" as const }
        : "q8"
      : useWebGpu && hasF16
      ? {
          encoder_model: "q4f16" as const,
          decoder_model_merged: "q4f16" as const,
        }
      : {
          encoder_model: "q4" as const,
          decoder_model_merged: "q4" as const,
        };

  return (await pipeline("automatic-speech-recognition", repoId, {
    device: useWebGpu ? "webgpu" : "wasm",
    dtype,
    progress_callback: (info: Record<string, unknown>) => {
      const status = typeof info.status === "string" ? info.status : "";
      const progress =
        typeof info.progress === "number" ? Math.round(info.progress) : undefined;
      const file = typeof info.file === "string" ? info.file : undefined;
      self.postMessage({
        id: requestId,
        type: "progress",
        status,
        progress,
        file,
        modelKey,
      });
    },
  })) as unknown as AutomaticSpeechRecognitionPipeline;
}

async function getWhisperPipeline(
  modelKey: BrowserWhisperModelKey,
  requestId: number,
  forceWasm = false
): Promise<{ pipe: AutomaticSpeechRecognitionPipeline; useWebGpu: boolean }> {
  const gpu = forceWasm
    ? { available: false, hasF16: false }
    : modelKey !== "whisper-base"
    ? await getWebGpuCapabilities()
    : { available: false, hasF16: false };

  const wantWebGpu = !forceWasm && gpu.available;

  if (
    cachedPipeline &&
    cachedModelKey === modelKey &&
    cachedUseWebGpu === wantWebGpu
  ) {
    return { pipe: cachedPipeline, useWebGpu: cachedUseWebGpu };
  }

  if (
    loadingPromise &&
    cachedModelKey === modelKey &&
    cachedUseWebGpu === wantWebGpu
  ) {
    const pipe = await loadingPromise;
    return { pipe, useWebGpu: cachedUseWebGpu };
  }

  if (cachedPipeline) {
    try {
      await cachedPipeline.dispose();
    } catch {
      // ignore dispose errors
    }
    cachedPipeline = null;
    cachedModelKey = null;
  }

  cachedModelKey = modelKey;
  cachedUseWebGpu = wantWebGpu;

  loadingPromise = (async () => {
    try {
      const pipe = await createPipeline(
        modelKey,
        wantWebGpu,
        gpu.hasF16,
        requestId
      );
      cachedPipeline = pipe;
      return pipe;
    } catch (err) {
      if (wantWebGpu) {
        cachedUseWebGpu = false;
        const pipe = await createPipeline(modelKey, false, false, requestId);
        cachedPipeline = pipe;
        return pipe;
      }
      cachedModelKey = null;
      throw err;
    } finally {
      loadingPromise = null;
    }
  })();

  const pipe = await loadingPromise;
  return { pipe, useWebGpu: cachedUseWebGpu };
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === "preload") {
    try {
      await getWhisperPipeline(msg.modelKey, msg.id, false);
      self.postMessage({
        id: msg.id,
        type: "preloaded",
        modelKey: msg.modelKey,
      });
    } catch (err) {
      self.postMessage({
        id: msg.id,
        type: "error",
        error: err instanceof Error ? err.message : "Preload failed.",
      });
    }
    return;
  }

  if (msg.type !== "transcribe") return;

  try {
    // Greedy fast decoding prevents slow beam search & repetition loops
    const options: Record<string, unknown> = {
      return_timestamps: true,
      task: msg.task ?? "transcribe",
      language: msg.language || "en",
      num_beams: 1,
      do_sample: false,
      temperature: 0,
      max_new_tokens: 160,
      condition_on_prev_tokens: false,
    };
    if (msg.audio.length > 16000 * 30) {
      options.chunk_length_s = 25;
      options.stride_length_s = 4;
    }

    let { pipe, useWebGpu } = await getWhisperPipeline(
      msg.modelKey,
      msg.id,
      false
    );

    self.postMessage({
      id: msg.id,
      type: "progress",
      status: "transcribing",
      modelKey: msg.modelKey,
    });

    let output;
    try {
      output = await pipe(msg.audio, options);
    } catch (inferErr) {
      if (useWebGpu) {
        const wasmLoaded = await getWhisperPipeline(
          msg.modelKey,
          msg.id,
          true
        );
        pipe = wasmLoaded.pipe;
        output = await pipe(msg.audio, options);
      } else {
        throw inferErr;
      }
    }

    const chunks = Array.isArray(output.chunks)
      ? output.chunks.map((c) => ({
          startSec:
            Array.isArray(c.timestamp) && typeof c.timestamp[0] === "number"
              ? c.timestamp[0]
              : 0,
          endSec:
            Array.isArray(c.timestamp) && typeof c.timestamp[1] === "number"
              ? c.timestamp[1]
              : Array.isArray(c.timestamp) && typeof c.timestamp[0] === "number"
              ? c.timestamp[0] + 2.5
              : 2.5,
          text: String(c.text ?? "").trim(),
        }))
      : [];

    self.postMessage({
      id: msg.id,
      type: "result",
      text: String(output.text ?? "").trim(),
      chunks,
      modelKey: msg.modelKey,
    });
  } catch (err) {
    self.postMessage({
      id: msg.id,
      type: "error",
      error: err instanceof Error ? err.message : "Browser Whisper failed.",
    });
  }
};
