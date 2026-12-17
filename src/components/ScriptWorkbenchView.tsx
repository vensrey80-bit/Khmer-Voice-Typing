import React, { useMemo, useState } from "react";
import {
  ArrowDownToLine,
  ArrowRight,
  Check,
  Copy,
  Download,
  Hash,
  Loader2,
  Sparkles,
  Split,
  Trash2,
  Volume2,
} from "lucide-react";
import {
  VOICE_PRESETS,
  type ApsaraVoice,
  type PresetKey,
} from "../data/unifiedCatalog";
import {
  estimateSpeechDurationSec,
  inspectNumericConversions,
  normalizeKhmerText,
  splitKhmerSentences,
} from "../utils/khmerUtils";
import { synthesizeKhmerPreview } from "../utils/ttsClient";
import { KhmerAudioPlayer } from "./KhmerAudioPlayer";

interface ScriptWorkbenchViewProps {
  voices: ApsaraVoice[];
  prefilledText?: string;
  onExportChunksToStoryboard: (
    chunks: string[],
    voiceName: string,
    preset: PresetKey
  ) => void;
}

const SAMPLE_SCRIPTS = [
  {
    id: "tech",
    label: "AI Video Guide (Numbers + Units)",
    text: "សួស្តីឆ្នាំ 2026! ថ្ងៃនេះយើងនឹងបង្ហាញពីរបៀបប្រើប្រាស់ VoxCPM2 កម្រិត 48 kHz និង Apsara TTS 100% ដោយមិនចាំបាច់បង់ថ្លៃ API ឡើយ។ សម្រាប់កុំព្យូទ័រដែលមាន VRAM 4 GB អ្នកអាចប្រើ GGUF Q8_0 បានយ៉ាងរលូន។",
  },
  {
    id: "story",
    label: "Khmer Folktale Narration",
    text: "កាលពីព្រេងនាយ នៅក្នុងភូមិដ៏ស្ងប់ស្ងាត់មួយ ក្បែរជើងភ្នំដងរែក មានតាចាស់ម្នាក់ដែលចូលចិត្តនិទានរឿងឱ្យក្មេងៗស្តាប់រាល់ល្ងាច។ សំឡេងរបស់គាត់ទន់ភ្លន់ មានមនោសញ្ចេតនា និងធ្វើឱ្យអ្នកស្តាប់ចងចាំមិនភ្លេច។",
  },
  {
    id: "news",
    label: "Broadcast News Summary",
    text: "ព័ត៌មានបច្ចេកវិទ្យាថ្ងៃទី 5 ខែធ្នូ ឆ្នាំ 2026៖ កញ្ចប់ផលិតសំឡេងខ្មែរ ApsaraVox បានដាក់បញ្ចូលសំឡេងគំរូចំនួន 23 ប្រភេទ ដើម្បីជួយសម្រួលដល់អ្នកផលិតមាតិកានិងស្ថាប័នអប់រំនៅកម្ពុជា។",
  },
];

export const ScriptWorkbenchView: React.FC<ScriptWorkbenchViewProps> = ({
  voices,
  prefilledText,
  onExportChunksToStoryboard,
}) => {
  const [rawText, setRawText] = useState(prefilledText || SAMPLE_SCRIPTS[0].text);

  React.useEffect(() => {
    if (prefilledText && prefilledText.trim()) {
      setRawText(prefilledText);
    }
  }, [prefilledText]);
  const [maxChars, setMaxChars] = useState(180);
  const [selectedVoiceName, setSelectedVoiceName] = useState("Sophon");
  const [selectedPreset, setSelectedPreset] = useState<PresetKey>("storyteller");
  const [copiedBatch, setCopiedBatch] = useState(false);
  const [loadingChunkIdx, setLoadingChunkIdx] = useState<number | null>(null);
  const [chunkAudioUrl, setChunkAudioUrl] = useState<string | null>(null);
  const [chunkAudioTitle, setChunkAudioTitle] = useState("");
  const [chunkError, setChunkError] = useState<string | null>(null);

  // Quick-Convert Utility Card state
  const [quickInput, setQuickInput] = useState(
    "ថ្ងៃទី ១៥ ខែ ១២ ឆ្នាំ ២០២៦ · ១២,៥០០ រៀល (១០០%)"
  );
  const [autoQuickConvert, setAutoQuickConvert] = useState(true);
  const [manualQuickOutput, setManualQuickOutput] = useState(() =>
    normalizeKhmerText("ថ្ងៃទី ១៥ ខែ ១២ ឆ្នាំ ២០២៦ · ១២,៥០០ រៀល (១០០%)")
  );
  const [copiedQuick, setCopiedQuick] = useState(false);

  const quickSpokenOutput = useMemo(
    () => (autoQuickConvert ? normalizeKhmerText(quickInput) : manualQuickOutput),
    [autoQuickConvert, manualQuickOutput, quickInput]
  );
  const quickTokens = useMemo(
    () => inspectNumericConversions(quickInput),
    [quickInput]
  );

  const normalizedText = useMemo(() => normalizeKhmerText(rawText), [rawText]);
  const hasNormalizationDiff = normalizedText.trim() !== rawText.trim();

  const chunks = useMemo(
    () => splitKhmerSentences(rawText, maxChars),
    [rawText, maxChars]
  );

  const totalEstSec = useMemo(
    () =>
      chunks.reduce(
        (sum, chunk) => sum + estimateSpeechDurationSec(chunk) + 0.18,
        0
      ),
    [chunks]
  );

  const batchJsonString = useMemo(() => {
    const items = chunks.map((text, idx) => ({
      id: `line_${String(idx + 1).padStart(3, "0")}`,
      text,
      voice: selectedVoiceName,
      preset: selectedPreset,
      clone_mode: "continuation",
    }));
    return JSON.stringify(items, null, 2);
  }, [chunks, selectedVoiceName, selectedPreset]);

  const handleApplyNormalization = () => {
    setRawText(normalizedText);
  };

  const handleDownloadBatchJson = () => {
    const blob = new Blob([batchJsonString], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "batch_tts.json";
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopyBatch = async () => {
    await navigator.clipboard.writeText(batchJsonString);
    setCopiedBatch(true);
    setTimeout(() => setCopiedBatch(false), 1800);
  };

  const handleListenChunk = async (chunkText: string, idx: number) => {
    setLoadingChunkIdx(idx);
    setChunkError(null);
    try {
      const voiceObj = voices.find((v) => v.name === selectedVoiceName);
      const { url } = await synthesizeKhmerPreview({
        text: normalizeKhmerText(chunkText),
        voice: voiceObj,
        preset: selectedPreset,
      });
      if (chunkAudioUrl) URL.revokeObjectURL(chunkAudioUrl);
      setChunkAudioUrl(url);
      setChunkAudioTitle(`line_${String(idx + 1).padStart(3, "0")} · ${selectedVoiceName}`);
    } catch (err) {
      setChunkError(err instanceof Error ? err.message : "Failed to synthesize chunk.");
    } finally {
      setLoadingChunkIdx(null);
    }
  };

  const handleCopyQuick = async () => {
    if (!quickSpokenOutput.trim()) return;
    await navigator.clipboard.writeText(quickSpokenOutput.trim());
    setCopiedQuick(true);
    setTimeout(() => setCopiedQuick(false), 1800);
  };

  const handleInsertQuickToScript = () => {
    const out = quickSpokenOutput.trim();
    if (!out) return;
    setRawText((prev) => (prev.trim() ? `${prev.trim()}\n${out}` : out));
  };

  return (
    <div className="space-y-6">
      {/* Quick-Convert Utility Card: Khmer Numeric Digits -> Spelled-Out Words */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900">
              <Hash className="w-4 h-4 text-blue-700" />
              Quick-Convert: Khmer Numeric Digits → Spelled-Out Words
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              បម្លែងលេខខ្មែរ (០–៩) លេខឡាតាំង ភាគរយ និងខ្នាតសំឡេង ទៅជាអក្សរខ្មែរសម្រាប់អានដោយស្វ័យប្រវត្តិ
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={autoQuickConvert}
                onChange={(e) => {
                  const next = e.target.checked;
                  setAutoQuickConvert(next);
                  if (!next) {
                    setManualQuickOutput(normalizeKhmerText(quickInput));
                  }
                }}
                className="accent-blue-700"
              />
              <span>Auto-Normalize Live</span>
            </label>

            {!autoQuickConvert ? (
              <button
                type="button"
                onClick={() => setManualQuickOutput(normalizeKhmerText(quickInput))}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full whitespace-nowrap shrink-0"
              >
                <Sparkles className="w-3.5 h-3.5 text-sky-300" />
                Convert Now
              </button>
            ) : null}
          </div>
        </div>

        {/* Preset test snippets */}
        <div className="flex flex-wrap items-center gap-2">
          {[
            { label: "ឆ្នាំ ២០២៦", val: "ឆ្នាំ ២០២៦" },
            {
              label: "ថ្ងៃទី ១៥ ខែ ១២ ឆ្នាំ ២០២៦",
              val: "ថ្ងៃទី ១៥ ខែ ១២ ឆ្នាំ ២០២៦",
            },
            {
              label: "១២,៥០០ រៀល · ១០០%",
              val: "តម្លៃ ១២,៥០០ រៀល បញ្ចុះតម្លៃ ១០០%",
            },
            {
              label: "៤៨ kHz · ៣.៥ GB",
              val: "គុណភាពសំឡេង ៤៨ kHz ទំហំ ៣.៥ GB និង ៦០ fps",
            },
          ].map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => {
                setQuickInput(preset.val);
                if (!autoQuickConvert) {
                  setManualQuickOutput(normalizeKhmerText(preset.val));
                }
              }}
              className="px-3 py-1 text-xs font-medium rounded-full whitespace-nowrap shrink-0"
            >
              {preset.label}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label
              htmlFor="quick-digit-input"
              className="block text-xs font-medium text-slate-600"
            >
              បញ្ចូលលេខខ្មែរ ឬអត្ថបទមានលេខ (Input)
            </label>
            <textarea
              id="quick-digit-input"
              rows={3}
              value={quickInput}
              onChange={(e) => setQuickInput(e.target.value)}
              placeholder="ឧ. ថ្ងៃទី ១៥ ខែ ១២ ឆ្នាំ ២០២៦ ឬ ១២,៥០០ រៀល..."
              className="w-full px-3.5 py-2.5 text-sm leading-relaxed bg-slate-50 border border-slate-200 rounded-lg khmer-prose focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="block text-xs font-medium text-slate-600">
                លទ្ធផលជាពាក្យខ្មែរ (Spelled-Out Khmer Words)
              </span>
              <span className="text-[11px] text-slate-500 tabular-nums">
                {quickTokens.length} {quickTokens.length === 1 ? "digit group" : "digit groups"}
              </span>
            </div>
            <div className="w-full min-h-[84px] px-3.5 py-2.5 text-sm leading-relaxed bg-slate-50 border border-slate-200 rounded-lg text-slate-800 khmer-prose">
              {quickSpokenOutput || "ពាក្យខ្មែរដែលបម្លែងចេញពីលេខនឹងបង្ហាញនៅទីនេះ..."}
            </div>
          </div>
        </div>

        {quickTokens.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {quickTokens.map((tok) => (
              <span
                key={tok.original}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-700 khmer-prose"
              >
                <strong className="font-semibold text-blue-700">
                  {tok.original}
                </strong>
                <span aria-hidden="true">→</span>
                <span>{tok.spoken}</span>
              </span>
            ))}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!quickSpokenOutput.trim()}
              onClick={handleInsertQuickToScript}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-full disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <ArrowDownToLine className="w-3.5 h-3.5 text-emerald-300" />
              Insert into Script Editor
            </button>

            <button
              type="button"
              disabled={!quickSpokenOutput.trim() || loadingChunkIdx === -1}
              onClick={() => handleListenChunk(quickSpokenOutput, -1)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-full disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              {loadingChunkIdx === -1 ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-300" />
              ) : (
                <Volume2 className="w-3.5 h-3.5 text-sky-300" />
              )}
              Listen Spoken Output
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!quickSpokenOutput.trim()}
              onClick={handleCopyQuick}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-full disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              {copiedQuick ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-300" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  Copy Words
                </>
              )}
            </button>

            <button
              type="button"
              disabled={!quickInput}
              onClick={() => {
                setQuickInput("");
                setManualQuickOutput("");
              }}
              className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium rounded-full disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5 text-rose-300" />
              Clear
            </button>
          </div>
        </div>
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Khmer Script Editor & Number Normalizer */}
      <div className="lg:col-span-6 bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
        <div className="p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-slate-900">
              Khmer Script Editor & Normalizer
            </h2>
            <div className="flex items-center gap-1.5">
              {SAMPLE_SCRIPTS.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setRawText(s.text)}
                  className="px-2.5 py-1 text-xs font-medium bg-slate-100 text-slate-700 rounded-md hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
                >
                  {s.label.split(" ")[0]}
                </button>
              ))}
            </div>
          </div>

          <textarea
            rows={7}
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            placeholder="Paste Khmer or English script here..."
            className="w-full px-3.5 py-3 text-sm leading-relaxed bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
            style={{ fontFamily: "var(--font-khmer)" }}
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-slate-500 tabular-nums">
              {rawText.length} characters · {chunks.length} synthesis chunks · ~
              {totalEstSec.toFixed(1)}s est.
            </span>

            <button
              type="button"
              disabled={!hasNormalizationDiff}
              onClick={handleApplyNormalization}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-blue-700 text-white rounded-lg hover:bg-blue-800 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
            >
              <Sparkles className="w-3.5 h-3.5" />
              Convert Digits to Khmer Words
            </button>
          </div>
        </div>

        {/* Live Normalization Preview */}
        <div className="p-5 space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">
              Normalized Spoken Khmer Preview
            </h3>
            <span className="text-xs text-slate-500">
              {hasNormalizationDiff ? "Digits & units detected" : "All spoken words clean"}
            </span>
          </div>
          <p
            className="text-sm leading-relaxed text-slate-700 bg-slate-50 border border-slate-200 rounded-lg p-3.5 min-h-[84px]"
            style={{ fontFamily: "var(--font-khmer)" }}
          >
            {normalizedText || "Enter script text above to preview normalized spoken Khmer."}
          </p>
        </div>

        {/* Voice + Preset Assignment */}
        <div className="p-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1.5">
              Target Apsara Voice
            </label>
            <select
              value={selectedVoiceName}
              onChange={(e) => setSelectedVoiceName(e.target.value)}
              className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg"
            >
              {voices.map((v) => (
                <option key={v.id} value={v.name}>
                  {v.name} ({v.language} · {v.gender})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1.5">
              VoxCPM2 Style Preset
            </label>
            <select
              value={selectedPreset}
              onChange={(e) => setSelectedPreset(e.target.value as PresetKey)}
              className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg"
            >
              {(Object.keys(VOICE_PRESETS) as PresetKey[]).map((key) => (
                <option key={key} value={key}>
                  {VOICE_PRESETS[key].label} ({VOICE_PRESETS[key].khmerLabel})
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* Right: Sentence Chunker & Batch JSON Export */}
      <div className="lg:col-span-6 bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
        <div className="p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Split className="w-4 h-4 text-blue-700" />
              <h2 className="text-base font-semibold text-slate-900">
                Sentence Chunks (max {maxChars} chars)
              </h2>
            </div>

            <div className="flex items-center gap-2">
              <input
                type="range"
                min={80}
                max={260}
                step={10}
                value={maxChars}
                onChange={(e) => setMaxChars(Number(e.target.value))}
                aria-label="Maximum characters per chunk"
                className="w-24 accent-blue-700"
              />
              <span className="text-xs font-mono text-slate-600 tabular-nums w-10 text-right">
                {maxChars}
              </span>
            </div>
          </div>

          <div className="space-y-2 max-h-[300px] overflow-y-auto pr-1">
            {chunks.length === 0 ? (
              <div className="py-8 text-center text-sm text-slate-500">
                No chunks generated yet. Add text in the editor.
              </div>
            ) : (
              chunks.map((chunk, i) => (
                <div
                  key={i}
                  className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2 text-xs text-slate-500 font-mono tabular-nums">
                    <span>line_{String(i + 1).padStart(3, "0")}</span>
                    <div className="flex items-center gap-3">
                      <span>
                        {chunk.length} chars · ~{estimateSpeechDurationSec(chunk).toFixed(1)}s
                      </span>
                      <button
                        type="button"
                        disabled={loadingChunkIdx === i}
                        onClick={() => handleListenChunk(chunk, i)}
                        className="inline-flex items-center gap-1 font-sans text-xs font-medium text-blue-700 hover:text-blue-900 disabled:opacity-50"
                      >
                        {loadingChunkIdx === i ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Volume2 className="w-3 h-3" />
                        )}
                        ស្តាប់
                      </button>
                    </div>
                  </div>
                  <p
                    className="text-sm text-slate-800 leading-relaxed"
                    style={{ fontFamily: "var(--font-khmer)" }}
                  >
                    {chunk}
                  </p>
                </div>
              ))
            )}
          </div>

          {chunkAudioUrl && (
            <KhmerAudioPlayer
              src={chunkAudioUrl}
              title={chunkAudioTitle}
              downloadName="chunk_preview.wav"
              autoPlay
              onError={(msg) => setChunkError(msg)}
            />
          )}

          {chunkError && (
            <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              {chunkError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
            <button
              type="button"
              disabled={chunks.length === 0}
              onClick={() =>
                onExportChunksToStoryboard(chunks, selectedVoiceName, selectedPreset)
              }
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-blue-700 text-white rounded-lg hover:bg-blue-800 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
            >
              Send {chunks.length} Chunks to Video Storyboard
              <ArrowRight className="w-3.5 h-3.5" />
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleCopyBatch}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-100 text-slate-700 rounded-lg hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
              >
                {copiedBatch ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedBatch ? "Copied" : "Copy JSON"}
              </button>
              <button
                type="button"
                onClick={handleDownloadBatchJson}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-slate-200 text-slate-700 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                Download batch_tts.json
              </button>
            </div>
          </div>
        </div>

        <div className="p-5 space-y-2">
          <h3 className="text-sm font-semibold text-slate-900">
            Generated batch_tts.json Preview
          </h3>
          <pre className="p-3.5 bg-slate-950 text-slate-100 rounded-lg text-xs font-mono max-h-[220px] overflow-auto leading-relaxed">
            {batchJsonString}
          </pre>
        </div>
      </div>
      </div>
    </div>
  );
};

