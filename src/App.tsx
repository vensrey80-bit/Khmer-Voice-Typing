import { useCallback, useEffect, useState } from "react";
import {
  AudioLines,
  FileText,
  Film,
  FolderArchive,
  Maximize2,
  Mic,
  Mic2,
  Minimize2,
  Minus,
  Moon,
  PackageCheck,
  RotateCcw,
  Sun,
  Volume2,
  X,
} from "lucide-react";
import {
  DEFAULT_STORYBOARD,
  APSARA_VOICES,
  type ApsaraVoice,
  type PresetKey,
  type StoryboardProject,
} from "./data/unifiedCatalog";
import { VoiceBridgeView } from "./components/VoiceBridgeView";
import { KhmerListeningView } from "./components/KhmerListeningView";
import { KhmerVoiceTypingView } from "./components/KhmerVoiceTypingView";
import { SpeechToTextView } from "./components/SpeechToTextView";
import { ScriptWorkbenchView } from "./components/ScriptWorkbenchView";
import { StoryboardBuilderView } from "./components/StoryboardBuilderView";
import { MergedKitView } from "./components/MergedKitView";
import { buildMergedZipBlob } from "./utils/mergedTemplates";
import { discoverApsaraEndpoints, type DiscoveryState } from "./utils/ttsClient";
import {
  buildStoryboardScenesFromSpeakers,
  type SpeakerSegment,
} from "./utils/speakerBridge";
import { installUiAudioUnlocker, playNavSlideSound } from "./utils/uiSounds";

type StudioSection =
  | "voices"
  | "voice-typing"
  | "listen"
  | "stt"
  | "script"
  | "storyboard"
  | "kit";

const NAV_ITEMS: {
  id: StudioSection;
  label: string;
  sublabel: string;
  icon: typeof Mic2;
}[] = [
  {
    id: "voices",
    label: "Voice Bridge",
    sublabel: "23 Apsara Voices × VoxCPM2",
    icon: Mic2,
  },
  {
    id: "voice-typing",
    label: "Khmer Voice Typing",
    sublabel: "Whisper · ប្រុស / ស្រី · Docs",
    icon: Mic,
  },
  {
    id: "listen",
    label: "ស្តាប់ភាសាខ្មែរ",
    sublabel: "Khmer Listening Test",
    icon: Volume2,
  },
  {
    id: "stt",
    label: "សំឡេង → អត្ថបទ",
    sublabel: "Whisper · MMS · Gemini",
    icon: AudioLines,
  },
  {
    id: "script",
    label: "Script & Normalizer",
    sublabel: "Khmer Digits & Chunker",
    icon: FileText,
  },
  {
    id: "storyboard",
    label: "Video Storyboard",
    sublabel: "FFmpeg + SRT Pipeline",
    icon: Film,
  },
  {
    id: "kit",
    label: "Merged Kit",
    sublabel: "Offline Code & ZIP",
    icon: PackageCheck,
  },
];

export default function App() {
  const [theme, setTheme] = useState<"dark-3d" | "light">(() => {
    try {
      const saved = window.localStorage.getItem("apsaravox-theme");
      return saved === "light" ? "light" : "dark-3d";
    } catch {
      return "dark-3d";
    }
  });
  const [section, setSection] = useState<StudioSection>("voices");
  const [voices, setVoices] = useState<ApsaraVoice[]>(APSARA_VOICES);
  const [selectedVoiceId, setSelectedVoiceId] = useState<string>("16993");
  const [localSamples, setLocalSamples] = useState<Record<string, string>>({});
  const [project, setProject] = useState<StoryboardProject>(DEFAULT_STORYBOARD);
  const [zipLoading, setZipLoading] = useState(false);
  const [customLocalUrl, setCustomLocalUrl] = useState("http://127.0.0.1:8765");
  const [discovering, setDiscovering] = useState(false);
  const [discovery, setDiscovery] = useState<DiscoveryState>({
    localServer: null,
    webServer: null,
  });
  const [sttToTtsText, setSttToTtsText] = useState<string | undefined>(undefined);
  const [scriptPrefilledText, setScriptPrefilledText] = useState<string | undefined>(
    undefined
  );
  const [isMaximized, setIsMaximized] = useState(false);
  const [isMinimized, setIsMinimized] = useState(false);
  const [isWindowClosed, setIsWindowClosed] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem("apsaravox-theme", theme);
    } catch {
      // ignore storage error
    }
  }, [theme]);

  useEffect(() => {
    return installUiAudioUnlocker();
  }, []);

  useEffect(() => {
    const onFullscreenChange = () => {
      if (!document.fullscreenElement) {
        setIsMaximized((prev) => (prev ? false : prev));
      }
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () =>
      document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  const handleMinimizeWindow = useCallback(async () => {
    playNavSlideSound("select");
    try {
      if (document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen();
      }
    } catch {
      // ignore fullscreen exit error
    }
    setIsMaximized(false);
    setIsMinimized(true);
  }, []);

  const handleRestoreFromMinimize = useCallback(() => {
    playNavSlideSound("select");
    setIsMinimized(false);
  }, []);

  const handleToggleMaximize = useCallback(async () => {
    playNavSlideSound("select");
    setIsMinimized(false);
    if (!isMaximized) {
      setIsMaximized(true);
      try {
        if (
          document.documentElement.requestFullscreen &&
          !document.fullscreenElement
        ) {
          await document.documentElement.requestFullscreen();
        }
      } catch {
        // fallback to full-viewport CSS maximize mode inside iframe
      }
    } else {
      setIsMaximized(false);
      try {
        if (document.fullscreenElement && document.exitFullscreen) {
          await document.exitFullscreen();
        }
      } catch {
        // ignore fullscreen exit error
      }
    }
  }, [isMaximized]);

  const handleCloseWindow = useCallback(async () => {
    playNavSlideSound("select");
    try {
      if (document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen();
      }
    } catch {
      // ignore
    }
    setIsMaximized(false);
    setIsMinimized(false);
    setIsWindowClosed(true);
    try {
      if (window.opener) {
        window.close();
      }
    } catch {
      // ignore popup close error
    }
  }, []);

  const refreshDiscovery = useCallback(async () => {
    setDiscovering(true);
    try {
      const state = await discoverApsaraEndpoints(customLocalUrl);
      setDiscovery(state);
    } finally {
      setDiscovering(false);
    }
  }, [customLocalUrl]);

  useEffect(() => {
    void refreshDiscovery();
  }, [refreshDiscovery]);

  useEffect(() => {
    fetch("/api/catalog")
      .then((r) => r.json())
      .then((d) => {
        const rawVoices = d?.voicesManifest?.voices;
        if (Array.isArray(rawVoices) && rawVoices.length > 0) {
          setVoices((prev) =>
            rawVoices.map((rv: Partial<ApsaraVoice>) => {
              const existing = prev.find((p) => p.id === rv.id);
              return {
                id: rv.id || existing?.id || "",
                name: rv.name || existing?.name || "",
                language:
                  (rv.language as "Khmer" | "English") ||
                  existing?.language ||
                  "Khmer",
                gender:
                  (rv.gender as "female" | "male") ||
                  existing?.gender ||
                  "female",
                category: rv.category || existing?.category || "Standard",
                format:
                  (rv.format as "mp3" | "wav") || existing?.format || "mp3",
                filePath: rv.filePath || existing?.filePath || "",
                sampleUrl: existing?.sampleUrl || "",
                refText: rv.refText || existing?.refText || "",
                recommendedPreset: existing?.recommendedPreset || "teacher",
              };
            })
          );
        }
      })
      .catch(() => {});
  }, []);

  const handleAttachLocalSamples = (updates: Record<string, string>) => {
    setLocalSamples((prev) => ({ ...prev, ...updates }));
  };

  const handleAddSceneFromVoice = (
    voice: ApsaraVoice,
    preset: PresetKey,
    text: string
  ) => {
    const nextIdx = project.scenes.length + 1;
    setProject((prev) => ({
      ...prev,
      scenes: [
        ...prev.scenes,
        {
          id: `scene_${String(nextIdx).padStart(2, "0")}`,
          media: `assets/slide${nextIdx}.png`,
          text,
          voice: voice.name,
          preset,
          clone_mode: "continuation",
          pause_ms: 350,
          ken_burns: true,
        },
      ],
    }));
    setSection("storyboard");
  };

  const handleExportChunksToStoryboard = (
    chunks: string[],
    voiceName: string,
    preset: PresetKey
  ) => {
    setProject((prev) => ({
      ...prev,
      default_voice: voiceName,
      default_preset: preset,
      scenes: chunks.map((chunk, idx) => ({
        id: `scene_${String(idx + 1).padStart(2, "0")}`,
        media: `assets/slide${idx + 1}.png`,
        text: chunk,
        voice: voiceName,
        preset,
        clone_mode: "continuation",
        pause_ms: 350,
        ken_burns: true,
      })),
    }));
    setSection("storyboard");
  };

  const handleExportSpeakersToStoryboard = (
    segments: SpeakerSegment[],
    langView: string
  ) => {
    const scenes = buildStoryboardScenesFromSpeakers(segments, voices, langView);
    if (scenes.length === 0) return;
    setProject((prev) => ({
      ...prev,
      scenes,
    }));
    setSection("storyboard");
  };

  const handleDownloadZip = async () => {
    setZipLoading(true);
    try {
      const blob = await buildMergedZipBlob(voices, project);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "apsaravox-zero-api-kit.zip";
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setZipLoading(false);
    }
  };

  const activeNav = NAV_ITEMS.find((n) => n.id === section)!;

  if (isWindowClosed) {
    return (
      <div
        data-theme={theme}
        className="app-shell min-h-screen flex items-center justify-center p-6 bg-slate-50 text-slate-900"
      >
        <div className="bg-white border border-slate-200 rounded-2xl p-8 max-w-md w-full text-center space-y-4">
          <h1 className="text-lg font-bold text-slate-900">
            បង្អួចកម្មវិធី ApsaraVox ត្រូវបានបិទ
          </h1>
          <p className="text-xs text-slate-500">
            អ្នកអាចបើកបង្អួចកម្មវិធីឡើងវិញបានគ្រប់ពេលដោយចុចប៊ូតុងខាងក្រោម។
          </p>
          <button
            type="button"
            onClick={() => {
              playNavSlideSound("select");
              setIsMinimized(false);
              setIsWindowClosed(false);
            }}
            className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5 text-sky-300" />
            បើកកម្មវិធីឡើងវិញ
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      {isMinimized ? (
        <div
          data-theme={theme}
          className="app-shell min-h-screen flex flex-col justify-end p-4 sm:p-6 bg-slate-50 text-slate-900"
        >
          <div className="bg-white border border-slate-200 rounded-2xl px-4 py-3 max-w-lg w-full flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-bold text-slate-900 truncate">
                ApsaraVox Studio
              </div>
              <div className="text-xs text-slate-500 truncate">
                បានបង្រួម · {activeNav.label}
              </div>
            </div>

            <div
              role="group"
              aria-label="Window controls"
              className="window-controls-group shrink-0"
            >
              <button
                type="button"
                onClick={handleRestoreFromMinimize}
                className="window-control-btn window-control-btn-left text-xs font-medium whitespace-nowrap"
              >
                <RotateCcw className="w-3.5 h-3.5 text-emerald-300" />
                <span>បើកឡើងវិញ</span>
              </button>
              <button
                type="button"
                onClick={() => void handleToggleMaximize()}
                title="Maximize"
                aria-label="ពង្រីកពេញអេក្រង់ (Maximize)"
                className="window-control-btn window-control-btn-middle text-xs font-medium whitespace-nowrap"
              >
                <Maximize2 className="w-3.5 h-3.5 text-sky-300" />
              </button>
              <button
                type="button"
                onClick={() => void handleCloseWindow()}
                title="Close"
                aria-label="បិទបង្អួច (Close)"
                className="window-control-btn window-control-btn-right window-control-close text-xs font-medium whitespace-nowrap"
              >
                <X className="w-3.5 h-3.5 text-rose-300" />
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <div
        data-theme={theme}
        className={`app-shell min-h-screen flex-col lg:flex-row bg-slate-50 text-slate-900 ${
          isMinimized ? "hidden" : "flex"
        } ${isMaximized ? "fixed inset-0 z-50 overflow-y-auto" : ""}`}
      >
      {!isMaximized ? (
        <aside className="app-sidebar lg:w-64 lg:relative lg:z-20 bg-white border-b lg:border-b-0 lg:border-r border-slate-200 shrink-0 flex flex-col">
        <div className="px-5 py-4 border-b border-slate-200">
          <a
            href="/"
            className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap block"
          >
            ApsaraVox Studio
          </a>
        </div>

        <nav className="p-3.5 flex lg:flex-col gap-2.5 overflow-x-auto lg:overflow-visible">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? "page" : undefined}
                onPointerEnter={() => {
                  if (section !== item.id) {
                    playNavSlideSound("select");
                    setSection(item.id);
                  } else {
                    playNavSlideSound("hover");
                  }
                }}
                onClick={() => {
                  playNavSlideSound("select");
                  setSection(item.id);
                }}
                className={`nav-slide-btn flex items-center gap-3 px-4 py-2.5 rounded-full text-left transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? "font-semibold"
                    : ""
                }`}
              >
                <Icon
                  className={`w-4 h-4 shrink-0 ${
                    active ? "text-sky-300" : "text-slate-300"
                  }`}
                />
                <div className="min-w-0">
                  <div className="text-sm leading-tight">{item.label}</div>
                  <div className="hidden lg:block text-[11px] font-normal text-slate-300 mt-0.5">
                    {item.sublabel}
                  </div>
                </div>
              </button>
            );
          })}
        </nav>

        <div className="hidden lg:block mt-auto p-5 border-t border-slate-200 space-y-2 text-xs text-slate-500">
          <div className="font-medium text-slate-700">Zero-API Local Mode</div>
          <div className="tabular-nums">
            {voices.length} Apsara Voices · 4 VoxCPM2 Presets
          </div>
          <div className="tabular-nums">
            {project.scenes.length} Scenes · 48 kHz WAV
          </div>
        </div>
        </aside>
      ) : null}

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="app-header bg-white border-b border-slate-200 px-4 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3 sm:gap-6">
          <div className="flex items-center gap-2 text-sm min-w-0">
            <span className="hidden sm:inline text-slate-400 whitespace-nowrap">ApsaraVox</span>
            <span className="hidden sm:inline text-slate-300">/</span>
            <h1 className="font-semibold text-slate-900 truncate">
              {activeNav.label}
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() =>
                setTheme((prev) => (prev === "dark-3d" ? "light" : "dark-3d"))
              }
              aria-label={
                theme === "dark-3d"
                  ? "ប្តូរទៅផ្ទាំងពណ៌ស"
                  : "ប្តូរទៅផ្ទាំងប្រផេះក្រម៉ៅ 3D"
              }
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium whitespace-nowrap shrink-0"
            >
              {theme === "dark-3d" ? (
                <>
                  <Sun className="w-3.5 h-3.5 text-amber-300" />
                  ប្តូរទៅពណ៌ស
                </>
              ) : (
                <>
                  <Moon className="w-3.5 h-3.5 text-sky-300" />
                  ប្រផេះក្រម៉ៅ 3D
                </>
              )}
            </button>

            <button
              type="button"
              disabled={zipLoading}
              onClick={handleDownloadZip}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-700 text-white rounded-lg hover:bg-blue-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <FolderArchive className="w-3.5 h-3.5" />
              {zipLoading ? "Packaging..." : "Export Merged Kit"}
            </button>

            {/* Connected Window Controls: Minimize + Maximize/Restore + Close */}
            <div
              role="group"
              aria-label="Window controls"
              className="window-controls-group shrink-0"
            >
              <button
                type="button"
                onClick={() => void handleMinimizeWindow()}
                title="Minimize"
                aria-label="បង្រួមបង្អួច (Minimize)"
                className="window-control-btn window-control-btn-left text-xs font-medium whitespace-nowrap"
              >
                <Minus className="w-3.5 h-3.5 text-amber-300" />
                <span className="hidden sm:inline">Minimize</span>
              </button>
              <button
                type="button"
                onClick={() => void handleToggleMaximize()}
                title={isMaximized ? "Restore" : "Maximize"}
                aria-label={
                  isMaximized
                    ? "ស្តារទំហំដើម (Restore)"
                    : "ពង្រីកពេញអេក្រង់ (Maximize)"
                }
                aria-pressed={isMaximized}
                className="window-control-btn window-control-btn-middle text-xs font-medium whitespace-nowrap"
              >
                {isMaximized ? (
                  <>
                    <Minimize2 className="w-3.5 h-3.5 text-sky-300" />
                    <span className="hidden sm:inline">Restore</span>
                  </>
                ) : (
                  <>
                    <Maximize2 className="w-3.5 h-3.5 text-sky-300" />
                    <span className="hidden sm:inline">Maximize</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => void handleCloseWindow()}
                title="Close"
                aria-label="បិទបង្អួច (Close)"
                className="window-control-btn window-control-btn-right window-control-close text-xs font-medium whitespace-nowrap"
              >
                <X className="w-3.5 h-3.5 text-rose-300" />
                <span className="hidden sm:inline">Close</span>
              </button>
            </div>
          </div>
        </header>

        <main
          className={`flex-1 p-6 w-full mx-auto ${
            isMaximized ? "max-w-none" : "max-w-[1400px]"
          }`}
        >
          {section === "voices" && (
            <div key="voices" className="panel-pop-in">
              <VoiceBridgeView
                voices={voices}
                selectedVoiceId={selectedVoiceId}
                onSelectVoice={setSelectedVoiceId}
                localSamples={localSamples}
                onAttachLocalSamples={handleAttachLocalSamples}
                onAddSceneFromVoice={handleAddSceneFromVoice}
                localServerUrl={discovery.localServer?.baseUrl}
              />
            </div>
          )}

          <div
            className={section === "voice-typing" ? "panel-pop-in" : "hidden"}
          >
            <KhmerVoiceTypingView
              voices={voices}
              localServer={discovery.localServer}
              onSendToTts={(txt) => {
                setSttToTtsText(txt);
                setSection("listen");
              }}
              onSendToScriptNormalizer={(txt) => {
                setScriptPrefilledText(txt);
                setSection("script");
              }}
              onExportSpeakersToStoryboard={handleExportSpeakersToStoryboard}
            />
          </div>

          {section === "listen" && (
            <div key="listen" className="panel-pop-in">
              <KhmerListeningView
                voices={voices}
                localServerUrl={discovery.localServer?.baseUrl}
                prefilledText={sttToTtsText}
              />
            </div>
          )}

          {section === "stt" && (
            <div key="stt" className="panel-pop-in">
              <SpeechToTextView
                voices={voices}
                discovery={discovery}
                customLocalUrl={customLocalUrl}
                onChangeCustomLocalUrl={setCustomLocalUrl}
                onRefreshDiscovery={refreshDiscovery}
                discovering={discovering}
                onSendTextToTts={(txt) => {
                  setSttToTtsText(txt);
                  setSection("listen");
                }}
              />
            </div>
          )}

          {section === "script" && (
            <div key="script" className="panel-pop-in">
              <ScriptWorkbenchView
                voices={voices}
                prefilledText={scriptPrefilledText}
                onExportChunksToStoryboard={handleExportChunksToStoryboard}
              />
            </div>
          )}

          {section === "storyboard" && (
            <div key="storyboard" className="panel-pop-in">
              <StoryboardBuilderView
                project={project}
                onChangeProject={setProject}
                voices={voices}
              />
            </div>
          )}

          {section === "kit" && (
            <div key="kit" className="panel-pop-in">
              <MergedKitView
                voices={voices}
                project={project}
                onDownloadZip={handleDownloadZip}
                zipLoading={zipLoading}
              />
            </div>
          )}
        </main>
      </div>
    </div>
    </>
  );
}
