import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  FileText,
  Loader2,
  Mic,
  Sparkles,
  Square,
  Trash2,
  Users,
  Volume2,
  Wand2,
} from "lucide-react";
import type { SpeakerSegment } from "../services/khmerSpeech";
import {
  analyzeWithZeroKeyWhisper,
  type WhisperModelChoice,
  type WhisperSourceLang,
} from "../services/whisperLocalClient";
import {
  classifyGenderFromPitch,
  estimateMedianPitchHz,
} from "../utils/pitchGender";
import type { DiscoveryManifest } from "../utils/ttsClient";
import {
  decodeBlobTo16kMono,
  getWebSpeechRecognitionCtor,
  GOOGLE_VOICE_TYPING_LANGS,
  isWebSpeechSupported,
  mapWebSpeechErrorToKhmer,
  type WebSpeechRecognitionLike,
} from "../utils/webSpeechVoiceTyping";

type LiveSttEngineMode = "hybrid" | "google-voice-typing" | "whisper-mic";

interface CapturedDictationPhrase {
  id: string;
  text: string;
  startSec: number;
  endSec: number;
}

interface GoogleVoiceTypingWhisperBoxProps {
  whisperModel: WhisperModelChoice;
  localServer?: DiscoveryManifest | null;
  hasConnectedDoc: boolean;
  connectedDocTitle?: string;
  isSyncingDoc: boolean;
  onSendToGoogleDocs: (text: string) => void;
  onApplySegments: (
    segments: SpeakerSegment[],
    audioBlob?: Blob | null,
    labelName?: string
  ) => void;
  onSendToApsaraStudio: (text: string) => void;
}

function formatTimer(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function toKhmerDigits(n: number): string {
  const digits = ["០", "១", "២", "៣", "៤", "៥", "៦", "៧", "៨", "៩"];
  return String(n)
    .split("")
    .map((ch) => {
      const code = ch.charCodeAt(0) - 48;
      return code >= 0 && code <= 9 ? digits[code] : ch;
    })
    .join("");
}

export const GoogleVoiceTypingWhisperBox: React.FC<
  GoogleVoiceTypingWhisperBoxProps
> = ({
  whisperModel,
  localServer,
  hasConnectedDoc,
  connectedDocTitle,
  isSyncingDoc,
  onSendToGoogleDocs,
  onApplySegments,
  onSendToApsaraStudio,
}) => {
  const webSpeechAvailable = useMemo(() => isWebSpeechSupported(), []);
  const [liveMode, setLiveMode] = useState<LiveSttEngineMode>(() =>
    isWebSpeechSupported() ? "hybrid" : "whisper-mic"
  );
  const [langCode, setLangCode] = useState<string>("km-KH");
  const [isListening, setIsListening] = useState(false);
  const [isWhisperProcessing, setIsWhisperProcessing] = useState(false);
  const [whisperProgressMsg, setWhisperProgressMsg] = useState<string | null>(
    null
  );
  const [elapsedSec, setElapsedSec] = useState(0);
  const [finalTranscript, setFinalTranscript] = useState("");
  const [interimTranscript, setInterimTranscript] = useState("");
  const [whisperPreviewText, setWhisperPreviewText] = useState("");
  const [capturedPhrases, setCapturedPhrases] = useState<
    CapturedDictationPhrase[]
  >([]);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const recognitionRef = useRef<WebSpeechRecognitionLike | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const keepRestartingRef = useRef(false);
  const sessionStartMsRef = useRef<number>(0);
  const lastPhraseEndSecRef = useRef<number>(0);
  const activeModeRef = useRef<LiveSttEngineMode>(liveMode);
  const activeLangRef = useRef<string>(langCode);

  useEffect(() => {
    activeLangRef.current = langCode;
  }, [langCode]);

  useEffect(() => {
    if (!isListening) return;
    const id = window.setInterval(() => {
      setElapsedSec(
        Math.max(0, Math.floor((Date.now() - sessionStartMsRef.current) / 1000))
      );
    }, 300);
    return () => window.clearInterval(id);
  }, [isListening]);

  const stopHardwareStreams = useCallback(() => {
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      keepRestartingRef.current = false;
      try {
        recognitionRef.current?.abort();
      } catch {
        // ignore
      }
      try {
        if (
          mediaRecorderRef.current &&
          mediaRecorderRef.current.state !== "inactive"
        ) {
          mediaRecorderRef.current.stop();
        }
      } catch {
        // ignore
      }
      stopHardwareStreams();
    };
  }, [stopHardwareStreams]);

  const selectedLangMeta = useMemo(
    () =>
      GOOGLE_VOICE_TYPING_LANGS.find((l) => l.code === langCode) ??
      GOOGLE_VOICE_TYPING_LANGS[0],
    [langCode]
  );

  const runWhisperOnBlob = useCallback(
    async (
      blob: Blob,
      modeWhenRecorded: LiveSttEngineMode,
      applyIntoTranscript: boolean
    ) => {
      if (!blob || blob.size < 128) return;
      setIsWhisperProcessing(true);
      setWhisperProgressMsg("កំពុងដំណើរការ OpenAI Whisper (គ្មាន API Key)...");
      setLiveError(null);
      try {
        const samples = await decodeBlobTo16kMono(blob);
        const srcLang = selectedLangMeta.shortCode as WhisperSourceLang;
        const result = await analyzeWithZeroKeyWhisper({
          audioSamples: samples,
          wavBlob: blob,
          sampleRate: 16000,
          languageMode: srcLang === "km" ? "km" : "translate-km",
          sourceLang: srcLang,
          translateToTarget: srcLang !== "km",
          targetLang: "km",
          modelChoice: whisperModel,
          localServer,
          onProgress: (msg) => setWhisperProgressMsg(msg),
        });

        const whisperJoined = result.segments
          .map((s) => s.translations?.km?.trim() || s.text.trim())
          .filter(Boolean)
          .join("\n")
          .trim();

        if (whisperJoined) {
          setWhisperPreviewText(whisperJoined);
          if (applyIntoTranscript || modeWhenRecorded === "whisper-mic") {
            setFinalTranscript((prev) =>
              prev.trim() ? `${prev.trim()}\n${whisperJoined}` : whisperJoined
            );
            setCapturedPhrases(
              result.segments.map((seg, i) => ({
                id: `wh_live_${Date.now()}_${i}`,
                text: seg.translations?.km?.trim() || seg.text.trim(),
                startSec: seg.startSec,
                endSec: seg.endSec,
              }))
            );
          }
        } else if (applyIntoTranscript || modeWhenRecorded === "whisper-mic") {
          setLiveError(
            "Whisper មិនទាន់ចាប់បានសំឡេងនិយាយច្បាស់ទេ — សូមសាកល្បងនិយាយឱ្យជិតមីក្រូហ្វូន។"
          );
        }
      } catch (err) {
        setLiveError(
          err instanceof Error
            ? err.message
            : "មិនអាចបម្លែងសំឡេងជាមួយ Whisper បានទេ។"
        );
      } finally {
        setIsWhisperProcessing(false);
        setWhisperProgressMsg(null);
      }
    },
    [localServer, selectedLangMeta.shortCode, whisperModel]
  );

  const stopVoiceTyping = useCallback(() => {
    keepRestartingRef.current = false;
    setIsListening(false);
    setInterimTranscript("");

    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
    }

    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== "inactive"
    ) {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        stopHardwareStreams();
      }
    } else {
      stopHardwareStreams();
    }
  }, [stopHardwareStreams]);

  const startVoiceTyping = useCallback(async () => {
    setLiveError(null);

    let effectiveMode = liveMode;
    if (
      (effectiveMode === "hybrid" ||
        effectiveMode === "google-voice-typing") &&
      !webSpeechAvailable
    ) {
      effectiveMode = "whisper-mic";
      setLiveMode("whisper-mic");
    }

    activeModeRef.current = effectiveMode;
    sessionStartMsRef.current = Date.now();
    lastPhraseEndSecRef.current = 0;
    setElapsedSec(0);
    setInterimTranscript("");

    const needMediaRecorder =
      effectiveMode === "hybrid" || effectiveMode === "whisper-mic";

    if (needMediaRecorder) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        mediaStreamRef.current = stream;
        const recorder = new MediaRecorder(stream);
        recordedChunksRef.current = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data.size > 0) recordedChunksRef.current.push(ev.data);
        };
        recorder.onstop = () => {
          stopHardwareStreams();
          const blob = new Blob(recordedChunksRef.current, {
            type: recorder.mimeType || "audio/webm",
          });
          if (blob.size >= 128) {
            setRecordedBlob(blob);
            if (activeModeRef.current === "whisper-mic") {
              void runWhisperOnBlob(blob, "whisper-mic", true);
            }
          }
        };
        mediaRecorderRef.current = recorder;
        recorder.start(500);
      } catch (err) {
        setLiveError(
          err instanceof Error
            ? `មិនអាចបើកមីក្រូហ្វូនបានទេ៖ ${err.message}`
            : "សូមអនុញ្ញាតសិទ្ធិមីក្រូហ្វូនជាមុនសិន។"
        );
        return;
      }
    }

    if (
      effectiveMode === "google-voice-typing" ||
      effectiveMode === "hybrid"
    ) {
      const Ctor = getWebSpeechRecognitionCtor();
      if (!Ctor) {
        setLiveError(
          "Browser នេះមិនគាំទ្រ Google Docs Voice Typing ទេ — កំពុងប្រើ OpenAI Whisper ជំនួស។"
        );
        activeModeRef.current = "whisper-mic";
        setIsListening(true);
        return;
      }

      keepRestartingRef.current = true;
      const launchRecognition = () => {
        if (!keepRestartingRef.current) return;
        const rec = new Ctor();
        rec.continuous = true;
        rec.interimResults = true;
        rec.lang = activeLangRef.current;

        rec.onresult = (event) => {
          let nextInterim = "";
          const newFinals: string[] = [];
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const res = event.results[i];
            const chunk = res[0]?.transcript?.trim() ?? "";
            if (!chunk) continue;
            if (res.isFinal) {
              newFinals.push(chunk);
            } else {
              nextInterim = nextInterim ? `${nextInterim} ${chunk}` : chunk;
            }
          }

          setInterimTranscript(nextInterim);

          if (newFinals.length > 0) {
            const phraseText = newFinals.join(" ").trim();
            const nowSec = Number(
              ((Date.now() - sessionStartMsRef.current) / 1000).toFixed(2)
            );
            const startSec = Number(
              Math.min(
                nowSec,
                Math.max(0, lastPhraseEndSecRef.current)
              ).toFixed(2)
            );
            const endSec = Number(Math.max(startSec + 0.5, nowSec).toFixed(2));
            lastPhraseEndSecRef.current = endSec;

            setCapturedPhrases((prev) => [
              ...prev,
              {
                id: `gvt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                text: phraseText,
                startSec,
                endSec,
              },
            ]);
            setFinalTranscript((prev) =>
              prev.trim() ? `${prev.trim()}\n${phraseText}` : phraseText
            );
          }
        };

        rec.onerror = (ev) => {
          const msg = mapWebSpeechErrorToKhmer(ev.error);
          if (ev.error === "not-allowed" || ev.error === "service-not-allowed" || ev.error === "audio-capture") {
            keepRestartingRef.current = false;
            setLiveError(msg);
            stopVoiceTyping();
            return;
          }
          if (ev.error === "network" && activeModeRef.current === "hybrid") {
            keepRestartingRef.current = false;
            setLiveError(
              "Google Voice Typing មិនអាចតភ្ជាប់បាន — បន្តថតសំឡេងដើម្បីប្រើ OpenAI Whisper (គ្មាន API Key) ពេលចុចឈប់។"
            );
            activeModeRef.current = "whisper-mic";
            return;
          }
          if (msg && ev.error !== "no-speech") {
            setLiveError(msg);
          }
        };

        rec.onend = () => {
          if (keepRestartingRef.current) {
            window.setTimeout(() => {
              if (keepRestartingRef.current) {
                try {
                  launchRecognition();
                } catch {
                  // ignore restart glitch
                }
              }
            }, 150);
          }
        };

        recognitionRef.current = rec;
        rec.start();
      };

      try {
        launchRecognition();
      } catch (err) {
        setLiveError(
          err instanceof Error
            ? err.message
            : "មិនអាចចាប់ផ្តើម Google Voice Typing បានទេ។"
        );
        stopVoiceTyping();
        return;
      }
    }

    setIsListening(true);
  }, [
    liveMode,
    runWhisperOnBlob,
    stopHardwareStreams,
    stopVoiceTyping,
    webSpeechAvailable,
  ]);

  const handleApplyToSpeakerTable = useCallback(async () => {
    const cleanText = finalTranscript.trim();
    if (!cleanText) return;

    let decodedSamples: Float32Array | null = null;
    if (recordedBlob && recordedBlob.size >= 128) {
      try {
        decodedSamples = await decodeBlobTo16kMono(recordedBlob);
      } catch {
        decodedSamples = null;
      }
    }

    const lines =
      capturedPhrases.length > 0 &&
      capturedPhrases.map((p) => p.text).join("\n").trim() === cleanText
        ? capturedPhrases
        : cleanText
            .split(/\n+/)
            .map((l) => l.trim())
            .filter(Boolean)
            .map((line, i) => ({
              id: `vt_line_${Date.now()}_${i}`,
              text: line,
              startSec: i * 3,
              endSec: i * 3 + 2.8,
            }));

    const segments: SpeakerSegment[] = lines.map((phrase, idx) => {
      let pitchHz: number | null = null;
      if (decodedSamples && decodedSamples.length > 0) {
        const sIdx = Math.max(
          0,
          Math.min(
            decodedSamples.length - 1,
            Math.floor(phrase.startSec * 16000)
          )
        );
        const eIdx = Math.max(
          sIdx,
          Math.min(decodedSamples.length, Math.ceil(phrase.endSec * 16000))
        );
        if (eIdx - sIdx >= 16000 * 0.12) {
          pitchHz = estimateMedianPitchHz(
            decodedSamples.subarray(sIdx, eIdx),
            16000
          );
        } else if (idx === 0) {
          pitchHz = estimateMedianPitchHz(decodedSamples, 16000);
        }
      }
      const gender = classifyGenderFromPitch(pitchHz);
      const speakerLabel =
        gender === "male"
          ? `តួអង្គប្រុស ${toKhmerDigits(1)}`
          : gender === "female"
          ? `តួអង្គស្រី ${toKhmerDigits(1)}`
          : `តួអង្គ ${toKhmerDigits(1)}`;

      return {
        id: phrase.id,
        speakerId: "S1",
        speakerLabel,
        gender,
        startSec: phrase.startSec,
        endSec: phrase.endSec,
        text: phrase.text,
      };
    });

    onApplySegments(
      segments,
      recordedBlob,
      `Google Voice Typing (${selectedLangMeta.code})`
    );
  }, [
    capturedPhrases,
    finalTranscript,
    onApplySegments,
    recordedBlob,
    selectedLangMeta.code,
  ]);

  const handleCopy = async () => {
    if (!finalTranscript.trim()) return;
    await navigator.clipboard.writeText(finalTranscript.trim());
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const handleClear = () => {
    setFinalTranscript("");
    setInterimTranscript("");
    setWhisperPreviewText("");
    setCapturedPhrases([]);
    setRecordedBlob(null);
    setLiveError(null);
  };

  return (
    <section className="rounded-xl border border-slate-200 bg-white px-5 py-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <Mic className="h-4 w-4 text-blue-700" />
            STT Google Docs Voice Typing + Whisper (គ្មាន API Key)
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            និយាយផ្ទាល់តាមមីក្រូហ្វូនដោយឥតគិតថ្លៃ និងគ្មាន API Key — គាំទ្រទាំង Google Voice Typing (km-KH) និង OpenAI Whisper ក្នុង Browser
          </p>
        </div>

        <div className="flex items-center gap-2">
          {isListening ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-700 tabular-nums">
              <span className="h-2 w-2 rounded-full bg-rose-600 animate-pulse" />
              កំពុងស្តាប់ {formatTimer(elapsedSec)}
            </span>
          ) : null}
        </div>
      </div>

      {/* Mode + Language + Primary Mic Button */}
      <div className="flex flex-wrap items-center gap-2.5">
        <select
          aria-label="ជ្រើសរើសម៉ាស៊ីន Voice Typing"
          value={liveMode}
          disabled={isListening || isWhisperProcessing}
          onChange={(e) => setLiveMode(e.target.value as LiveSttEngineMode)}
          className="h-9 rounded-full border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 focus:border-blue-600 focus:outline-none disabled:opacity-50"
        >
          {webSpeechAvailable ? (
            <>
              <option value="hybrid">
                Google Voice Typing + Whisper (គ្មាន API Key)
              </option>
              <option value="google-voice-typing">
                Google Docs Voice Typing ផ្ទាល់ (គ្មាន API Key)
              </option>
            </>
          ) : null}
          <option value="whisper-mic">
            OpenAI Whisper មីក្រូហ្វូន (គ្មាន API Key)
          </option>
        </select>

        <select
          aria-label="ជ្រើសរើសភាសា Voice Typing"
          value={langCode}
          disabled={isListening || isWhisperProcessing}
          onChange={(e) => setLangCode(e.target.value)}
          className="h-9 rounded-full border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 focus:border-blue-600 focus:outline-none disabled:opacity-50"
        >
          {GOOGLE_VOICE_TYPING_LANGS.map((l) => (
            <option key={l.code} value={l.code}>
              {l.labelKh}
            </option>
          ))}
        </select>

        <button
          type="button"
          disabled={isWhisperProcessing}
          onClick={() => {
            if (isListening) {
              stopVoiceTyping();
            } else {
              void startVoiceTyping();
            }
          }}
          className="inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-xs font-semibold disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          {isListening ? (
            <>
              <Square className="h-3.5 w-3.5 text-rose-300" />
              ឈប់ស្តាប់ ({formatTimer(elapsedSec)})
            </>
          ) : (
            <>
              <Mic className="h-3.5 w-3.5 text-sky-300" />
              ចាប់ផ្តើម Voice Typing
            </>
          )}
        </button>

        {recordedBlob && !isListening ? (
          <button
            type="button"
            disabled={isWhisperProcessing}
            onClick={() =>
              void runWhisperOnBlob(
                recordedBlob,
                liveMode,
                liveMode === "whisper-mic" || !finalTranscript.trim()
              )
            }
            className="inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-xs font-medium disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {isWhisperProcessing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-300" />
            ) : (
              <Wand2 className="h-3.5 w-3.5 text-emerald-300" />
            )}
            {isWhisperProcessing
              ? "កំពុងដំណើរការ Whisper..."
              : "ផ្ទៀងផ្ទាត់ដោយ Whisper"}
          </button>
        ) : null}
      </div>

      {isWhisperProcessing && whisperProgressMsg ? (
        <div className="flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3.5 py-2 text-xs font-medium text-blue-900">
          <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
          <span>{whisperProgressMsg}</span>
        </div>
      ) : null}

      {liveError ? (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs text-amber-800">
          {liveError}
        </div>
      ) : null}

      {/* Live Interim Speech Indicator */}
      {interimTranscript ? (
        <div className="rounded-lg border border-dashed border-blue-300 bg-blue-50/60 px-3.5 py-2 text-xs text-blue-900 khmer-prose">
          <span className="font-semibold">កំពុងស្តាប់៖ </span>
          {interimTranscript}
        </div>
      ) : null}

      {/* Editable Dictation Textarea */}
      <div className="space-y-2">
        <textarea
          rows={4}
          value={finalTranscript}
          onChange={(e) => setFinalTranscript(e.target.value)}
          placeholder="ចុច «ចាប់ផ្តើម Voice Typing» រួចនិយាយជាភាសាខ្មែរ ឬភាសាផ្សេងៗ — អត្ថបទនឹងវាយចេញដោយស្វ័យប្រវត្តិនៅទីនេះ (គ្មាន API Key)..."
          className="w-full rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm leading-relaxed text-slate-900 khmer-prose focus:border-blue-600 focus:outline-none"
        />

        {whisperPreviewText && whisperPreviewText !== finalTranscript.trim() ? (
          <div className="rounded-lg border border-slate-200 bg-slate-50/80 px-3.5 py-2.5 text-xs text-slate-700 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 font-semibold text-slate-800">
                <Sparkles className="h-3.5 w-3.5 text-emerald-700" />
                លទ្ធផលបន្ថែមពី OpenAI Whisper (គ្មាន API Key)៖
              </span>
              <button
                type="button"
                onClick={() => setFinalTranscript(whisperPreviewText)}
                className="px-2.5 py-1 text-[11px] font-medium whitespace-nowrap"
              >
                ប្រើអត្ថបទ Whisper នេះ
              </button>
            </div>
            <p className="khmer-prose leading-relaxed">{whisperPreviewText}</p>
          </div>
        ) : null}
      </div>

      {/* Output & Google Docs Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!finalTranscript.trim() || isSyncingDoc}
            onClick={() => onSendToGoogleDocs(finalTranscript.trim())}
            title={
              hasConnectedDoc && connectedDocTitle
                ? `បញ្ជូនទៅ Google Doc "${connectedDocTitle}"`
                : "ភ្ជាប់ Google Docs ដើម្បីបញ្ជូនអត្ថបទ"
            }
            className="inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <FileText className="h-3.5 w-3.5 text-sky-300" />
            បញ្ជូនទៅ Google Docs
          </button>

          <button
            type="button"
            disabled={!finalTranscript.trim()}
            onClick={() => void handleApplyToSpeakerTable()}
            className="inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-xs font-medium disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Users className="h-3.5 w-3.5 text-emerald-300" />
            បញ្ចូលទៅតារាងតួអង្គ / .SRT
          </button>

          <button
            type="button"
            disabled={!finalTranscript.trim()}
            onClick={() => onSendToApsaraStudio(finalTranscript.trim())}
            className="inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-xs font-medium disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Volume2 className="h-3.5 w-3.5 text-amber-300" />
            បញ្ជូនទៅ ApsaraVox 23
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!finalTranscript.trim()}
            onClick={handleCopy}
            className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-300" />
                បានចម្លង
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                ចម្លង
              </>
            )}
          </button>

          <button
            type="button"
            disabled={!finalTranscript && !recordedBlob && !whisperPreviewText}
            onClick={handleClear}
            className="inline-flex h-8 items-center gap-1 rounded-full px-3 text-xs font-medium disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Trash2 className="h-3.5 w-3.5 text-rose-300" />
            សម្អាត
          </button>
        </div>
      </div>
    </section>
  );
};
