import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { User } from "firebase/auth";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FilePlus2,
  FileText,
  Film,
  Languages,
  Link2,
  Loader2,
  LogOut,
  Pause,
  Play,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  Split,
  Trash2,
  Upload,
  Users,
  Volume2,
} from "lucide-react";
import {
  APSARA_VOICES,
  VOICE_PRESETS,
  type ApsaraVoice,
  type PresetKey,
} from "../data/unifiedCatalog";
import {
  clearCachedToken,
  getAccessToken,
  googleSignIn,
  initAuth,
  logout,
} from "../services/googleAuth";
import {
  appendTextToGoogleDoc,
  createGoogleDoc,
  type DriveDocItem,
  extractDocIdFromInput,
  getGoogleDoc,
  GoogleApiAuthError,
  GoogleApiDisabledError,
  listRecentGoogleDocs,
  type LoadedGoogleDoc,
  replaceGoogleDocContent,
} from "../services/googleDocs";
import {
  analyzeSpeakersInAudioBlob,
  analyzeSpeakersInMediaFile,
  formatDiarizedScript,
  formatDiarizedSrt,
  formatTimestampSec,
  getTranslationLangLabelKh,
  type SpeakerSegment,
  type SpeechLanguageMode,
  TARGET_TRANSLATION_LANGUAGES,
  type TargetTranslationLang,
  type VoiceTypingEngineMode,
  type WhisperModelChoice,
  type WhisperSourceLang,
} from "../services/khmerSpeech";
import {
  isLocalWhisperAvailable,
  prewarmBrowserWhisper,
  resolveWhisperConnection,
  WHISPER_MODEL_OPTIONS,
  WHISPER_SOURCE_LANGUAGES,
} from "../services/whisperLocalClient";
import { normalizeKhmerText } from "../utils/khmerUtils";
import {
  checkVoxCpm2KhmerServer,
  synthesizeVoxCpm2KhmerOnly,
  type DiscoveryManifest,
} from "../utils/ttsClient";
import { ConfirmDialog } from "./ConfirmDialog";
import { GoogleSignInButton } from "./GoogleSignInButton";
import { GoogleVoiceTypingWhisperBox } from "./GoogleVoiceTypingWhisperBox";
import { KhmerAudioPlayer } from "./KhmerAudioPlayer";

interface PendingConfirmAction {
  type: "append-doc" | "replace-doc";
  title: string;
  description: string;
  previewText: string;
  confirmLabel: string;
  tone: "primary" | "danger";
  payload: string;
}

interface ApsaraGeneratedClip {
  id: string;
  voiceName: string;
  presetLabel: string;
  text: string;
  url: string;
  downloadName: string;
  durationSec?: number;
  createdAt: string;
}

interface KhmerVoiceTypingViewProps {
  voices?: ApsaraVoice[];
  localServer?: DiscoveryManifest | null;
  onSendToTts: (text: string) => void;
  onSendToScriptNormalizer: (text: string) => void;
  onExportSpeakersToStoryboard: (
    segments: SpeakerSegment[],
    langView: string
  ) => void;
}

function formatIsoDate(iso?: string): string {
  if (!iso) return "—";
  try {
    return new Intl.DateTimeFormat("km-KH", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}

export const KhmerVoiceTypingView: React.FC<KhmerVoiceTypingViewProps> = ({
  voices = APSARA_VOICES,
  localServer,
  onSendToTts,
  onSendToScriptNormalizer,
  onExportSpeakersToStoryboard,
}) => {
  const [engineMode, setEngineMode] =
    useState<VoiceTypingEngineMode>("google-voice-whisper");
  const [whisperModel, setWhisperModel] =
    useState<WhisperModelChoice>("auto");
  const [whisperSourceLang, setWhisperSourceLang] =
    useState<WhisperSourceLang>("auto");
  const [languageMode, setLanguageMode] =
    useState<SpeechLanguageMode>("translate-km");
  const [targetLang, setTargetLang] = useState<TargetTranslationLang>("km");
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [isAnalyzingSpeakers, setIsAnalyzingSpeakers] = useState(false);
  const [speakerProgress, setSpeakerProgress] = useState<string | null>(null);
  const [speakerProgressPct, setSpeakerProgressPct] = useState<number>(0);
  const [speakerSegments, setSpeakerSegments] = useState<SpeakerSegment[]>([]);
  const [speakerFilter, setSpeakerFilter] = useState<"all" | "male" | "female">(
    "all"
  );
  const [speakerLangView, setSpeakerLangView] = useState<string>("all");
  const [lastMediaSource, setLastMediaSource] = useState<{
    blob: Blob;
    name: string;
  } | null>(null);
  const [mediaPreviewUrl, setMediaPreviewUrl] = useState<string | null>(null);
  const [activePlayingSegId, setActivePlayingSegId] = useState<string | null>(
    null
  );
  const [copiedDiarized, setCopiedDiarized] = useState(false);

  // ApsaraVox 23 Translated Voice Studio state
  const [apsaraVoiceName, setApsaraVoiceName] = useState<string>(
    () => voices[0]?.name || "Sophon"
  );
  const [apsaraPreset, setApsaraPreset] = useState<PresetKey>("storyteller");
  const [apsaraText, setApsaraText] = useState<string>("");
  const [apsaraAutoGender, setApsaraAutoGender] = useState<boolean>(true);
  const [apsaraAutoNormalize, setApsaraAutoNormalize] = useState<boolean>(true);
  const [isSynthesizingApsara, setIsSynthesizingApsara] = useState(false);
  const [apsaraSynthProgress, setApsaraSynthProgress] = useState<string | null>(
    null
  );
  const [apsaraError, setApsaraError] = useState<string | null>(null);
  const [apsaraClips, setApsaraClips] = useState<ApsaraGeneratedClip[]>([]);
  const [activeApsaraClipId, setActiveApsaraClipId] = useState<string | null>(
    null
  );
  const [voxcpmServerUrl, setVoxcpmServerUrl] = useState<string>(() => {
    try {
      return (
        window.localStorage.getItem("apsaravox-voxcpm2-url") ||
        localServer?.baseUrl ||
        "http://127.0.0.1:8765"
      );
    } catch {
      return localServer?.baseUrl || "http://127.0.0.1:8765";
    }
  });
  const [voxcpmCloneMode, setVoxcpmCloneMode] = useState<
    "continuation" | "zeroshot" | "style_only"
  >("continuation");
  const [voxcpmStatus, setVoxcpmStatus] = useState<{
    checking: boolean;
    online: boolean;
    modelLabel: string;
  }>({
    checking: false,
    online: Boolean(localServer),
    modelLabel: "ravuthz/VoxCPM2-khmer",
  });

  // Google OAuth + Docs & Drive state
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [needsAuth, setNeedsAuth] = useState(true);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [recentDocs, setRecentDocs] = useState<DriveDocItem[]>([]);
  const [docsLoading, setDocsLoading] = useState(false);
  const [docSearchQuery, setDocSearchQuery] = useState("");
  const [connectedDoc, setConnectedDoc] = useState<LoadedGoogleDoc | null>(
    null
  );
  const [newDocTitle, setNewDocTitle] = useState("");
  const [docUrlInput, setDocUrlInput] = useState("");
  const [isSyncingDoc, setIsSyncingDoc] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [docsActivationInfo, setDocsActivationInfo] = useState<{
    url: string;
    apiName: string;
  } | null>(null);
  const [confirmState, setConfirmState] =
    useState<PendingConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const speakerFileInputRef = useRef<HTMLInputElement | null>(null);
  const translateSpeakerFileInputRef = useRef<HTMLInputElement | null>(null);
  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const segmentStopTimeRef = useRef<number | null>(null);
  const docsPanelRef = useRef<HTMLElement | null>(null);
  const newDocInputRef = useRef<HTMLInputElement | null>(null);
  const apsaraStudioRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      if (mediaPreviewUrl && mediaPreviewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(mediaPreviewUrl);
      }
    };
  }, [mediaPreviewUrl]);

  useEffect(() => {
    return () => {
      apsaraClips.forEach((c) => {
        if (c.url.startsWith("blob:")) {
          URL.revokeObjectURL(c.url);
        }
      });
    };
    // cleanup only on unmount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!statusNotice) return;
    const t = window.setTimeout(() => setStatusNotice(null), 4000);
    return () => clearTimeout(t);
  }, [statusNotice]);

  useEffect(() => {
    if (localServer?.baseUrl) {
      setVoxcpmServerUrl((prev) => prev || localServer.baseUrl);
    }
  }, [localServer?.baseUrl]);

  const handleCheckVoxCpm2Connection = useCallback(
    async (overrideUrl?: string) => {
      const targetUrl =
        (overrideUrl ?? voxcpmServerUrl).trim().replace(/\/+$/, "") ||
        "http://127.0.0.1:8765";
      try {
        window.localStorage.setItem("apsaravox-voxcpm2-url", targetUrl);
      } catch {
        // ignore storage errors
      }
      setVoxcpmStatus((prev) => ({ ...prev, checking: true }));
      const result = await checkVoxCpm2KhmerServer(targetUrl);
      setVoxcpmStatus({
        checking: false,
        online: result.online,
        modelLabel: result.modelLabel,
      });
      return result;
    },
    [voxcpmServerUrl]
  );

  useEffect(() => {
    let active = true;
    const runProbe = async () => {
      const result = await checkVoxCpm2KhmerServer(voxcpmServerUrl);
      if (!active) return;
      setVoxcpmStatus({
        checking: false,
        online: result.online,
        modelLabel: result.modelLabel,
      });
    };
    void runProbe();
    return () => {
      active = false;
    };
  }, [voxcpmServerUrl]);

  useEffect(() => {
    if (!isAnalyzingSpeakers) return;
    const id = window.setInterval(() => {
      setSpeakerProgressPct((prev) => {
        if (prev >= 92) return prev;
        return prev + 1;
      });
    }, 650);
    return () => window.clearInterval(id);
  }, [isAnalyzingSpeakers]);

  const clearDocsError = useCallback(() => {
    setDocsError(null);
    setDocsActivationInfo(null);
  }, []);

  const applyDocsError = useCallback((err: unknown, fallbackMsg: string) => {
    if (err instanceof GoogleApiAuthError) {
      clearCachedToken();
      setNeedsAuth(true);
      setDocsActivationInfo(null);
      setDocsError(err.message);
      return;
    }
    if (err instanceof GoogleApiDisabledError) {
      setDocsActivationInfo(
        err.activationUrl
          ? { url: err.activationUrl, apiName: err.apiName }
          : null
      );
      setDocsError(err.message);
      return;
    }
    setDocsActivationInfo(null);
    setDocsError(err instanceof Error ? err.message : fallbackMsg);
  }, []);

  const refreshRecentDocs = useCallback(
    async (tokenOverride?: string) => {
      const token = tokenOverride ?? getAccessToken();
      if (!token) {
        setNeedsAuth(true);
        return;
      }
      setDocsLoading(true);
      clearDocsError();
      try {
        const files = await listRecentGoogleDocs(token);
        setRecentDocs(files);
      } catch (err) {
        applyDocsError(
          err,
          "មិនអាចទាញបញ្ជី Google Docs ពី Google Drive បានទេ។"
        );
      } finally {
        setDocsLoading(false);
      }
    },
    [applyDocsError, clearDocsError]
  );

  useEffect(() => {
    const unsubscribe = initAuth(
      (authedUser, token) => {
        setUser(authedUser);
        setNeedsAuth(false);
        setIsCheckingAuth(false);
        void refreshRecentDocs(token);
      },
      (maybeUser) => {
        setUser(maybeUser);
        setNeedsAuth(true);
        setIsCheckingAuth(false);
      }
    );
    return () => unsubscribe();
  }, [refreshRecentDocs]);

  const handleGoogleLogin = async () => {
    setIsLoggingIn(true);
    clearDocsError();
    try {
      const result = await googleSignIn();
      setUser(result.user);
      setNeedsAuth(false);
      setStatusNotice("បានភ្ជាប់គណនី Google Docs និង Google Drive ដោយជោគជ័យ។");
      await refreshRecentDocs(result.accessToken);
    } catch (err) {
      applyDocsError(
        err,
        "ការចុះឈ្មោះចូល Google មិនបានជោគជ័យទេ។ សូមអនុញ្ញាត pop-up រួចសាកល្បងម្តងទៀត។"
      );
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleGoogleLogout = async () => {
    await logout();
    setUser(null);
    setNeedsAuth(true);
    setConnectedDoc(null);
    setRecentDocs([]);
    setLastSyncedAt(null);
    clearDocsError();
    setStatusNotice("បានចាកចេញពីគណនី Google រួចរាល់។");
  };

  const attachMediaPreview = useCallback((blob: Blob, name: string) => {
    setLastMediaSource({ blob, name });
    setMediaPreviewUrl((prev) => {
      if (prev && prev.startsWith("blob:")) URL.revokeObjectURL(prev);
      return URL.createObjectURL(blob);
    });
  }, []);

  const targetLangLabel = useMemo(
    () => getTranslationLangLabelKh(targetLang),
    [targetLang]
  );

  const resolvedWhisper = useMemo(
    () => resolveWhisperConnection(whisperModel, localServer),
    [whisperModel, localServer]
  );

  const activeAutoEngineLabel = useMemo(() => {
    const wantsKhmerOrAuto =
      languageMode === "km" ||
      languageMode === "auto" ||
      whisperSourceLang === "km" ||
      whisperSourceLang === "auto";
    if (
      (engineMode === "whisper-auto" ||
        engineMode === "google-voice-whisper") &&
      whisperModel === "auto" &&
      !isLocalWhisperAvailable(localServer) &&
      wantsKhmerOrAuto
    ) {
      return engineMode === "google-voice-whisper"
        ? "Google Voice Typing + Gemini/Whisper (គ្មាន API Key)"
        : "Gemini AI (ខ្មែរ / រកភាសាស្វ័យប្រវត្តិ)";
    }
    return resolvedWhisper.labelKh;
  }, [
    engineMode,
    languageMode,
    localServer,
    resolvedWhisper.labelKh,
    whisperModel,
    whisperSourceLang,
  ]);

  const runSpeakerAnalysisOnSource = useCallback(
    async (
      sourceBlob: Blob,
      labelName: string,
      translateOverride = false,
      targetLangOverride?: TargetTranslationLang
    ) => {
      const resolvedTarget = targetLangOverride ?? targetLang;
      const resolvedTargetLabel = getTranslationLangLabelKh(resolvedTarget);
      const shouldTranslate =
        translateOverride || languageMode === "translate-km";
      const effectiveMode: SpeechLanguageMode = shouldTranslate
        ? "translate-km"
        : languageMode;

      setSpeechError(null);
      setIsAnalyzingSpeakers(true);
      setSpeakerProgressPct(6);
      setSpeakerProgress(
        shouldTranslate
          ? `កំពុងវិភាគតួអង្គ និងបកប្រែសំឡេងដើម → ${resolvedTargetLabel}...`
          : "កំពុងវិភាគសំឡេង ប្រុស / ស្រី..."
      );
      try {
        const handlePercent = (pct: number) => {
          const safe = Math.max(0, Math.min(100, Math.round(pct)));
          setSpeakerProgressPct((prev) => Math.max(prev, safe));
        };
        const analysisOptions = {
          engineMode,
          whisperModel,
          sourceLang: whisperSourceLang,
          localServer,
          onProgressPercent: handlePercent,
        };
        const segs =
          sourceBlob instanceof File
            ? await analyzeSpeakersInMediaFile(
                sourceBlob,
                effectiveMode,
                (stage) => setSpeakerProgress(stage),
                shouldTranslate,
                resolvedTarget,
                analysisOptions
              )
            : await analyzeSpeakersInAudioBlob(
                sourceBlob,
                effectiveMode,
                0,
                shouldTranslate,
                resolvedTarget,
                {
                  ...analysisOptions,
                  onProgress: (stage) => setSpeakerProgress(stage),
                }
              );

        setSpeakerProgressPct(100);
        setSpeakerFilter("all");

        if (
          shouldTranslate &&
          segs.some((s) => Boolean(s.translations?.[resolvedTarget]?.trim()))
        ) {
          setSpeakerLangView("all");
          setStatusNotice(
            `បានបកប្រែសំឡេងដើម (${segs.length} ឃ្លា) ពី "${labelName}" ទៅជាភាសា${resolvedTargetLabel}រួចរាល់។`
          );
        } else {
          setStatusNotice(
            `បានវិភាគឃ្លា ${segs.length} តួអង្គពី "${labelName}" រួចរាល់។`
          );
        }
        setSpeakerSegments(segs);
        const extractedVoiceText = segs
          .map(
            (s) =>
              s.translations?.[resolvedTarget]?.trim() ||
              Object.values(s.translations ?? {}).find((v) => v?.trim())?.trim() ||
              s.text.trim()
          )
          .filter(Boolean)
          .join("\n");
        if (extractedVoiceText) {
          setApsaraText(extractedVoiceText);
        }
      } catch (err) {
        setSpeechError(
          err instanceof Error
            ? err.message
            : "មិនអាចវិភាគសំឡេង ប្រុស / ស្រី បានទេ។"
        );
      } finally {
        setIsAnalyzingSpeakers(false);
        setSpeakerProgress(null);
        setSpeakerProgressPct(0);
      }
    },
    [
      engineMode,
      languageMode,
      localServer,
      targetLang,
      whisperModel,
      whisperSourceLang,
    ]
  );

  const isVideoFile = (file: File) =>
    file.type.startsWith("video/") ||
    /\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(file.name);

  const isAudioFile = (file: File) =>
    file.type.startsWith("audio/") ||
    /\.(mp3|wav|m4a|ogg|aac|flac|opus|wma)$/i.test(file.name);

  const isSupportedMediaFile = (file: File) =>
    isVideoFile(file) || isAudioFile(file);

  const handleUploadForSpeakerAnalysis = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!isSupportedMediaFile(file)) {
      setSpeechError(
        "សូមផ្ទុកឯកសារវីដេអូ ឬសំឡេង (.mp4, .mov, .webm, .mkv, .mp3, .wav, .m4a, .ogg, .aac, .flac)។"
      );
      return;
    }
    if (file.size < 128) {
      setSpeechError("ឯកសារនេះទទេ ឬមានទំហំតូចពេកមិនអាចវិភាគបានទេ។");
      return;
    }
    attachMediaPreview(file, file.name);
    await runSpeakerAnalysisOnSource(file, file.name);
  };

  const handleUploadTranslateToTarget = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!isSupportedMediaFile(file)) {
      setSpeechError(
        "សូមផ្ទុកឯកសារវីដេអូ ឬសំឡេង (.mp4, .mov, .webm, .mkv, .mp3, .wav, .m4a, .ogg, .aac, .flac)។"
      );
      return;
    }
    if (file.size < 128) {
      setSpeechError("ឯកសារនេះទទេ ឬមានទំហំតូចពេកមិនអាចបកប្រែបានទេ។");
      return;
    }
    attachMediaPreview(file, file.name);
    await runSpeakerAnalysisOnSource(file, file.name, true, targetLang);
  };

  const handlePlaySpeakerSegment = (seg: SpeakerSegment) => {
    const audio = audioPlayerRef.current;
    if (!audio || !mediaPreviewUrl) return;
    if (activePlayingSegId === seg.id && !audio.paused) {
      audio.pause();
      segmentStopTimeRef.current = null;
      setActivePlayingSegId(null);
      return;
    }
    segmentStopTimeRef.current = seg.endSec > seg.startSec ? seg.endSec : null;
    audio.currentTime = Math.max(0, seg.startSec);
    setActivePlayingSegId(seg.id);
    void audio.play().catch(() => {});
  };

  const filteredSegments = useMemo(
    () =>
      speakerSegments.filter((s) =>
        speakerFilter === "all" ? true : s.gender === speakerFilter
      ),
    [speakerSegments, speakerFilter]
  );

  const diarizedScriptText = useMemo(() => {
    if (filteredSegments.length === 0) return "";
    return formatDiarizedScript(filteredSegments, speakerLangView);
  }, [filteredSegments, speakerLangView]);

  const handleCopyDiarized = async () => {
    if (!diarizedScriptText) return;
    await navigator.clipboard.writeText(diarizedScriptText);
    setCopiedDiarized(true);
    window.setTimeout(() => setCopiedDiarized(false), 1800);
  };

  const handleDownloadDiarizedSrt = () => {
    if (filteredSegments.length === 0) return;
    const srt = formatDiarizedSrt(filteredSegments, speakerLangView);
    const blob = new Blob([srt], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const baseName = lastMediaSource?.name
      ? lastMediaSource.name.replace(/\.[^.]+$/, "")
      : "khmer-speakers";
    const a = document.createElement("a");
    a.href = url;
    a.download = `${baseName || "khmer-speakers"}.srt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const selectedApsaraVoice = useMemo(
    () => voices.find((v) => v.name === apsaraVoiceName) ?? voices[0],
    [voices, apsaraVoiceName]
  );

  const activeApsaraClip = useMemo(
    () => apsaraClips.find((c) => c.id === activeApsaraClipId) ?? apsaraClips[0] ?? null,
    [apsaraClips, activeApsaraClipId]
  );

  const apsaraSpokenText = useMemo(
    () => (apsaraAutoNormalize ? normalizeKhmerText(apsaraText) : apsaraText),
    [apsaraText, apsaraAutoNormalize]
  );

  const resolveApsaraVoiceForGender = useCallback(
    (gender?: string): ApsaraVoice => {
      if (!apsaraAutoGender || (gender !== "male" && gender !== "female")) {
        return selectedApsaraVoice;
      }
      if (selectedApsaraVoice.gender === gender) {
        return selectedApsaraVoice;
      }
      return (
        voices.find((v) => v.gender === gender && v.language === "Khmer") ??
        voices.find((v) => v.gender === gender) ??
        selectedApsaraVoice
      );
    },
    [apsaraAutoGender, selectedApsaraVoice, voices]
  );

  const handleLoadTranslatedTextToApsara = useCallback(() => {
    if (speakerSegments.length === 0) return;
    const text = speakerSegments
      .map(
        (s) =>
          s.translations?.[targetLang]?.trim() ||
          Object.values(s.translations ?? {}).find((v) => v?.trim())?.trim() ||
          s.text.trim()
      )
      .filter(Boolean)
      .join("\n");
    setApsaraText(text);
  }, [speakerSegments, targetLang]);

  const handleSynthesizeApsara = useCallback(
    async (overrideText?: string, overrideGender?: string, labelPrefix?: string) => {
      const rawText = (overrideText ?? apsaraText).trim();
      if (!rawText) return;
      const clean = apsaraAutoNormalize ? normalizeKhmerText(rawText) : rawText;
      if (!clean.trim()) return;

      const chosenVoice = resolveApsaraVoiceForGender(overrideGender);
      setIsSynthesizingApsara(true);
      setApsaraError(null);
      setApsaraSynthProgress(
        labelPrefix
          ? `កំពុងបង្កើតសំឡេង VoxCPM2-khmer · ${chosenVoice.name} (${labelPrefix})...`
          : `កំពុងបង្កើតសំឡេង VoxCPM2-khmer · ${chosenVoice.name}...`
      );
      try {
        const { url } = await synthesizeVoxCpm2KhmerOnly({
          text: clean,
          voice: chosenVoice,
          preset: apsaraPreset,
          cloneMode: voxcpmCloneMode,
          normalize: apsaraAutoNormalize,
          voxcpmServerUrl,
        });
        setVoxcpmStatus((prev) => ({ ...prev, online: true }));
        const id = `apsara_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const newClip: ApsaraGeneratedClip = {
          id,
          voiceName: `${chosenVoice.name} (VoxCPM2-khmer)`,
          presetLabel: labelPrefix
            ? `${labelPrefix} · ${VOICE_PRESETS[apsaraPreset].khmerLabel}`
            : VOICE_PRESETS[apsaraPreset].khmerLabel,
          text: clean,
          url,
          downloadName: `${chosenVoice.name.toLowerCase()}_voxcpm2.wav`,
          createdAt: new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          }),
        };
        setApsaraClips((prev) => [newClip, ...prev].slice(0, 20));
        setActiveApsaraClipId(id);
        if (overrideText !== undefined) {
          apsaraStudioRef.current?.scrollIntoView({
            behavior: "smooth",
            block: "nearest",
          });
        }
      } catch (err) {
        setVoxcpmStatus((prev) => ({ ...prev, online: false }));
        setApsaraError(
          err instanceof Error
            ? err.message
            : "មិនអាចបង្កើតសំឡេងតាម VoxCPM2-khmer បានទេ។"
        );
      } finally {
        setIsSynthesizingApsara(false);
        setApsaraSynthProgress(null);
      }
    },
    [
      apsaraAutoNormalize,
      apsaraPreset,
      apsaraText,
      resolveApsaraVoiceForGender,
      voxcpmCloneMode,
      voxcpmServerUrl,
    ]
  );

  const handleBatchSynthesizeApsara = useCallback(async () => {
    const segsToSpeak = speakerSegments.filter((s) =>
      speakerFilter === "all" ? true : s.gender === speakerFilter
    );
    if (segsToSpeak.length === 0) return;

    setIsSynthesizingApsara(true);
    setApsaraError(null);
    let lastId: string | null = null;
    try {
      for (let i = 0; i < segsToSpeak.length; i++) {
        const seg = segsToSpeak[i];
        const rawSegText =
          (speakerLangView !== "all" && speakerLangView !== "original"
            ? seg.translations?.[speakerLangView]
            : undefined) ||
          seg.translations?.[targetLang] ||
          Object.values(seg.translations ?? {}).find((v) => v?.trim()) ||
          seg.text;
        const clean = apsaraAutoNormalize
          ? normalizeKhmerText(rawSegText.trim())
          : rawSegText.trim();
        if (!clean) continue;

        const chosenVoice = resolveApsaraVoiceForGender(seg.gender);
        setApsaraSynthProgress(
          `កំពុងបង្កើតសំឡេង VoxCPM2-khmer (${i + 1}/${segsToSpeak.length}) · ${chosenVoice.name}...`
        );

        const { url } = await synthesizeVoxCpm2KhmerOnly({
          text: clean,
          voice: chosenVoice,
          preset: apsaraPreset,
          cloneMode: voxcpmCloneMode,
          normalize: apsaraAutoNormalize,
          voxcpmServerUrl,
        });
        setVoxcpmStatus((prev) => ({ ...prev, online: true }));
        const id = `apsara_seg_${Date.now()}_${i}`;
        lastId = id;
        const newClip: ApsaraGeneratedClip = {
          id,
          voiceName: `${chosenVoice.name} (VoxCPM2-khmer)`,
          presetLabel: `${seg.speakerLabel} · ${VOICE_PRESETS[apsaraPreset].khmerLabel}`,
          text: clean,
          url,
          downloadName: `${seg.id}_${chosenVoice.name.toLowerCase()}_voxcpm2.wav`,
          createdAt: formatTimestampSec(seg.startSec),
        };
        setApsaraClips((prev) => [newClip, ...prev].slice(0, 24));
      }
      if (lastId) {
        setActiveApsaraClipId(lastId);
      }
      setStatusNotice(
        `បានបង្កើតសំឡេងបកប្រែ VoxCPM2-khmer ចំនួន ${segsToSpeak.length} ឃ្លារួចរាល់។`
      );
    } catch (err) {
      setVoxcpmStatus((prev) => ({ ...prev, online: false }));
      setApsaraError(
        err instanceof Error
          ? err.message
          : "មិនអាចបង្កើតសំឡេង VoxCPM2-khmer គ្រប់ឃ្លាបានទេ។"
      );
    } finally {
      setIsSynthesizingApsara(false);
      setApsaraSynthProgress(null);
    }
  }, [
    apsaraAutoNormalize,
    apsaraPreset,
    resolveApsaraVoiceForGender,
    speakerFilter,
    speakerLangView,
    speakerSegments,
    targetLang,
    voxcpmCloneMode,
    voxcpmServerUrl,
  ]);

  const handlePlayOriginalApsaraVoice = useCallback(() => {
    if (!selectedApsaraVoice?.sampleUrl) return;
    setApsaraError(null);
    const id = `orig_apsara_${selectedApsaraVoice.id}_${Date.now()}`;
    const newClip: ApsaraGeneratedClip = {
      id,
      voiceName: selectedApsaraVoice.name,
      presetLabel: "សំឡេងដើម ApsaraVox 23",
      text: selectedApsaraVoice.refText,
      url: selectedApsaraVoice.sampleUrl,
      downloadName: selectedApsaraVoice.filePath,
      createdAt: new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
    };
    setApsaraClips((prev) => [newClip, ...prev].slice(0, 24));
    setActiveApsaraClipId(id);
  }, [selectedApsaraVoice]);

  const handleDeleteApsaraClip = useCallback(
    (id: string) => {
      setApsaraClips((prev) => {
        const target = prev.find((c) => c.id === id);
        if (target && target.url.startsWith("blob:")) {
          URL.revokeObjectURL(target.url);
        }
        return prev.filter((c) => c.id !== id);
      });
      if (activeApsaraClipId === id) {
        setActiveApsaraClipId(null);
      }
    },
    [activeApsaraClipId]
  );

  const handleCreateGoogleDoc = async (e: React.FormEvent) => {
    e.preventDefault();
    const token = getAccessToken();
    if (!token) {
      setNeedsAuth(true);
      return;
    }
    setDocsLoading(true);
    clearDocsError();
    try {
      const defaultTitle = lastMediaSource?.name
        ? `${lastMediaSource.name.replace(/\.[^.]+$/, "")} — Script`
        : "អត្ថបទវិភាគតួអង្គ និងបកប្រែ";
      const created = await createGoogleDoc(
        token,
        newDocTitle.trim() || defaultTitle
      );
      if (diarizedScriptText.trim()) {
        await appendTextToGoogleDoc(
          token,
          created.documentId,
          diarizedScriptText
        );
        const refreshed = await getGoogleDoc(token, created.documentId);
        setConnectedDoc(refreshed);
        setLastSyncedAt(new Date().toISOString());
        setStatusNotice(
          `បានបង្កើត "${refreshed.title}" និងបញ្ចូល Script ទៅ Google Docs រួចរាល់។`
        );
      } else {
        setConnectedDoc(created);
        setStatusNotice(`បានបង្កើត "${created.title}" ក្នុង Google Docs។`);
      }
      setNewDocTitle("");
      await refreshRecentDocs(token);
    } catch (err) {
      applyDocsError(err, "មិនអាចបង្កើតឯកសារ Google Doc បានទេ។");
    } finally {
      setDocsLoading(false);
    }
  };

  const handleConnectGoogleDoc = async (documentId: string) => {
    const token = getAccessToken();
    if (!token) {
      setNeedsAuth(true);
      return;
    }
    setDocsLoading(true);
    clearDocsError();
    try {
      const loaded = await getGoogleDoc(token, documentId);
      setConnectedDoc(loaded);
      setStatusNotice(`បានភ្ជាប់ជាមួយ "${loaded.title}"។`);
    } catch (err) {
      applyDocsError(err, "មិនអាចបើក Google Doc នេះបានទេ។");
    } finally {
      setDocsLoading(false);
    }
  };

  const handleConnectByUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = extractDocIdFromInput(docUrlInput);
    if (!id) {
      setDocsError(
        "សូមបញ្ចូលតំណភ្ជាប់ Google Docs URL ឬ Document ID ឱ្យបានត្រឹមត្រូវ។"
      );
      return;
    }
    setDocUrlInput("");
    await handleConnectGoogleDoc(id);
  };

  const requestAppendToGoogleDoc = () => {
    if (needsAuth) {
      setDocsError("សូមចូលគណនី Google ជាមុនសិន ដើម្បីបញ្ជូន Script ទៅ Google Docs។");
      docsPanelRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
    if (!connectedDoc) {
      setDocsError("សូមបង្កើត ឬជ្រើសរើសឯកសារ Google Doc ជាមុនសិន។");
      newDocInputRef.current?.focus();
      return;
    }
    if (!diarizedScriptText.trim()) {
      setDocsError("មិនមានអត្ថបទវិភាគសម្រាប់បញ្ជូនទៅ Google Docs ទេ។");
      return;
    }
    const formatted =
      connectedDoc.plainText.trim().length > 0
        ? `\n\n${diarizedScriptText}`
        : diarizedScriptText;

    setConfirmState({
      type: "append-doc",
      title: "បន្ថែម Script ទៅកាន់ Google Doc?",
      description: `អត្ថបទខាងក្រោមនឹងត្រូវបានបន្ថែមទៅខាងចុងឯកសារ "${connectedDoc.title}" ក្នុង Google Docs របស់អ្នក។`,
      previewText: diarizedScriptText,
      confirmLabel: "បញ្ជូនទៅ Google Doc",
      tone: "primary",
      payload: formatted,
    });
  };

  const requestAppendCustomTextToGoogleDoc = (rawText: string) => {
    const clean = rawText.trim();
    if (!clean) {
      setDocsError("មិនមានអត្ថបទសម្រាប់បញ្ជូនទៅ Google Docs ទេ។");
      return;
    }
    if (needsAuth) {
      setDocsError("សូមចូលគណនី Google ជាមុនសិន ដើម្បីបញ្ជូនអត្ថបទទៅ Google Docs។");
      docsPanelRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
    if (!connectedDoc) {
      setDocsError("សូមបង្កើត ឬជ្រើសរើសឯកសារ Google Doc ជាមុនសិន។");
      docsPanelRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      newDocInputRef.current?.focus();
      return;
    }
    const formatted =
      connectedDoc.plainText.trim().length > 0 ? `\n\n${clean}` : clean;

    setConfirmState({
      type: "append-doc",
      title: "បន្ថែម Google Voice Typing ទៅកាន់ Google Doc?",
      description: `អត្ថបទខាងក្រោមនឹងត្រូវបានបន្ថែមទៅខាងចុងឯកសារ "${connectedDoc.title}" ក្នុង Google Docs របស់អ្នក។`,
      previewText: clean,
      confirmLabel: "បញ្ជូនទៅ Google Doc",
      tone: "primary",
      payload: formatted,
    });
  };

  const requestReplaceGoogleDoc = () => {
    if (needsAuth || !connectedDoc) return;
    if (!diarizedScriptText.trim()) {
      setDocsError("មិនមានអត្ថបទវិភាគសម្រាប់ជំនួសក្នុង Google Docs ទេ។");
      return;
    }
    setConfirmState({
      type: "replace-doc",
      title: "ជំនួសអត្ថបទទាំងអស់ក្នុង Google Doc?",
      description: `ខ្លឹមសារចាស់ទាំងអស់នៅក្នុង "${connectedDoc.title}" នឹងត្រូវជំនួសដោយអត្ថបទវិភាគបច្ចុប្បន្ន។`,
      previewText: diarizedScriptText,
      confirmLabel: "បញ្ជាក់ និងជំនួសអត្ថបទ",
      tone: "danger",
      payload: diarizedScriptText,
    });
  };

  const handleExecuteConfirm = async () => {
    if (!confirmState) return;
    const token = getAccessToken();
    if (!token || !connectedDoc) {
      setNeedsAuth(true);
      setConfirmState(null);
      return;
    }
    setConfirmBusy(true);
    setIsSyncingDoc(true);
    clearDocsError();
    try {
      if (confirmState.type === "append-doc") {
        await appendTextToGoogleDoc(
          token,
          connectedDoc.documentId,
          confirmState.payload
        );
        const refreshed = await getGoogleDoc(token, connectedDoc.documentId);
        setConnectedDoc(refreshed);
        setLastSyncedAt(new Date().toISOString());
        setStatusNotice(
          `បានបន្ថែម Script ទៅ "${connectedDoc.title}" រួចរាល់។`
        );
      } else if (confirmState.type === "replace-doc") {
        await replaceGoogleDocContent(
          token,
          connectedDoc.documentId,
          confirmState.payload
        );
        const refreshed = await getGoogleDoc(token, connectedDoc.documentId);
        setConnectedDoc(refreshed);
        setLastSyncedAt(new Date().toISOString());
        setStatusNotice(
          `បានជំនួសអត្ថបទក្នុង "${connectedDoc.title}" រួចរាល់។`
        );
      }
      setConfirmState(null);
    } catch (err) {
      applyDocsError(err, "ប្រតិបត្តិការ Google Docs មានបញ្ហា។");
      setConfirmState(null);
    } finally {
      setIsSyncingDoc(false);
      setConfirmBusy(false);
    }
  };

  const filteredDocs = useMemo(() => {
    const q = docSearchQuery.trim().toLowerCase();
    if (!q) return recentDocs;
    return recentDocs.filter((d) => d.name.toLowerCase().includes(q));
  }, [recentDocs, docSearchQuery]);

  const maleSpeakersCount = useMemo(
    () =>
      new Set(
        speakerSegments
          .filter((s) => s.gender === "male")
          .map((s) => s.speakerId)
      ).size,
    [speakerSegments]
  );

  const femaleSpeakersCount = useMemo(
    () =>
      new Set(
        speakerSegments
          .filter((s) => s.gender === "female")
          .map((s) => s.speakerId)
      ).size,
    [speakerSegments]
  );

  const totalSpeakersCount = useMemo(
    () => new Set(speakerSegments.map((s) => s.speakerId)).size,
    [speakerSegments]
  );

  const availableLangCodes = useMemo(
    () =>
      Array.from(
        new Set(
          speakerSegments.flatMap((s) => Object.keys(s.translations ?? {}))
        )
      ),
    [speakerSegments]
  );

  return (
    <div className="space-y-5">
      {/* Toolbar: OpenAI Whisper Auto-Connect (Zero API Key) + Language Mode + Cross-Module Bridges */}
      <div className="bg-white border border-slate-200 rounded-xl px-4 sm:px-5 py-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <label
              htmlFor="speech-engine-select"
              className="text-xs font-medium text-slate-600 whitespace-nowrap"
            >
              ម៉ាស៊ីនស្តាប់៖
            </label>
            <select
              id="speech-engine-select"
              value={engineMode}
              disabled={isAnalyzingSpeakers}
              onChange={(e) => {
                const next = e.target.value as VoiceTypingEngineMode;
                setEngineMode(next);
                if (
                  next === "whisper-auto" ||
                  next === "google-voice-whisper"
                ) {
                  prewarmBrowserWhisper(whisperModel, localServer);
                }
              }}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 focus:border-blue-600 focus:outline-none disabled:opacity-50"
            >
              <option value="google-voice-whisper">
                STT Google Docs Voice Typing + Whisper (គ្មាន API Key)
              </option>
              <option value="whisper-auto">
                OpenAI Whisper (ស្វ័យប្រវត្តិ · មិនប្រើ API Key)
              </option>
              <option value="gemini">Gemini AI (Server)</option>
            </select>

            {engineMode === "whisper-auto" ||
            engineMode === "google-voice-whisper" ? (
              <>
                <select
                  aria-label="ជ្រើសរើសម៉ូដែល OpenAI Whisper"
                  value={whisperModel}
                  disabled={isAnalyzingSpeakers}
                  onChange={(e) => {
                    const nextModel = e.target.value as WhisperModelChoice;
                    setWhisperModel(nextModel);
                    prewarmBrowserWhisper(nextModel, localServer);
                  }}
                  className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-1.5 text-xs font-medium text-emerald-900 focus:border-emerald-600 focus:outline-none disabled:opacity-50"
                >
                  {WHISPER_MODEL_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.labelKh}
                    </option>
                  ))}
                </select>
                <span className="text-xs text-slate-500">
                  ភ្ជាប់ស្វ័យប្រវត្តិ៖{" "}
                  <strong className="font-medium text-slate-700">
                    {activeAutoEngineLabel}
                  </strong>
                </span>
              </>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!diarizedScriptText.trim()}
              onClick={() => onSendToTts(diarizedScriptText)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
            >
              <Volume2 className="w-3.5 h-3.5" />
              ស្តាប់ជាសំឡេង Apsara
            </button>
            <button
              type="button"
              disabled={!diarizedScriptText.trim()}
              onClick={() => onSendToScriptNormalizer(diarizedScriptText)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-200 bg-white text-slate-700 rounded-lg hover:bg-slate-50 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
            >
              <Split className="w-3.5 h-3.5" />
              បញ្ជូនទៅ Script Normalizer
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 border-t border-slate-100 pt-2.5">
          <label
            htmlFor="speech-lang-select"
            className="text-xs font-medium text-slate-600 whitespace-nowrap"
          >
            ភាសានិយាយ៖
          </label>
          <select
            id="speech-lang-select"
            value={languageMode}
            onChange={(e) =>
              setLanguageMode(e.target.value as SpeechLanguageMode)
            }
            className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800 focus:border-blue-600 focus:outline-none"
          >
            <option value="translate-km">
              សំឡេងដើមគ្រប់ភាសា → បកប្រែជា{targetLangLabel}
            </option>
            <option value="km">ភាសាខ្មែរសុទ្ធ (km-KH)</option>
            <option value="auto">ខ្មែរ + អង់គ្លេស (លាយគ្នា)</option>
          </select>

          {(engineMode === "whisper-auto" ||
            engineMode === "google-voice-whisper") &&
          languageMode === "translate-km" ? (
            <div className="flex items-center gap-2">
              <label
                htmlFor="whisper-source-lang-select"
                className="text-xs font-medium text-slate-600 whitespace-nowrap"
              >
                សំឡេងដើម៖
              </label>
              <select
                id="whisper-source-lang-select"
                value={whisperSourceLang}
                disabled={isAnalyzingSpeakers}
                onChange={(e) =>
                  setWhisperSourceLang(e.target.value as WhisperSourceLang)
                }
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-blue-600 focus:outline-none disabled:opacity-50"
              >
                {WHISPER_SOURCE_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.labelKh}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
        </div>

        {(engineMode === "whisper-auto" ||
          engineMode === "google-voice-whisper") &&
        whisperModel !== "auto" &&
        (languageMode === "km" ||
          languageMode === "auto" ||
          whisperSourceLang === "km" ||
          whisperSourceLang === "auto") ? (
          <p className="text-[11px] leading-relaxed text-amber-700 bg-amber-50/80 border border-amber-200/80 rounded-lg px-3 py-1.5">
            ចំណាំ៖ OpenAI Whisper ក្នុង Browser ({whisperModel}) ខ្សោយលើភាសាខ្មែរ អាចស្តាប់ខុសអក្ខរាវិរុទ្ធ ឬន័យ។ សម្រាប់សំឡេងខ្មែរ សូមជ្រើស «ស្វ័យប្រវត្តិ (Auto)» ឬ «Gemini AI (Server)»។
          </p>
        ) : null}
      </div>

      {/* Transient Status / Error Banner */}
      {statusNotice ? (
        <div className="flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50 px-4 py-2.5 text-xs font-medium text-blue-900">
          <span>{statusNotice}</span>
          <button
            type="button"
            onClick={() => setStatusNotice(null)}
            className="text-blue-700 hover:underline whitespace-nowrap"
          >
            បិទ
          </button>
        </div>
      ) : null}

      {speechError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800"
        >
          <span>{speechError}</span>
          <button
            type="button"
            onClick={() => setSpeechError(null)}
            className="font-medium underline whitespace-nowrap shrink-0"
          >
            បិទ
          </button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-8 space-y-6">
        {engineMode === "google-voice-whisper" ? (
          <GoogleVoiceTypingWhisperBox
            whisperModel={whisperModel}
            localServer={localServer}
            hasConnectedDoc={Boolean(connectedDoc)}
            connectedDocTitle={connectedDoc?.title}
            isSyncingDoc={isSyncingDoc}
            onSendToGoogleDocs={requestAppendCustomTextToGoogleDoc}
            onApplySegments={(segs, blob, labelName) => {
              if (blob && blob.size >= 128) {
                attachMediaPreview(
                  blob,
                  labelName || "Google Voice Typing"
                );
              }
              setSpeakerFilter("all");
              setSpeakerLangView("original");
              setSpeakerSegments(segs);
              const joined = segs.map((s) => s.text).join("\n");
              if (joined) setApsaraText(joined);
              setStatusNotice(
                `បានបញ្ចូលឃ្លា ${segs.length} ពី Google Voice Typing + Whisper រួចរាល់។`
              );
            }}
            onSendToApsaraStudio={(text) => {
              setApsaraText(text);
              apsaraStudioRef.current?.scrollIntoView({
                behavior: "smooth",
                block: "nearest",
              });
            }}
          />
        ) : null}
        {/* Left Top: Speaker Gender & Timestamp Analysis + Storyboard Bridge Section */}
        <section className="rounded-xl border border-slate-200 bg-white px-5 py-5">
          <div className="flex flex-wrap items-center gap-2.5">
            <input
              ref={speakerFileInputRef}
              type="file"
              accept="video/mp4,video/quicktime,video/webm,video/x-matroska,video/x-m4v,video/*,audio/*,.mp4,.mov,.webm,.mkv,.m4v,.avi,.mp3,.wav,.m4a,.ogg,.aac,.flac,.opus"
              onChange={handleUploadForSpeakerAnalysis}
              className="hidden"
            />
            <input
              ref={translateSpeakerFileInputRef}
              type="file"
              accept="video/mp4,video/quicktime,video/webm,video/x-matroska,video/x-m4v,video/*,audio/*,.mp4,.mov,.webm,.mkv,.m4v,.avi,.mp3,.wav,.m4a,.ogg,.aac,.flac,.opus"
              onChange={handleUploadTranslateToTarget}
              className="hidden"
            />
            {lastMediaSource ? (
              <button
                type="button"
                onClick={() =>
                  runSpeakerAnalysisOnSource(
                    lastMediaSource.blob,
                    lastMediaSource.name
                  )
                }
                disabled={isAnalyzingSpeakers}
                className="inline-flex h-9 items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${
                    isAnalyzingSpeakers ? "animate-spin" : ""
                  }`}
                />
                {isAnalyzingSpeakers
                  ? "កំពុងវិភាគ..."
                  : "វិភាគពីឯកសារបច្ចុប្បន្ន"}
              </button>
            ) : null}

            <div className="inline-flex flex-wrap items-center gap-2">
              <select
                aria-label="ជ្រើសរើសភាសាបកប្រែ"
                value={targetLang}
                disabled={isAnalyzingSpeakers}
                onChange={(e) => {
                  const nextLang = e.target.value as TargetTranslationLang;
                  setTargetLang(nextLang);
                  setLanguageMode("translate-km");
                }}
                className="h-9 rounded-full bg-white px-3 text-xs font-medium text-slate-800 border border-slate-300 shadow-xs focus:border-slate-600 focus:outline-none disabled:opacity-50"
              >
                {TARGET_TRANSLATION_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.labelKh} ({lang.nativeLabel})
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => {
                  if (
                    engineMode === "whisper-auto" ||
                    engineMode === "google-voice-whisper"
                  ) {
                    prewarmBrowserWhisper(whisperModel, localServer);
                  }
                  if (lastMediaSource) {
                    void runSpeakerAnalysisOnSource(
                      lastMediaSource.blob,
                      lastMediaSource.name,
                      true,
                      targetLang
                    );
                  } else {
                    translateSpeakerFileInputRef.current?.click();
                  }
                }}
                disabled={isAnalyzingSpeakers}
                title={`វិភាគសំឡេងដើម ហើយបកប្រែជាភាសា${targetLangLabel}តាមឃ្លា និងតួអង្គ`}
                className="inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-xs font-semibold disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                <Languages className="h-3.5 w-3.5 text-sky-300" />
                បកប្រែសំឡេងដើម → {targetLangLabel}
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                if (
                  engineMode === "whisper-auto" ||
                  engineMode === "google-voice-whisper"
                ) {
                  prewarmBrowserWhisper(whisperModel, localServer);
                }
                speakerFileInputRef.current?.click();
              }}
              disabled={isAnalyzingSpeakers}
              className="inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-xs font-semibold disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              <Upload className="h-3.5 w-3.5 text-emerald-300" />
              {isAnalyzingSpeakers && !lastMediaSource
                ? "កំពុងវិភាគ..."
                : "ផ្ទុកវីដេអូ ឬសំឡេង"}
            </button>
          </div>

          {mediaPreviewUrl ? (
            <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
              <div className="mb-1.5 flex items-center justify-between gap-2 text-xs text-slate-600">
                <span className="truncate font-medium text-slate-800">
                  {lastMediaSource &&
                  (lastMediaSource.blob.type.startsWith("audio/") ||
                    /\.(mp3|wav|m4a|ogg|aac|flac|opus|wma)$/i.test(
                      lastMediaSource.name
                    ))
                    ? "សំឡេងបច្ចុប្បន្ន៖"
                    : "វីដេអូបច្ចុប្បន្ន៖"}{" "}
                  {lastMediaSource?.name}
                </span>
                <span className="tabular-nums text-slate-500">
                  ចុចស្តាប់នៅលើឃ្លានីមួយៗដើម្បីលោតទៅវិនាទីនោះ
                </span>
              </div>
              <audio
                ref={audioPlayerRef}
                src={mediaPreviewUrl}
                controls
                onTimeUpdate={(e) => {
                  const t = e.currentTarget.currentTime;
                  const stopAt = segmentStopTimeRef.current;
                  if (stopAt !== null && t >= stopAt) {
                    e.currentTarget.pause();
                    segmentStopTimeRef.current = null;
                    setActivePlayingSegId(null);
                    return;
                  }
                  if (!e.currentTarget.paused) {
                    const current = speakerSegments.find(
                      (s) => t >= s.startSec && t <= s.endSec + 0.15
                    );
                    if (current && current.id !== activePlayingSegId) {
                      setActivePlayingSegId(current.id);
                    }
                  }
                }}
                onPause={() => {
                  if (segmentStopTimeRef.current === null) {
                    setActivePlayingSegId(null);
                  }
                }}
                onEnded={() => {
                  segmentStopTimeRef.current = null;
                  setActivePlayingSegId(null);
                }}
                className="h-9 w-full"
              />
            </div>
          ) : null}

          {isAnalyzingSpeakers ? (
            (() => {
              const clampedPct = Math.max(
                0,
                Math.min(100, Math.round(speakerProgressPct))
              );
              const radius = 58;
              const circumference = 2 * Math.PI * radius;
              const dashOffset = circumference * (1 - clampedPct / 100);
              return (
                <div
                  role="status"
                  aria-live="polite"
                  className="khmer-progress-card mt-5 flex flex-col items-center justify-center rounded-2xl border border-blue-200/80 bg-gradient-to-b from-blue-50/70 via-white to-slate-50/60 px-6 py-9 text-center"
                >
                  <div className="khmer-progress-core relative flex h-44 w-44 items-center justify-center rounded-full bg-white shadow-sm ring-1 ring-slate-200/80">
                    <svg
                      viewBox="0 0 140 140"
                      className="h-full w-full -rotate-90"
                      aria-hidden="true"
                    >
                      <defs>
                        <linearGradient
                          id="khmer-speech-progress-grad"
                          x1="0%"
                          y1="0%"
                          x2="100%"
                          y2="100%"
                        >
                          <stop offset="0%" stopColor="#1d4ed8" />
                          <stop offset="100%" stopColor="#059669" />
                        </linearGradient>
                      </defs>
                      <circle
                        cx="70"
                        cy="70"
                        r={radius}
                        fill="none"
                        strokeWidth="10"
                        className="khmer-progress-track stroke-slate-200/85"
                      />
                      <circle
                        cx="70"
                        cy="70"
                        r={radius}
                        fill="none"
                        stroke="url(#khmer-speech-progress-grad)"
                        strokeWidth="10"
                        strokeLinecap="round"
                        strokeDasharray={circumference}
                        strokeDashoffset={dashOffset}
                        className="transition-[stroke-dashoffset] duration-300 ease-out"
                      />
                    </svg>
                    <div className="absolute inset-0 flex flex-col items-center justify-center">
                      <span className="text-4xl sm:text-5xl font-extrabold tracking-tight tabular-nums text-slate-900 leading-none">
                        {clampedPct}
                        <span className="ml-0.5 text-xl sm:text-2xl font-bold text-blue-700">
                          %
                        </span>
                      </span>
                    </div>
                  </div>
                  <p className="mt-4 max-w-md text-sm sm:text-base font-semibold text-slate-800">
                    {speakerProgress ||
                      `កំពុងវិភាគតួអង្គ និងបកប្រែសំឡេងដើម → ${targetLangLabel}...`}
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    {lastMediaSource?.name
                      ? `${lastMediaSource.name} · `
                      : ""}
                    {engineMode === "whisper-auto" ||
                    engineMode === "google-voice-whisper"
                      ? activeAutoEngineLabel
                      : "Gemini AI"}
                  </p>
                </div>
              );
            })()
          ) : null}

          {speakerSegments.length === 0 ? (
            !isAnalyzingSpeakers ? (
              <div className="mt-5 rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-6 py-10 text-center">
                <Users className="mx-auto h-7 w-7 text-slate-400" />
                <p className="mt-2.5 text-sm font-medium text-slate-700">
                  មិនទាន់មានលទ្ធផលវិភាគតួអង្គទេ
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  ចុច «ផ្ទុកវីដេអូ ឬសំឡេង» ដើម្បីបំបែកឃ្លានិយាយ ប្រុស / ស្រី វិនាទី និងនាំចេញជា .SRT Storyboard ឬ Google Docs។
                </p>
              </div>
            ) : null
          ) : (
            <div className="mt-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-600 tabular-nums">
                  <span>តួអង្គសរុប {totalSpeakersCount}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-medium text-blue-700">
                    ប្រុស {maleSpeakersCount}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-medium text-rose-700">
                    ស្រី {femaleSpeakersCount}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{speakerSegments.length} ឃ្លា</span>
                </div>

                <div
                  className="flex flex-wrap items-center gap-2"
                  role="tablist"
                  aria-label="ត្រងតាមភេទសំឡេង"
                >
                  {(
                    [
                      { id: "all", label: "ទាំងអស់" },
                      { id: "male", label: "សំឡេងប្រុស" },
                      { id: "female", label: "សំឡេងស្រី" },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={speakerFilter === tab.id}
                      onClick={() => setSpeakerFilter(tab.id)}
                      className="rounded-full px-3 py-1 text-xs font-medium whitespace-nowrap shrink-0"
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  {availableLangCodes.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        aria-selected={speakerLangView === "all"}
                        onClick={() => setSpeakerLangView("all")}
                        className="rounded-full px-3 py-1 text-xs font-medium whitespace-nowrap shrink-0"
                      >
                        ដើម + បកប្រែ
                      </button>
                      <button
                        type="button"
                        aria-selected={speakerLangView === "original"}
                        onClick={() => setSpeakerLangView("original")}
                        className="rounded-full px-3 py-1 text-xs font-medium whitespace-nowrap shrink-0"
                      >
                        អត្ថបទដើម
                      </button>
                      {availableLangCodes.map((code) => (
                        <button
                          key={code}
                          type="button"
                          aria-selected={speakerLangView === code}
                          onClick={() => setSpeakerLangView(code)}
                          className="rounded-full px-3 py-1 text-xs font-medium whitespace-nowrap shrink-0"
                        >
                          {getTranslationLangLabelKh(code)}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      onExportSpeakersToStoryboard(
                        filteredSegments,
                        speakerLangView
                      )
                    }
                    disabled={filteredSegments.length === 0}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-medium text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Film className="h-3.5 w-3.5" />
                    បញ្ជូនតួអង្គទៅ Storyboard ({filteredSegments.length})
                  </button>
                  <button
                    type="button"
                    onClick={requestAppendToGoogleDoc}
                    disabled={!diarizedScriptText || isSyncingDoc}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3 text-xs font-medium text-blue-800 transition-colors hover:bg-blue-100 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <FileText className="h-3.5 w-3.5" />
                    បញ្ជូនទៅ Google Docs
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyDiarized}
                    disabled={!diarizedScriptText}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    {copiedDiarized ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                        បានចម្លង
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        ចម្លង Script
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadDiarizedSrt}
                    disabled={filteredSegments.length === 0}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Download className="h-3.5 w-3.5" />
                    ទាញយក .SRT
                  </button>
                </div>
              </div>

              <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
                {filteredSegments.map((seg) => {
                  const isPlaying = activePlayingSegId === seg.id;
                  const genderColor =
                    seg.gender === "male"
                      ? "text-blue-700"
                      : seg.gender === "female"
                      ? "text-rose-700"
                      : "text-slate-600";
                  const genderName =
                    seg.gender === "male"
                      ? "ប្រុស"
                      : seg.gender === "female"
                      ? "ស្រី"
                      : "មិនច្បាស់";

                  return (
                    <div
                      key={seg.id}
                      className={`px-4 py-3.5 transition-colors ${
                        isPlaying ? "bg-blue-50/70" : "hover:bg-slate-50/60"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
                          <span className={`font-semibold ${genderColor}`}>
                            {seg.speakerLabel}
                          </span>
                          <span aria-hidden="true" className="text-slate-300">
                            ·
                          </span>
                          <span className="text-slate-500">
                            សំឡេង{genderName}
                          </span>
                          <span aria-hidden="true" className="text-slate-300">
                            ·
                          </span>
                          <span className="font-mono tabular-nums text-slate-600">
                            {formatTimestampSec(seg.startSec)} –{" "}
                            {formatTimestampSec(seg.endSec)}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isSynthesizingApsara}
                            onClick={() => {
                              const segText =
                                (speakerLangView !== "all" &&
                                speakerLangView !== "original"
                                  ? seg.translations?.[speakerLangView]
                                  : undefined) ||
                                seg.translations?.[targetLang] ||
                                Object.values(seg.translations ?? {}).find((v) =>
                                  v?.trim()
                                ) ||
                                seg.text;
                              void handleSynthesizeApsara(
                                segText,
                                seg.gender,
                                seg.speakerLabel
                              );
                            }}
                            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 disabled:opacity-50"
                          >
                            <Volume2 className="h-3 w-3 text-emerald-300" />
                            បង្កើតសំឡេង Apsara
                          </button>
                          {mediaPreviewUrl ? (
                            <button
                              type="button"
                              onClick={() => handlePlaySpeakerSegment(seg)}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 whitespace-nowrap shrink-0"
                            >
                              {isPlaying ? (
                                <>
                                  <Pause className="h-3 w-3 text-blue-700" />
                                  ផ្អាក
                                </>
                              ) : (
                                <>
                                  <Play className="h-3 w-3 text-blue-700" />
                                  ស្តាប់ឃ្លានេះ
                                </>
                              )}
                            </button>
                          ) : null}
                        </div>
                      </div>

                      <div className="mt-1.5 space-y-1.5">
                        {(speakerLangView === "all" ||
                          speakerLangView === "original") && (
                          <div className="text-sm leading-relaxed text-slate-900 khmer-prose">
                            {seg.text}
                          </div>
                        )}

                        {speakerLangView === "all" &&
                          seg.translations &&
                          Object.keys(seg.translations).length > 0 && (
                            <div className="space-y-1 border-t border-slate-100 pt-1.5">
                              {Object.entries(seg.translations).map(
                                ([code, trText]) => (
                                  <div
                                    key={code}
                                    className="text-xs leading-relaxed text-slate-700"
                                  >
                                    <span className="font-semibold text-slate-500">
                                      {getTranslationLangLabelKh(code)}៖{" "}
                                    </span>
                                    <span className="khmer-prose">{trText}</span>
                                  </div>
                                )
                              )}
                            </div>
                          )}

                        {speakerLangView !== "all" &&
                          speakerLangView !== "original" && (
                            <div className="text-sm leading-relaxed text-slate-900 khmer-prose">
                              {seg.translations?.[speakerLangView] || seg.text}
                            </div>
                          )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {/* Left Bottom: ApsaraVox 23 Translated Voice Studio */}
        <section
          ref={apsaraStudioRef}
          className="rounded-xl border border-slate-200 bg-white px-5 py-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                <Volume2 className="h-4 w-4 text-emerald-700" />
                បង្កើតសំឡេងបកប្រែ ApsaraVox 23 · VoxCPM2-khmer
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                ភ្ជាប់ផ្តាច់មុខជាមួយ{" "}
                <span className="font-mono font-medium text-slate-700">
                  ravuthz/VoxCPM2-khmer
                </span>{" "}
                ({voices.length} តួអង្គ) តែមួយគត់ · មិនប្រើ Gemini ឬ Google TTS ឡើយ។
              </p>
            </div>
            <div className="flex items-center gap-2">
              {speakerSegments.length > 0 ? (
                <button
                  type="button"
                  onClick={handleLoadTranslatedTextToApsara}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0"
                >
                  ទាញអត្ថបទបកប្រែ
                </button>
              ) : null}
              <span className="text-xs text-slate-500 tabular-nums">
                {apsaraSpokenText.length} តួអក្សរ
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-medium text-slate-700">
                <Server className="w-3.5 h-3.5 text-emerald-700" />
                <span>ការភ្ជាប់ VoxCPM2-khmer Server (Local / Custom URL)</span>
              </div>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                  voxcpmStatus.online
                    ? "bg-emerald-100 text-emerald-800"
                    : "bg-amber-100 text-amber-800"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    voxcpmStatus.online ? "bg-emerald-600" : "bg-amber-600"
                  }`}
                />
                {voxcpmStatus.checking
                  ? "កំពុងពិនិត្យ..."
                  : voxcpmStatus.online
                    ? `បានភ្ជាប់ · ${voxcpmStatus.modelLabel}`
                    : "មិនទាន់ភ្ជាប់ (រត់ python scripts/tts_server.py)"}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="url"
                value={voxcpmServerUrl}
                onChange={(e) => setVoxcpmServerUrl(e.target.value)}
                placeholder="http://127.0.0.1:8765"
                aria-label="VoxCPM2-khmer Server URL"
                className="flex-1 min-w-[200px] px-3 py-1.5 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
              <select
                value={voxcpmCloneMode}
                onChange={(e) =>
                  setVoxcpmCloneMode(
                    e.target.value as "continuation" | "zeroshot" | "style_only"
                  )
                }
                aria-label="VoxCPM2 Clone Mode"
                className="px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg"
              >
                <option value="continuation">Clone: Continuation</option>
                <option value="zeroshot">Clone: Zero-Shot</option>
                <option value="style_only">Clone: Style Only</option>
              </select>
              <button
                type="button"
                disabled={voxcpmStatus.checking}
                onClick={() => void handleCheckVoxCpm2Connection()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0"
              >
                {voxcpmStatus.checking ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-300" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5 text-emerald-300" />
                )}
                ភ្ជាប់ VoxCPM2-khmer
              </button>
            </div>
          </div>

          <textarea
            rows={4}
            value={apsaraText}
            onChange={(e) => setApsaraText(e.target.value)}
            placeholder="អត្ថបទបកប្រែនឹងបង្ហាញដោយស្វ័យប្រវត្តិបន្ទាប់ពីបកប្រែវីដេអូ ឬអ្នកអាចវាយបញ្ចូលអត្ថបទខ្មែរនៅទីនេះ..."
            className="w-full px-3.5 py-2.5 text-sm leading-relaxed bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600 khmer-prose"
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="apsara-23-voice-select"
                className="block text-xs font-medium text-slate-600 mb-1"
              >
                សំឡេង ApsaraVox ({voices.length} Voices)
              </label>
              <select
                id="apsara-23-voice-select"
                value={apsaraVoiceName}
                disabled={isSynthesizingApsara}
                onChange={(e) => {
                  const nextName = e.target.value;
                  setApsaraVoiceName(nextName);
                  const found = voices.find((v) => v.name === nextName);
                  if (found) setApsaraPreset(found.recommendedPreset);
                }}
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
              >
                {voices.map((v) => (
                  <option key={v.id} value={v.name}>
                    {v.name} ({v.language} ·{" "}
                    {v.gender === "female" ? "ស្រី Female" : "ប្រុស Male"})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="apsara-23-preset-select"
                className="block text-xs font-medium text-slate-600 mb-1"
              >
                រចនាបថនិយាយ (VoxCPM2 Preset)
              </label>
              <select
                id="apsara-23-preset-select"
                value={apsaraPreset}
                disabled={isSynthesizingApsara}
                onChange={(e) => setApsaraPreset(e.target.value as PresetKey)}
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
              >
                {(Object.keys(VOICE_PRESETS) as PresetKey[]).map((key) => (
                  <option key={key} value={key}>
                    {VOICE_PRESETS[key].label} — {VOICE_PRESETS[key].khmerLabel}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4">
              <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={apsaraAutoGender}
                  onChange={(e) => setApsaraAutoGender(e.target.checked)}
                  className="accent-blue-700"
                />
                <span>រើសសំឡេង ប្រុស/ស្រី ស្វ័យប្រវត្តិតាមតួអង្គ</span>
              </label>

              <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={apsaraAutoNormalize}
                  onChange={(e) => setApsaraAutoNormalize(e.target.checked)}
                  className="accent-blue-700"
                />
                <Sparkles className="w-3.5 h-3.5 text-blue-700" />
                <span>បម្លែងលេខជាអក្សរខ្មែរ</span>
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {selectedApsaraVoice?.sampleUrl ? (
                <button
                  type="button"
                  onClick={handlePlayOriginalApsaraVoice}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium whitespace-nowrap shrink-0"
                >
                  <Play className="w-3.5 h-3.5 text-emerald-300" />
                  ស្តាប់គំរូ {selectedApsaraVoice.name}
                </button>
              ) : null}

              <button
                type="button"
                disabled={isSynthesizingApsara || !apsaraSpokenText.trim()}
                onClick={() => void handleSynthesizeApsara()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold whitespace-nowrap shrink-0"
              >
                {isSynthesizingApsara ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Volume2 className="w-3.5 h-3.5 text-sky-300" />
                )}
                {isSynthesizingApsara
                  ? apsaraSynthProgress || "កំពុងបង្កើតសំឡេង..."
                  : "បង្កើតសំឡេងបកប្រែ ApsaraVox 23"}
              </button>

              {filteredSegments.length > 0 ? (
                <button
                  type="button"
                  disabled={isSynthesizingApsara}
                  onClick={() => void handleBatchSynthesizeApsara()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium whitespace-nowrap shrink-0"
                >
                  <Users className="w-3.5 h-3.5 text-emerald-300" />
                  បង្កើតសំឡេងគ្រប់ឃ្លា ({filteredSegments.length})
                </button>
              ) : null}
            </div>
          </div>

          {apsaraError ? (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
              {apsaraError}
            </div>
          ) : null}

          {activeApsaraClip ? (
            <KhmerAudioPlayer
              src={activeApsaraClip.url}
              title={`${activeApsaraClip.voiceName} · ${activeApsaraClip.presetLabel}`}
              subtitle={activeApsaraClip.text}
              downloadName={activeApsaraClip.downloadName}
              autoPlay
              onDurationMeasured={(dur) => {
                setApsaraClips((prev) =>
                  prev.map((c) =>
                    c.id === activeApsaraClip.id
                      ? { ...c, durationSec: dur }
                      : c
                  )
                );
              }}
              onError={(msg) => setApsaraError(msg)}
            />
          ) : null}

          {apsaraClips.length > 0 ? (
            <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 max-h-60 overflow-y-auto">
              {apsaraClips.map((clip) => {
                const isCurrent = activeApsaraClip?.id === clip.id;
                return (
                  <div
                    key={clip.id}
                    className={`px-3.5 py-2.5 flex items-center justify-between gap-2 ${
                      isCurrent ? "bg-blue-50/70" : ""
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setActiveApsaraClipId(clip.id)}
                      className="flex-1 min-w-0 px-3 py-1.5 text-left flex items-center gap-2 text-xs"
                    >
                      <Play className="w-3 h-3 shrink-0 text-sky-300" />
                      <span className="font-semibold truncate">
                        {clip.voiceName}
                      </span>
                      <span className="opacity-70 shrink-0">·</span>
                      <span className="truncate opacity-80">{clip.text}</span>
                      <span className="ml-auto font-mono tabular-nums opacity-75 shrink-0">
                        {clip.durationSec
                          ? `${clip.durationSec.toFixed(1)}s`
                          : clip.createdAt}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => handleDeleteApsaraClip(clip.id)}
                      aria-label="Delete generated clip"
                      className="p-2 shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}
        </section>
        </div>

        {/* Right: Google Docs & Google Drive Panel */}
        <aside
          ref={docsPanelRef}
          className="lg:col-span-4 rounded-xl border border-slate-200 bg-white p-5 space-y-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Google Docs & Google Drive
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                ភ្ជាប់តាម Google OAuth
              </p>
            </div>
            {!isCheckingAuth && !needsAuth && user ? (
              <button
                type="button"
                onClick={handleGoogleLogout}
                className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 transition-colors hover:text-slate-900 whitespace-nowrap shrink-0"
              >
                <LogOut className="h-3.5 w-3.5" />
                ចាកចេញ
              </button>
            ) : null}
          </div>

          {docsError ? (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700 space-y-2.5">
              <p className="leading-relaxed">{docsError}</p>
              <div className="flex flex-wrap items-center gap-2">
                {docsActivationInfo?.url ? (
                  <a
                    href={docsActivationInfo.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded-md bg-red-700 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-800 whitespace-nowrap"
                  >
                    <ExternalLink className="h-3 w-3" />
                    បើក {docsActivationInfo.apiName}
                  </a>
                ) : null}
                {!needsAuth ? (
                  <button
                    type="button"
                    onClick={() => refreshRecentDocs()}
                    className="font-semibold underline whitespace-nowrap"
                  >
                    សាកល្បងម្តងទៀត
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {isCheckingAuth ? (
            <div className="space-y-3 pt-1">
              <div className="h-4 w-2/3 animate-pulse rounded bg-slate-100" />
              <div className="h-10 w-full animate-pulse rounded-lg bg-slate-100" />
              <div className="h-10 w-full animate-pulse rounded-lg bg-slate-100" />
            </div>
          ) : needsAuth ? (
            <div className="space-y-3 border-t border-slate-100 pt-4">
              <p className="text-xs leading-relaxed text-slate-600">
                ភ្ជាប់គណនី Google របស់អ្នក ដើម្បីរកមើលឯកសារក្នុង{" "}
                <strong className="font-semibold text-slate-800">
                  Google Drive
                </strong>{" "}
                បង្កើតឯកសារថ្មី និងបញ្ជូន Script វិភាគតួអង្គ ឬអត្ថបទបកប្រែទៅ{" "}
                <strong className="font-semibold text-slate-800">
                  Google Docs
                </strong>{" "}
                ដោយផ្ទាល់។
              </p>
              <GoogleSignInButton
                onClick={handleGoogleLogin}
                disabled={isLoggingIn}
                label={
                  isLoggingIn ? "កំពុងភ្ជាប់គណនី..." : "Sign in with Google"
                }
              />
            </div>
          ) : (
            <div className="space-y-4 border-t border-slate-100 pt-3">
              {/* Signed-in user info */}
              <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
                <div className="min-w-0">
                  <div className="truncate font-medium text-slate-800">
                    {user?.displayName || "គណនី Google"}
                  </div>
                  <div className="truncate">{user?.email}</div>
                </div>
                <button
                  type="button"
                  onClick={() => refreshRecentDocs()}
                  disabled={docsLoading}
                  title="ផ្ទុកបញ្ជី Google Docs ឡើងវិញ"
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${
                      docsLoading ? "animate-spin" : ""
                    }`}
                  />
                  ផ្ទុកឡើងវិញ
                </button>
              </div>

              {/* Active connected Google Doc */}
              {connectedDoc ? (
                <div className="rounded-lg border border-blue-200 bg-blue-50/50 p-3.5 space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-xs text-slate-500">
                        ឯកសារកំពុងភ្ជាប់
                      </div>
                      <div className="mt-0.5 truncate text-sm font-semibold text-slate-900">
                        {connectedDoc.title}
                      </div>
                      {lastSyncedAt ? (
                        <div className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                          បានផ្ញើចុងក្រោយ៖ {formatIsoDate(lastSyncedAt)}
                        </div>
                      ) : null}
                    </div>
                    <a
                      href={connectedDoc.webViewLink}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                    >
                      <ExternalLink className="h-3 w-3" />
                      បើក Doc
                    </a>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={requestAppendToGoogleDoc}
                      disabled={!diarizedScriptText.trim() || isSyncingDoc}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-blue-700 px-3 text-xs font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-40 whitespace-nowrap shrink-0"
                    >
                      <FileText className="h-3.5 w-3.5" />
                      បន្ថែម Script ទៅ Doc
                    </button>
                    <button
                      type="button"
                      onClick={requestReplaceGoogleDoc}
                      disabled={!diarizedScriptText.trim() || isSyncingDoc}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0"
                    >
                      ជំនួសអត្ថបទក្នុង Doc
                    </button>
                  </div>
                </div>
              ) : null}

              {/* Create new Google Doc */}
              <form
                onSubmit={handleCreateGoogleDoc}
                className="space-y-2 border-t border-slate-100 pt-3"
              >
                <label
                  htmlFor="new-google-doc-title"
                  className="block text-xs font-semibold text-slate-800"
                >
                  បង្កើត Google Doc ថ្មី
                </label>
                <div className="flex gap-2">
                  <input
                    ref={newDocInputRef}
                    id="new-google-doc-title"
                    type="text"
                    value={newDocTitle}
                    onChange={(e) => setNewDocTitle(e.target.value)}
                    placeholder="ចំណងជើង Google Doc ថ្មី..."
                    className="w-full rounded-lg border border-slate-200 px-3 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={docsLoading}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <FilePlus2 className="h-3.5 w-3.5" />
                    {diarizedScriptText.trim() ? "បង្កើត & បញ្ជូន" : "បង្កើត"}
                  </button>
                </div>
              </form>

              {/* Connect via URL or Doc ID */}
              <form
                onSubmit={handleConnectByUrl}
                className="space-y-2 border-t border-slate-100 pt-3"
              >
                <label
                  htmlFor="google-doc-url-input"
                  className="block text-xs font-semibold text-slate-800"
                >
                  ភ្ជាប់តាម Google Docs URL ឬ ID
                </label>
                <div className="flex gap-2">
                  <input
                    id="google-doc-url-input"
                    type="text"
                    value={docUrlInput}
                    onChange={(e) => setDocUrlInput(e.target.value)}
                    placeholder="https://docs.google.com/document/d/..."
                    className="w-full rounded-lg border border-slate-200 px-3 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={docsLoading || !docUrlInput.trim()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Link2 className="h-3.5 w-3.5" />
                    ភ្ជាប់
                  </button>
                </div>
              </form>

              {/* Drive Recent Google Docs List */}
              <div className="border-t border-slate-100 pt-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-slate-800 tabular-nums">
                    Google Docs ក្នុង Drive ({filteredDocs.length})
                  </h3>
                </div>

                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
                  <input
                    type="search"
                    value={docSearchQuery}
                    onChange={(e) => setDocSearchQuery(e.target.value)}
                    placeholder="ស្វែងរកឯកសារក្នុង Google Drive..."
                    aria-label="ស្វែងរកឯកសារ Google Docs"
                    className="w-full rounded-lg border border-slate-200 py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>

                {docsLoading && recentDocs.length === 0 ? (
                  <div className="space-y-2">
                    {[1, 2, 3].map((i) => (
                      <div
                        key={i}
                        className="h-11 animate-pulse rounded-lg bg-slate-100"
                      />
                    ))}
                  </div>
                ) : filteredDocs.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-200 p-4 text-center text-xs text-slate-500">
                    មិនមានឯកសារ Google Docs ក្នុង Google Drive ត្រូវតាមការស្វែងរកទេ។
                  </div>
                ) : (
                  <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 rounded-lg border border-slate-200">
                    {filteredDocs.map((doc) => {
                      const isConnected = connectedDoc?.documentId === doc.id;
                      return (
                        <div
                          key={doc.id}
                          className={`flex items-center justify-between gap-2 px-3 py-2.5 transition-colors ${
                            isConnected ? "bg-blue-50/60" : "hover:bg-slate-50"
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <FileText className="h-3.5 w-3.5 shrink-0 text-blue-700" />
                              <span className="truncate text-xs font-medium text-slate-900">
                                {doc.name}
                              </span>
                            </div>
                            <div className="mt-0.5 pl-5 text-[11px] tabular-nums text-slate-500">
                              {formatIsoDate(doc.modifiedTime)}
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={() => handleConnectGoogleDoc(doc.id)}
                            disabled={docsLoading}
                            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                              isConnected
                                ? "bg-blue-700 text-white"
                                : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
                            }`}
                          >
                            {isConnected ? "កំពុងភ្ជាប់" : "ជ្រើសរើស"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </aside>
      </div>

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title ?? ""}
        description={confirmState?.description ?? ""}
        previewText={confirmState?.previewText}
        confirmLabel={confirmState?.confirmLabel}
        tone={confirmState?.tone}
        isLoading={confirmBusy}
        onConfirm={handleExecuteConfirm}
        onCancel={() => {
          if (!confirmBusy) setConfirmState(null);
        }}
      />
    </div>
  );
};
