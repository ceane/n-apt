import React, {
  createContext,
  useContext,
  useCallback,
  useState,
  useEffect,
  useMemo,
  useRef,
  Dispatch,
  SetStateAction,
} from "react";
import { useAppDispatch, useAppSelector } from "@n-apt/redux";
import { setAlgorithm } from "@n-apt/redux/slices/demodSlice";
import { setSignalAreaAndRange } from "@n-apt/redux/slices/spectrumSlice";
import { useSpectrumStore } from "@n-apt/spectrum/public/useSpectrumStore";
import { registerActiveAcquisitionOperation } from "@n-apt/spectrum/public/activeAcquisitionOperations";
import {
  useAudioExtraction,
  AudioPlaybackHandle,
} from "@n-apt/demodulation/hooks/useAudioExtraction";
import { useAudioDemodFM } from "@n-apt/demodulation/hooks/useAudioDemodFM";
import { useAPTImageDemod } from "@n-apt/demodulation/hooks/useAPTImageDemod";
import { useAPTAudioDemod } from "@n-apt/demodulation/hooks/useAPTAudioDemod";
import type { DemodAlgorithm } from "@n-apt/demodulation/utils/demodProcessors";
import {
  AUDIO_SURVEY_STORAGE_CAP_BYTES,
  AUDIO_SURVEY_STORAGE_HARD_CAP_BYTES,
  DEFAULT_AUDIO_SURVEY_CONFIG,
  AUDIO_SURVEY_SAMPLE_RATE_HZ,
  type CandidateRecord,
  type AudioSurveyReferenceLabel,
  type AudioSurveyDecoderStrategy,
  type AudioSurveySourceMode,
  type SurveyChannelRange,
  type SurveyJobState,
} from "@n-apt/demodulation/survey/audioSurveyModel";
import {
  audioSurveyRepository,
  estimateAudioSurveyArtifactBytes,
  type AudioSurveyArtifact,
  type AudioSurveyStorageUsage,
} from "@n-apt/demodulation/survey/audioSurveyStorage";
import { AudioSurveyRunner } from "@n-apt/demodulation/survey/audioSurveyRunner";
import {
  createLiveAudioSurveySource,
  createReplayAudioSurveySource,
} from "@n-apt/demodulation/survey/audioSurveyFrameSources";
import { captureAudioSurveyStimulusPair } from "@n-apt/demodulation/survey/audioSurveyStimulusCapture";
import {
  AudioSurveyTrainer,
  type AudioSurveyTrainingState,
} from "@n-apt/demodulation/survey/audioSurveyTraining";
import {
  loadAudioSurveyPythonArtifact,
  type AudioSurveyPythonArtifactFiles,
} from "@n-apt/demodulation/survey/audioSurveyPythonArtifact";
import {
  predictTimeDomainAudio,
  type TimeDomainDemodModel,
} from "@n-apt/demodulation/survey/audioSurveyMl";
import {
  createAudioSurveyNeuralDemodulator,
  createAudioSurveyOnnxNeuralDemodulator,
  isAudioSurveyNeuralModelReady,
  shouldResetAudioSurveyNeuralStream,
  type AudioSurveyOnnxNeuralDemodulator,
  type AudioSurveyNeuralFrameIdentity,
} from "@n-apt/demodulation/survey/audioSurveyLiveDemod";
import type { AudioSurveyNeuralBackend } from "@n-apt/demodulation/survey/audioSurveyLiveDemod";
import {
  TimeDomainOnnxDemodStream,
  createAudioSurveyOnnxRuntime,
} from "@n-apt/demodulation/survey/audioSurveyOnnxRuntime";
import {
  setSourceMode,
  setStitchPaused,
  triggerStitch,
} from "@n-apt/redux/slices/waterfallSlice";
import {
  demodFrameRuntime,
  fileFrameRuntime,
  subscribeFrameRuntime,
  getLiveFrameRefForSource,
} from "@n-apt/app/infrastructure/visualization/frameRuntime";
import { acquireStreamDeliveryDemand } from "@n-apt/app/infrastructure/streams/streamDeliveryDemand";
import {
  resolveDemodSourceRange,
  syncDemodSpanFromSourceContext,
} from "@n-apt/redux/thunks/demodThunks";
import { useInitialDemodTune } from "@n-apt/demodulation/context/useInitialDemodTune";
import {
  Node,
  Edge,
  OnNodesChange,
  OnEdgesChange,
  useNodesState,
  useEdgesState,
} from "@xyflow/react";
import {
  adaptDemodFlowForSourceMode,
  buildDemodFlowGraph,
  resolveDemodCaptureRange,
  serializeDemodFlow,
} from "@n-apt/demodulation/react-flow/flows";
import { AnalysisSession, AnalysisType } from "@n-apt/consts/types";
import type { CaptureQualityAssessment } from "@n-apt/features/capture/quality";
import type { VisionPreset } from "@n-apt/demodulation/vision/visionModel";
import { NaptSpikeDetectionResult } from "@n-apt/demodulation/utils/naptSpikeDetection";
import {
  DemodFlowContext,
  type DemodFlowContextValue,
} from "@n-apt/demodulation/context/DemodFlowContext";
import {
  DemodAnalysisContext,
  type DemodAnalysisContextValue,
} from "@n-apt/demodulation/context/DemodAnalysisContext";
import {
  DemodAudioContext,
  type DemodAudioContextValue,
} from "@n-apt/demodulation/context/DemodAudioContext";

// Bump the key after changing the default graph/layout contract so an old
// persisted template cannot resurrect the pre-fix flow on first entry.
const DEMOD_FLOW_SESSION_KEY = "n-apt:demod-flow:v5";
const EMPTY_SELECTED_REPLAY_FILES: Array<{ id: string; name: string }> = [];

const addReadinessNodeToStoredFlow = (
  stored: { nodes: Node[]; edges: Edge[] },
  fallback: { nodes: Node[]; edges: Edge[] },
) => {
  const fallbackChannel = fallback.nodes.find((node) => node.id === "channel");
  const hasLiveReferenceCaptureFlow =
    Boolean(fallbackChannel) &&
    stored.nodes.some((node) => node.id === "signal-config") &&
    stored.nodes.some((node) => node.id === "stimulus");
  let nodes = stored.nodes;
  let edges = stored.edges;

  // Older saved graphs can retain channel edges after the node was removed.
  // Restore the standard Channels node so the route can show its real tuned range.
  if (
    hasLiveReferenceCaptureFlow &&
    fallbackChannel &&
    !nodes.some((node) => node.id === "channel")
  ) {
    nodes = [...nodes, { ...fallbackChannel, data: { ...fallbackChannel.data } }];
  }
  if (hasLiveReferenceCaptureFlow) {
    nodes = nodes.map((node) =>
      node.id === "channel"
        ? {
            ...node,
            data: {
              ...node.data,
              channelNode: true,
              channelLabels: ["A", "B", "C"],
            },
          }
        : node,
    );
    const requiredChannelEdges = [
      { id: "e-source-channel", source: "source", target: "channel", animated: true },
      { id: "e-channel-readiness", source: "channel", target: "demod-readiness", animated: true },
    ];
    for (const requiredEdge of requiredChannelEdges) {
      if (
        nodes.some((node) => node.id === requiredEdge.source) &&
        !edges.some(
          (edge) =>
            edge.source === requiredEdge.source &&
            edge.target === requiredEdge.target,
        )
      ) {
        edges = [...edges, requiredEdge];
      }
    }
  }

  const hasFmDemodFlow = nodes.some(
    (node) => node.data?.fmOptions === true || node.data?.aptAudioFlow === true,
  );
  const fmSource = nodes.find((node) => node.data?.sourceNode === true);
  const fmNode = nodes.find((node) => node.data?.fmOptions === true);
  const radioNode = nodes.find((node) => node.data?.radioOptions === true);
  if (hasFmDemodFlow && fmSource && radioNode) {
    const existingReadiness = nodes.find(
      (node) => node.id === "demod-readiness",
    );
    if (existingReadiness) {
      nodes = nodes.map((node) =>
        node.id === existingReadiness.id
          ? {
              ...node,
              data: {
                ...node.data,
                demodReadinessOptions: true,
                demodRuleSet: "fm",
              },
            }
          : node,
      );
    } else {
      const readinessTemplate = fallback.nodes.find(
        (node) => node.id === "demod-readiness",
      );
      if (readinessTemplate) {
        const anchor = fmNode ?? fmSource;
        nodes = [
          ...nodes,
          {
            ...readinessTemplate,
            position: { x: anchor.position.x + 400, y: anchor.position.y },
            data: {
              ...readinessTemplate.data,
              demodRuleSet: "fm",
            },
          },
        ];
      }
    }

    if (nodes.some((node) => node.id === "demod-readiness")) {
      const requiredEdges = [
        {
          id: "e-source-demod-readiness-migration",
          source: fmSource.id,
          target: "demod-readiness",
          animated: true,
        },
      ];
      if (!nodes.some((node) => node.data?.spanOptions === true)) {
        requiredEdges.push({
          id: "e-demod-readiness-radio-migration",
          source: "demod-readiness",
          target: radioNode.id,
          animated: true,
        });
      } else {
        edges = edges.filter(
          (edge) =>
            !(
              edge.source === "demod-readiness" &&
              edge.target === radioNode.id
            ),
        );
      }
      for (const requiredEdge of requiredEdges) {
        if (
          !edges.some(
            (edge) =>
              edge.source === requiredEdge.source &&
              edge.target === requiredEdge.target,
          )
        ) {
          edges = [...edges, requiredEdge];
        }
      }
    }
  }

  if (nodes.some((node) => node.id === "demod-readiness")) {
    return nodes === stored.nodes && edges === stored.edges
      ? stored
      : { nodes, edges };
  }

  const readinessTemplate = fallback.nodes.find(
    (node) => node.id === "demod-readiness",
  );
  const signalConfig = nodes.find((node) => node.id === "signal-config");
  const stimulus = nodes.find((node) => node.id === "stimulus");
  if (!readinessTemplate || !signalConfig || !stimulus) return { nodes, edges };

  const eligibleInputs = new Set(["signal-config", "channel", "metadata"]);
  const incomingEdges = edges.filter(
    (edge) => edge.target === "stimulus" && eligibleInputs.has(edge.source),
  );
  if (incomingEdges.length === 0) return { nodes, edges };

  const channelOrMetadata = nodes.find(
    (node) => node.id === "channel" || node.id === "metadata",
  );
  const readinessY =
    Math.max(
      signalConfig.position.y,
      channelOrMetadata?.position.y ?? -Infinity,
    ) + 500;
  const stimulusY = Math.max(stimulus.position.y, readinessY + 500);
  const downstreamIds = new Set(["stimulus"]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const edge of edges) {
      if (downstreamIds.has(edge.source) && !downstreamIds.has(edge.target)) {
        downstreamIds.add(edge.target);
        grew = true;
      }
    }
  }
  const downstreamShift = stimulusY - stimulus.position.y;
  nodes = nodes.map((node) =>
    downstreamShift !== 0 && downstreamIds.has(node.id)
      ? {
          ...node,
          position: { ...node.position, y: node.position.y + downstreamShift },
        }
      : node,
  );
  const readinessNode = {
    ...readinessTemplate,
    position: { x: stimulus.position.x, y: readinessY },
  };
  edges = edges.map((edge) =>
    edge.target === "stimulus" && eligibleInputs.has(edge.source)
      ? { ...edge, target: "demod-readiness" }
      : edge,
  );
  const readinessEdgeTemplate = fallback.edges.find(
    (edge) => edge.source === "demod-readiness" && edge.target === "stimulus",
  );
  const readinessEdge = readinessEdgeTemplate
    ? { ...readinessEdgeTemplate }
    : {
        id: "e-readiness-stimulus",
        source: "demod-readiness",
        target: "stimulus",
        animated: true,
      };

  return { nodes: [...nodes, readinessNode], edges: [...edges, readinessEdge] };
};

const readSessionFlow = (
  sourceMode: string,
  fallback: { nodes: Node[]; edges: Edge[] },
) => {
  if (typeof window === "undefined") return fallback;
  try {
    const stored = window.sessionStorage.getItem(DEMOD_FLOW_SESSION_KEY);
    if (!stored) return fallback;
    const parsed = JSON.parse(stored) as {
      sourceMode?: string;
      nodes?: Node[];
      edges?: Edge[];
    };
    if (
      parsed.sourceMode !== sourceMode ||
      !Array.isArray(parsed.nodes) ||
      !Array.isArray(parsed.edges)
    ) {
      return fallback;
    }
    return addReadinessNodeToStoredFlow(
      { nodes: parsed.nodes, edges: parsed.edges },
      fallback,
    );
  } catch {
    return fallback;
  }
};

interface DemodContextValue {
  audioPlayback: AudioPlaybackHandle;

  analysisSession: AnalysisSession;
  demodQualityStatus: Pick<CaptureQualityAssessment, "fit" | "reasons"> | null;
  setDemodQualityStatus: Dispatch<
    SetStateAction<Pick<CaptureQualityAssessment, "fit" | "reasons"> | null>
  >;
  captureAlignmentWarning: string | null;
  setCaptureAlignmentWarning: Dispatch<SetStateAction<string | null>>;
  visionPreset: VisionPreset;
  setVisionPreset: (preset: VisionPreset) => void;
  selectedBaseline: AnalysisType;
  setSelectedBaseline: (type: AnalysisType) => void;
  liveMode: boolean;
  setLiveMode: (mode: boolean) => void;
  startAnalysis: (
    type: AnalysisType,
    liveMode?: boolean,
    durationS?: number,
    scriptContent?: string,
    mediaContent?: string,
    baselineVector?: number[],
    captureLabels?: string[],
    outputDestination?: "local" | "huggingface",
  ) => string | null;
  clearAnalysis: () => void;

  audioSurveyJob: SurveyJobState | null;
  audioSurveyCandidates: CandidateRecord[];
  audioSurveyStorageUsage: AudioSurveyStorageUsage;
  audioSurveyTraining: AudioSurveyTrainingState | null;
  audioSurveyNeuralModelReady: boolean;
  audioSurveyNeuralBackend: AudioSurveyNeuralBackend;
  setAudioSurveyNeuralBackend: (backend: AudioSurveyNeuralBackend) => void;
  audioSurveyOnnxModelAvailable: boolean;
  audioSurveyOnnxLoading: boolean;
  audioSurveyError: string | null;
  startAudioSurvey: (
    sourceMode?: AudioSurveySourceMode,
    storageCapBytes?: number,
    decoderStrategy?: AudioSurveyDecoderStrategy | null,
  ) => Promise<void>;
  resumeAudioSurvey: () => Promise<void>;
  pauseAudioSurvey: () => void;
  stopAudioSurvey: () => void;
  trainAudioSurveyModel: () => Promise<void>;
  importAudioSurveyPythonModel: (
    files: AudioSurveyPythonArtifactFiles,
  ) => Promise<AudioSurveyTrainingState>;
  pauseAudioSurveyTraining: () => void;
  playAudioSurveyArtifact: (artifactId: string) => Promise<void>;
  playAudioSurveyCandidate: (candidateId: string) => Promise<void>;
  recordAudioSurveyStimulusReference: (input: {
    captureId: string;
    pcmData: Float32Array;
    pcmSampleRateHz: number;
    startedAtMs?: number;
    liveCapture?: Promise<{
      pcmData: Float32Array;
      pcmSampleRateHz: number;
    }>;
    startPlayback?: () => Promise<number> | number;
    audioSignalLabel?: AudioSurveyReferenceLabel;
    labels?: string[];
  }) => Promise<AudioSurveyArtifact | null>;

  // FM demodulation state
  selectedAlgorithm: DemodAlgorithm;
  setSelectedAlgorithm: (algorithm: DemodAlgorithm) => void;

  // React Flow state
  nodes: Node[];
  edges: Edge[];
  onNodesChange: OnNodesChange;
  onEdgesChange: OnEdgesChange;
  setNodes: Dispatch<SetStateAction<Node[]>>;
  setEdges: Dispatch<SetStateAction<Edge[]>>;
  clearFlow: () => void;
  setFlow: (flowId: string, customNodes?: Node[], customEdges?: Edge[]) => void;
  flowVersion: number;

  fileCapturedRange: { min: number; max: number } | null;
  naptDetectionResult: NaptSpikeDetectionResult | null;
  detectNaptSpikes: (
    iqData: Uint8Array,
    sampleRate: number,
    frameCenterFrequencyHz?: number | null,
  ) => NaptSpikeDetectionResult | null;
}

export const DemodContext = createContext<DemodContextValue | null>(null);

export const useDemod = () => {
  const context = useContext(DemodContext);
  if (!context) throw new Error("useDemod must be used within a DemodProvider");
  return context;
};

// Keep the screen awake while pairing when supported. Browsers release
// this lock when hidden, so request it again when the page returns.
function keepScreenAwakeDuringPairing(): () => void {
  if (!navigator.wakeLock) return () => {};
  let active = true;
  let pending = false;
  let lock: WakeLockSentinel | undefined;
  const requestLock = async () => {
    if (!active || document.hidden || pending || (lock && !lock.released)) return;
    pending = true;
    try {
      const acquired = await navigator.wakeLock.request("screen");
      if (active && !document.hidden) lock = acquired;
      else await acquired.release();
    } catch {
      // Screen wake locks are optional; acquisition can proceed without one.
    } finally {
      pending = false;
    }
  };
  document.addEventListener("visibilitychange", requestLock);
  void requestLock();
  return () => {
    active = false;
    document.removeEventListener("visibilitychange", requestLock);
    void lock?.release().catch(() => {});
  };
}

export const DemodProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const reduxDispatch = useAppDispatch();
  const [analysisSession, setAnalysisSession] = useState<AnalysisSession>({
    state: "idle",
  });
  const [demodQualityStatus, setDemodQualityStatus] = useState<Pick<
    CaptureQualityAssessment,
    "fit" | "reasons"
  > | null>(null);
  const [captureAlignmentWarning, setCaptureAlignmentWarning] = useState<string | null>(null);
  const [selectedBaseline, setSelectedBaseline] =
    useState<AnalysisType>("audio");
  const [visionPreset, setVisionPreset] = useState<VisionPreset>("Red");
  const [selectedAlgorithm, setSelectedAlgorithm] =
    useState<DemodAlgorithm>("fm");
  const initialDemodTuneAppliedRef = useRef(false);
  const lastFileDemodFrameRef = useRef<unknown>(null);
  const initialDemodTuneTargetRef = useRef<{
    channelLabel: string;
    range: { min: number; max: number };
  } | null>(null);
  const { state, wsConnection, effectiveFrames, effectiveSdrSettings } =
    useSpectrumStore();
  const { sendCaptureCommand } = wsConnection;

  const demodState = useAppSelector((state) => state.demod) ?? {
    isListening: false,
    algorithm: "fm" as const,
  };
  const isPaused = useAppSelector((state) => state.websocket.isPaused);
  const activeSourceId = useAppSelector(
    (state) => state.websocket.activeSourceId,
  );
  const isConnected = useAppSelector((state) => state.websocket.isConnected);
  const activeSignalArea = useAppSelector(
    (state) => state.spectrum.activeSignalArea,
  );
  const reduxFrequencyRange = useAppSelector(
    (state) => state.spectrum.frequencyRange,
  );
  const websocketChannels = useAppSelector(
    (state) => state.websocket.channels,
  );
  const selectedReplayFiles = useAppSelector(
    (state) => state.waterfall?.selectedFiles ?? EMPTY_SELECTED_REPLAY_FILES,
  );
  const demodRouteChannels = useMemo(() => {
    const seen = new Set<string>();
    const sourceChannels =
      Array.isArray(effectiveFrames) && effectiveFrames.length > 0
        ? effectiveFrames
        : Array.isArray(websocketChannels)
          ? websocketChannels
          : [];
    return sourceChannels
      .filter((frame) => {
        const label = frame.label?.trim().toUpperCase();
        return label === "A" || label === "B" || label === "C";
      })
      .filter((frame) => {
        if (seen.has(frame.id)) return false;
        seen.add(frame.id);
        return true;
      });
  }, [effectiveFrames, websocketChannels]);
  const surveyChannels = useMemo<SurveyChannelRange[]>(() => {
    // The channels broadcast is the authoritative signals.yaml catalog.
    // The cached spectrum display may predate prerequisite metadata.
    const catalog = Array.isArray(websocketChannels) && websocketChannels.length > 0
      ? websocketChannels
      : Array.isArray(effectiveFrames) ? effectiveFrames : [];
    const seen = new Set<string>();
    return catalog
      .filter((frame) => frame.prerequisite_for?.["demod.audio_survey"] !== undefined)
      .map((frame) => ({
        id: frame.id,
        label: frame.label,
        minHz: frame.min_hz,
        maxHz: frame.max_hz,
        prerequisite_for: frame.prerequisite_for,
      }))
      .filter((channel) => {
        if (seen.has(channel.id)) return false;
        seen.add(channel.id);
        return true;
      });
  }, [effectiveFrames, websocketChannels]);

  const applyInitialDemodTune = useCallback(
    ({
      channelLabel,
      range,
    }: {
      channelLabel: string;
      range: { min: number; max: number };
    }) => {
      reduxDispatch(setSignalAreaAndRange({ area: channelLabel, range }));
      wsConnection.sendFrequencyRange(range);
    },
    [reduxDispatch, wsConnection.sendFrequencyRange],
  );
  useInitialDemodTune({
    isConnected,
    activeSourceId,
    sourceMode: state.sourceMode,
    channels: demodRouteChannels,
    sampleRateHz: Math.min(
      AUDIO_SURVEY_SAMPLE_RATE_HZ,
      Number.isFinite(state.sampleRateHz) && state.sampleRateHz > 0
        ? state.sampleRateHz
        : AUDIO_SURVEY_SAMPLE_RATE_HZ,
    ),
    activeSignalArea,
    frequencyRange: reduxFrequencyRange,
    onTune: applyInitialDemodTune,
  });
  const [audioSurveyJob, setAudioSurveyJob] = useState<SurveyJobState | null>(
    null,
  );
  const [audioSurveyCandidates, setAudioSurveyCandidates] = useState<
    CandidateRecord[]
  >([]);
  const [audioSurveyStorageUsage, setAudioSurveyStorageUsage] =
    useState<AudioSurveyStorageUsage>({
      usedBytes: 0,
      capBytes: AUDIO_SURVEY_STORAGE_CAP_BYTES,
      artifactCount: 0,
    });
  const [audioSurveyTraining, setAudioSurveyTraining] =
    useState<AudioSurveyTrainingState | null>(null);
  const [audioSurveyModel, setAudioSurveyModel] =
    useState<TimeDomainDemodModel | null>(null);
  const [audioSurveyOnnxModelData, setAudioSurveyOnnxModelData] =
    useState<Uint8Array | null>(null);
  const [audioSurveyNeuralBackend, setAudioSurveyNeuralBackendState] =
    useState<AudioSurveyNeuralBackend>("typescript");
  const [audioSurveyOnnxLoading, setAudioSurveyOnnxLoading] = useState(false);
  const [audioSurveyOnnxDemodState, setAudioSurveyOnnxDemodState] = useState<{
    model: TimeDomainDemodModel;
    modelData: Uint8Array;
    centerFrequencyHz: number;
    bandwidthHz: number;
    demodulator: AudioSurveyOnnxNeuralDemodulator;
  } | null>(null);
  const liveNeuralBandwidthHz = Math.max(
    2_000,
    (demodState.bandwidthKhz || 200) * 1_000,
  );
  const audioSurveyNeuralModelReady = isAudioSurveyNeuralModelReady(
    audioSurveyModel,
    audioSurveyTraining,
    {
      inputSampleRateHz: demodState.sampleRateHz ?? AUDIO_SURVEY_SAMPLE_RATE_HZ,
      channelBandwidthHz: liveNeuralBandwidthHz,
    },
  );
  const [audioSurveyError, setAudioSurveyError] = useState<string | null>(null);
  const audioSurveyOnnxModelAvailable =
    audioSurveyNeuralModelReady &&
    audioSurveyOnnxModelData instanceof Uint8Array &&
    audioSurveyOnnxModelData.byteLength > 0;
  const setAudioSurveyNeuralBackend = useCallback(
    (backend: AudioSurveyNeuralBackend) => {
      if (backend === "onnx" && !audioSurveyOnnxModelAvailable) {
        setAudioSurveyError(
          "Train a held-out-winning model with an ONNX artifact before selecting ONNX Runtime.",
        );
        return;
      }
      setAudioSurveyNeuralBackendState(backend);
      setAudioSurveyError(null);
    },
    [audioSurveyOnnxModelAvailable],
  );
  const audioSurveyRunnerRef = React.useRef<AudioSurveyRunner | null>(null);
  const audioSurveyTrainerRef = React.useRef<AudioSurveyTrainer | null>(null);
  const audioSurveyPhaseRef = React.useRef<string | null>(null);
  const audioSurveyModelPreferenceRef = React.useRef<{
    jobId: string;
    preferred: boolean;
    score?: number;
  } | null>(null);
  const audioSurveyNeuralFrameIdentityRef =
    React.useRef<AudioSurveyNeuralFrameIdentity | null>(null);

  useEffect(() => {
    if (
      isPaused ||
      !demodState.isListening ||
      !demodState.centerFreqHz ||
      !activeSourceId
    ) {
      return;
    }
    return acquireStreamDeliveryDemand(
      { sourceId: activeSourceId, mode: "rx" },
      "lossless",
    );
  }, [
    activeSourceId,
    demodState.centerFreqHz,
    demodState.isListening,
    isPaused,
  ]);

  // React Flow state moved to context for global access (e.g. sidebar templates)
  const initialFlow = useMemo(
    () => buildDemodFlowGraph(state.sourceMode || "live"),
    [state.sourceMode],
  );
  const restoredFlow = useMemo(
    () => readSessionFlow(state.sourceMode || "live", initialFlow),
    [initialFlow, state.sourceMode],
  );
  const [nodes, setNodes, onNodesChange] = useNodesState(restoredFlow.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(restoredFlow.edges);
  const [flowVersion, setFlowVersion] = useState(0);
  const flowPersistenceTimerRef = React.useRef<number | null>(null);
  const intentionalEmptyFlowRef = React.useRef(restoredFlow.nodes.length === 0);
  const previousSourceModeRef = React.useRef(state.sourceMode || "live");

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (flowPersistenceTimerRef.current !== null) {
      window.clearTimeout(flowPersistenceTimerRef.current);
    }
    flowPersistenceTimerRef.current = window.setTimeout(() => {
      try {
        window.sessionStorage.setItem(
          DEMOD_FLOW_SESSION_KEY,
          serializeDemodFlow(state.sourceMode || "live", nodes, edges),
        );
      } catch {
        // Session storage can be unavailable in private or restricted contexts.
      }
      flowPersistenceTimerRef.current = null;
    }, 250);

    return () => {
      if (flowPersistenceTimerRef.current !== null) {
        window.clearTimeout(flowPersistenceTimerRef.current);
        flowPersistenceTimerRef.current = null;
      }
    };
  }, [edges, nodes, state.sourceMode]);

  const activePlaybackMetadata = useAppSelector(
    (state) => state.waterfall.activePlaybackMetadata,
  );
  const loadedFileMetadata = useAppSelector(
    (state) => state.waterfall.loadedFileMetadata,
  );
  const [liveSourceFrame, setLiveSourceFrame] = useState<{
    center_frequency_hz?: number | null;
    sample_rate?: number | null;
  } | null>(null);

  useEffect(() => {
    if (state.sourceMode !== "live") {
      setLiveSourceFrame(null);
      return;
    }

    const liveFrameRef = getLiveFrameRefForSource(activeSourceId, "rx");
    return subscribeFrameRuntime(() => {
      const liveFrame = liveFrameRef.current;

      const next =
        liveFrame?.center_frequency_hz && liveFrame?.sample_rate
          ? {
              center_frequency_hz: liveFrame.center_frequency_hz,
              sample_rate: liveFrame.sample_rate,
            }
          : null;

      setLiveSourceFrame((prev) => {
        if (
          prev?.center_frequency_hz === next?.center_frequency_hz &&
          prev?.sample_rate === next?.sample_rate
        ) {
          return prev;
        }
        return next;
      });
    }, 50);
  }, [activeSourceId, state.sourceMode]);

  const activeLiveFrameRange = useMemo(() => {
    if (!Array.isArray(effectiveFrames) || effectiveFrames.length === 0) {
      return null;
    }

    const activeFrame =
      effectiveFrames.find(
        (frame) =>
          frame.label?.toLowerCase() === state.activeSignalArea?.toLowerCase(),
      ) ?? effectiveFrames[0];

    return activeFrame
      ? { min: activeFrame.min_hz, max: activeFrame.max_hz }
      : null;
  }, [effectiveFrames, state.activeSignalArea]);

  const demodLiveFrequencyRange = useMemo(() => {
    if (!state.frequencyRange) return activeLiveFrameRange;
    if (!activeLiveFrameRange) return state.frequencyRange;

    const overlaps =
      state.frequencyRange.max > activeLiveFrameRange.min &&
      state.frequencyRange.min < activeLiveFrameRange.max;

    return overlaps ? state.frequencyRange : activeLiveFrameRange;
  }, [activeLiveFrameRange, state.frequencyRange]);

  const sourceSyncPayload = useMemo(
    () => ({
      sourceMode: state.sourceMode,
      activePlaybackMetadata,
      loadedFileMetadata,
      selectedFiles: state.selectedFiles,
      sampleRateHz: state.sampleRateHz,
      liveFrame: liveSourceFrame,
      liveFrequencyRange: demodLiveFrequencyRange,
      liveSdrSettings: effectiveSdrSettings,
    }),
    [
      activePlaybackMetadata,
      demodLiveFrequencyRange,
      effectiveSdrSettings,
      liveSourceFrame,
      loadedFileMetadata,
      state.sampleRateHz,
      state.selectedFiles,
      state.sourceMode,
    ],
  );

  useEffect(() => {
    reduxDispatch(syncDemodSpanFromSourceContext(sourceSyncPayload));
  }, [reduxDispatch, sourceSyncPayload]);

  const fileCapturedRange = useMemo(() => {
    return resolveDemodSourceRange(sourceSyncPayload)?.range ?? null;
  }, [sourceSyncPayload]);

  useEffect(() => {
    const nextSourceMode = state.sourceMode || "live";
    const sourceModeChanged = previousSourceModeRef.current !== nextSourceMode;
    previousSourceModeRef.current = nextSourceMode;

    // Source-specific nodes are not interchangeable: adapt only that node so
    // switching sources does not discard the flow selected by the user.
    if (sourceModeChanged || nodes.length === 0) {
      if (
        !sourceModeChanged &&
        nodes.length === 0 &&
        intentionalEmptyFlowRef.current
      ) {
        intentionalEmptyFlowRef.current = false;
        return;
      }
      const nextFlow =
        nodes.length === 0
          ? buildDemodFlowGraph(nextSourceMode)
          : adaptDemodFlowForSourceMode({ nodes, edges }, nextSourceMode);
      setNodes(nextFlow.nodes);
      setEdges(nextFlow.edges);
      setFlowVersion((v) => v + 1);
    }
  }, [edges, nodes, setEdges, setNodes, state.sourceMode]);

  const clearFlow = useCallback(() => {
    intentionalEmptyFlowRef.current = true;
    setNodes([]);
    setEdges([]);
    setFlowVersion((v) => v + 1);
  }, [setEdges, setNodes]);

  const setFlow = useCallback(
    (_flowId: string, customNodes?: Node[], customEdges?: Edge[]) => {
      if (customNodes && customEdges) {
        const adapted = adaptDemodFlowForSourceMode(
          { nodes: customNodes, edges: customEdges },
          state.sourceMode || "live",
        );

        const sameNodes =
          nodes.length === adapted.nodes.length &&
          nodes.every((node, index) => {
            const next = adapted.nodes[index];
            return (
              node.id === next.id &&
              node.type === next.type &&
              JSON.stringify(node.data) === JSON.stringify(next.data)
            );
          });
        const sameEdges =
          edges.length === adapted.edges.length &&
          edges.every((edge, index) => {
            const next = adapted.edges[index];
            return (
              edge.id === next.id &&
              edge.source === next.source &&
              edge.target === next.target
            );
          });

        // Selecting the active template again must not replace measured/layout
        // positions with its raw coordinates. Preserve the stable graph and
        // avoid triggering another asynchronous layout/FOUC cycle.
        if (sameNodes && sameEdges) return;

        setNodes(adapted.nodes);
        setEdges(adapted.edges);
        // Increment flow version to force layout re-trigger
        setFlowVersion((v) => v + 1);
        return;
      }
      // Fallback or preset logic can go here if needed
    },
    [setNodes, setEdges, state.sourceMode],
  );

  const liveNeuralCenterFrequencyHz =
    demodState.bandwidthCenterFreqHz ?? demodState.centerFreqHz ?? 0;
  const liveNeuralDemodulator = useMemo(() => {
    if (!audioSurveyNeuralModelReady || !audioSurveyModel) return null;
    return createAudioSurveyNeuralDemodulator({
      model: audioSurveyModel,
      centerFrequencyHz: liveNeuralCenterFrequencyHz,
      bandwidthHz: liveNeuralBandwidthHz,
    });
  }, [
    audioSurveyModel,
    audioSurveyNeuralModelReady,
    liveNeuralBandwidthHz,
    liveNeuralCenterFrequencyHz,
  ]);

  useEffect(() => {
    if (
      demodState.algorithm !== "neural" ||
      audioSurveyNeuralBackend !== "onnx" ||
      !audioSurveyOnnxModelAvailable ||
      !audioSurveyModel ||
      !audioSurveyOnnxModelData
    ) {
      setAudioSurveyOnnxLoading(false);
      setAudioSurveyOnnxDemodState(null);
      return;
    }

    let cancelled = false;
    let ownedDemodulator: AudioSurveyOnnxNeuralDemodulator | null = null;
    setAudioSurveyOnnxLoading(true);
    setAudioSurveyOnnxDemodState(null);
    void createAudioSurveyOnnxNeuralDemodulator({
      model: audioSurveyModel,
      onnxModelData: audioSurveyOnnxModelData,
      centerFrequencyHz: liveNeuralCenterFrequencyHz,
      bandwidthHz: liveNeuralBandwidthHz,
    })
      .then((demodulator: AudioSurveyOnnxNeuralDemodulator) => {
        if (cancelled) {
          void demodulator.dispose();
          return;
        }
        ownedDemodulator = demodulator;
        setAudioSurveyOnnxDemodState({
          model: audioSurveyModel,
          modelData: audioSurveyOnnxModelData,
          centerFrequencyHz: liveNeuralCenterFrequencyHz,
          bandwidthHz: liveNeuralBandwidthHz,
          demodulator,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setAudioSurveyError(
          error instanceof Error ? error.message : String(error),
        );
        setAudioSurveyNeuralBackendState("typescript");
      })
      .finally(() => {
        if (!cancelled) setAudioSurveyOnnxLoading(false);
      });

    return () => {
      cancelled = true;
      ownedDemodulator?.reset();
      if (ownedDemodulator) void ownedDemodulator.dispose();
    };
  }, [
    audioSurveyNeuralBackend,
    demodState.algorithm,
    audioSurveyOnnxModelAvailable,
    audioSurveyModel,
    audioSurveyOnnxModelData,
    liveNeuralBandwidthHz,
    liveNeuralCenterFrequencyHz,
  ]);

  const currentOnnxDemodState = audioSurveyOnnxDemodState;
  const liveOnnxNeuralDemodulator =
    currentOnnxDemodState !== null &&
    currentOnnxDemodState.model === audioSurveyModel &&
    currentOnnxDemodState.modelData === audioSurveyOnnxModelData &&
    currentOnnxDemodState.centerFrequencyHz === liveNeuralCenterFrequencyHz &&
    currentOnnxDemodState.bandwidthHz === liveNeuralBandwidthHz
      ? currentOnnxDemodState.demodulator
      : null;

  const fmDemod = useAudioDemodFM({
    targetSampleRate: 48000,
    bufferSize: 4096,
    centerFrequency:
      demodState.bandwidthCenterFreqHz ?? demodState.centerFreqHz ?? 0,
    bandwidth: (demodState.bandwidthKhz || 200) * 1000,
    algorithm:
      demodState.algorithm === "am"
        ? "am"
        : demodState.algorithm === "fmDiscriminator"
          ? "fmDiscriminator"
          : "fm",
  });
  const aptImageDemod = useAPTImageDemod({
    targetSampleRate: 48000,
    bufferSize: 4096,
    centerFrequency:
      demodState.bandwidthCenterFreqHz ?? demodState.centerFreqHz ?? 0,
    bandwidth: (demodState.bandwidthKhz || 200) * 1000,
  });
  const aptAudioDemod = useAPTAudioDemod({
    targetSampleRate: 48000,
    bufferSize: 4096,
    centerFrequency:
      demodState.bandwidthCenterFreqHz ?? demodState.centerFreqHz ?? 0,
    bandwidth: (demodState.bandwidthKhz || 200) * 1000,
  });
  const {
    processIQData: processFmIQData,
    playAudio: playFmAudio,
    stopAudio: stopFmAudio,
  } = fmDemod;
  const {
    processIQData: processAptImageIQData,
    playAudio: playAptImageAudio,
    stopAudio: stopAptImageAudio,
  } = aptImageDemod;
  const {
    processIQData: processAptAudioIQData,
    playAudio: playAptAudio,
    stopAudio: stopAptAudio,
    detectSpikes: _detectNaptSpikes,
  } = aptAudioDemod;

  const refreshAudioSurveySnapshot = useCallback(
    async (jobId?: string, capBytes = AUDIO_SURVEY_STORAGE_CAP_BYTES) => {
      try {
        const [candidates, usage] = await Promise.all([
          jobId
            ? audioSurveyRepository.listCandidates(jobId)
            : Promise.resolve([]),
          audioSurveyRepository.getStorageUsage(capBytes),
        ]);
        if (jobId) setAudioSurveyCandidates(candidates);
        setAudioSurveyStorageUsage(usage);
      } catch (error) {
        setAudioSurveyError(
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    [],
  );

  const handleAudioSurveyJobUpdated = useCallback(
    (job: SurveyJobState) => {
      setAudioSurveyJob(job);
      void refreshAudioSurveySnapshot(job.id, job.config.storageCapBytes);
      if (job.status !== "running") return;
      if (audioSurveyPhaseRef.current === job.checkpoint.sourcePhase) return;
      audioSurveyPhaseRef.current = job.checkpoint.sourcePhase;
      if (job.checkpoint.sourcePhase === "replay") {
        if (selectedReplayFiles.length > 0) {
          reduxDispatch(setSourceMode("file"));
          reduxDispatch(setStitchPaused(false));
          reduxDispatch(triggerStitch());
        }
      } else {
        reduxDispatch(setSourceMode("live"));
      }
    },
    [refreshAudioSurveySnapshot, reduxDispatch, selectedReplayFiles.length],
  );

  const createAudioSurveyRunner = useCallback(() => {
    if (surveyChannels.length === 0) {
      throw new Error(
        "Configured audio survey prerequisite channel ranges are not available yet",
      );
    }
    return new AudioSurveyRunner({
      channels: surveyChannels,
      sources: {
        live: createLiveAudioSurveySource({
          getSourceId: () => activeSourceId,
          sendFrequencyRange: (range: any) =>
            wsConnection.sendFrequencyRange(range),
        }),
        replay:
          selectedReplayFiles.length > 0
            ? createReplayAudioSurveySource()
            : null,
      },
      onJobUpdated: handleAudioSurveyJobUpdated,
      onCandidateUpdated: (candidate: CandidateRecord) => {
        const preference = audioSurveyModelPreferenceRef.current;
        const nextCandidate =
          preference && preference.jobId === candidate.jobId
            ? {
                ...candidate,
                demodulationModelPreferred: preference.preferred,
                ...(preference.score === undefined
                  ? {}
                  : { demodulationModelScore: preference.score }),
              }
            : candidate;
        if (nextCandidate !== candidate) {
          void audioSurveyRepository.saveCandidate(nextCandidate);
        }
        setAudioSurveyCandidates((current) => {
          const index = current.findIndex(
            (item) => item.id === nextCandidate.id,
          );
          const next = current.slice();
          if (index >= 0) next[index] = nextCandidate;
          else next.push(nextCandidate);
          return next.sort((left, right) => right.score - left.score);
        });
      },
    });
  }, [
    activeSourceId,
    handleAudioSurveyJobUpdated,
    selectedReplayFiles.length,
    surveyChannels,
    wsConnection,
  ]);

  const trackAudioSurveyRun = useCallback(
    (
      runner: AudioSurveyRunner,
      jobId: string,
      sourceMode: AudioSurveySourceMode,
    ) => {
      // Combined runs can move from replay into live RF. Keep one lease across
      // the entire runner promise so a route change cannot pause between phases.
      const release =
        sourceMode === "replay"
          ? null
          : registerActiveAcquisitionOperation(
              "live-audio-survey",
              activeSourceId,
            );
      return runner.start(jobId).finally(() => release?.());
    },
    [activeSourceId],
  );

  const startAudioSurvey = useCallback(
    async (
      sourceMode: AudioSurveySourceMode = "combined",
      storageCapBytes = DEFAULT_AUDIO_SURVEY_CONFIG.storageCapBytes,
      decoderStrategy: AudioSurveyDecoderStrategy | null = null,
    ) => {
      const releaseActiveRun =
        sourceMode === "replay"
          ? null
          : registerActiveAcquisitionOperation(
              "live-audio-survey",
              activeSourceId,
            );
      try {
        setAudioSurveyError(null);
        setAudioSurveyModel(null);
        setAudioSurveyOnnxModelData(null);
        setAudioSurveyNeuralBackendState("typescript");
        setAudioSurveyTraining(null);
        audioSurveyModelPreferenceRef.current = null;
        audioSurveyNeuralFrameIdentityRef.current = null;
        const runner = createAudioSurveyRunner();
        audioSurveyRunnerRef.current = runner;
        audioSurveyPhaseRef.current = null;
        const job = await runner.createJob({
          ...DEFAULT_AUDIO_SURVEY_CONFIG,
          sourceMode,
          decoderStrategy,
          storageCapBytes: Math.max(
            32_000_000,
            Math.min(AUDIO_SURVEY_STORAGE_HARD_CAP_BYTES, storageCapBytes),
          ),
        });
        setAudioSurveyJob(job);
        void runner
          .start(job.id)
          .finally(() => releaseActiveRun?.())
          .catch((error: unknown) => {
            setAudioSurveyError(
              error instanceof Error ? error.message : String(error),
            );
          });
      } catch (error) {
        releaseActiveRun?.();
        setAudioSurveyError(
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    [activeSourceId, createAudioSurveyRunner],
  );

  const resumeAudioSurvey = useCallback(async () => {
    try {
      setAudioSurveyError(null);
      let job = audioSurveyJob;
      if (!job) {
        job =
          (await audioSurveyRepository.listJobs()).find(
            (candidate: any) =>
              candidate.status === "paused" || candidate.status === "ready",
          ) ?? null;
      }
      if (!job)
        throw new Error("There is no paused audio survey job to resume");
      const runner = createAudioSurveyRunner();
      audioSurveyRunnerRef.current = runner;
      audioSurveyPhaseRef.current = null;
      void trackAudioSurveyRun(runner, job.id, job.config.sourceMode)
        .then(setAudioSurveyJob)
        .catch((error: unknown) => {
          setAudioSurveyError(
            error instanceof Error ? error.message : String(error),
          );
        });
    } catch (error) {
      setAudioSurveyError(
        error instanceof Error ? error.message : String(error),
      );
    }
  }, [audioSurveyJob, createAudioSurveyRunner, trackAudioSurveyRun]);

  const pauseAudioSurvey = useCallback(() => {
    audioSurveyRunnerRef.current?.pause();
  }, []);

  const stopAudioSurvey = useCallback(() => {
    const jobId = audioSurveyJob?.id;
    const stop = async () => {
      try {
        const runner = audioSurveyRunnerRef.current;
        const job = runner
          ? await runner.stop(jobId)
          : jobId
            ? await audioSurveyRepository.getJob(jobId)
            : undefined;
        if (job) {
          const stopped = {
            ...job,
            status: "stopped" as const,
            updatedAt: Date.now(),
          };
          await audioSurveyRepository.saveJob(stopped);
          setAudioSurveyJob(stopped);
        }
      } catch (error) {
        setAudioSurveyError(
          error instanceof Error ? error.message : String(error),
        );
      }
    };
    void stop();
  }, [audioSurveyJob]);

  const trainAudioSurveyModel = useCallback(async () => {
    const job = audioSurveyJob;
    if (!job) {
      setAudioSurveyError(
        "Run or resume a survey before starting local training",
      );
      return;
    }
    setAudioSurveyError(null);
    const trainer = new AudioSurveyTrainer({
      totalEpochs: 30,
      storageCapBytes: job.config.storageCapBytes,
      onStateUpdated: setAudioSurveyTraining,
    });
    audioSurveyTrainerRef.current = trainer;
    const state = await trainer.start(job.id);
    setAudioSurveyTraining(state);
    if (state.status === "failed" && state.error)
      setAudioSurveyError(state.error);
    if (state.status === "completed") {
      const trainedArtifact = await audioSurveyRepository.getArtifact(
        `${job.id}:audio-demod-training`,
      );
      const trainedPayload = trainedArtifact?.payload as
        | {
            artifactType?: string;
            model?: TimeDomainDemodModel;
            onnxModelData?: unknown;
          }
        | undefined;
      const hasTrainedModel =
        trainedPayload?.artifactType === "audio-survey-trained-model";
      setAudioSurveyModel(
        hasTrainedModel ? (trainedPayload?.model ?? null) : null,
      );
      setAudioSurveyOnnxModelData(
        hasTrainedModel &&
          trainedPayload?.onnxModelData instanceof Uint8Array &&
          trainedPayload.onnxModelData.byteLength > 0
          ? trainedPayload.onnxModelData.slice()
          : null,
      );
      const candidates = await audioSurveyRepository.listCandidates(job.id);
      const relativeScore =
        state.modelRmse !== undefined &&
        state.dspRmse !== undefined &&
        state.dspRmse > 0
          ? Math.max(0, 1 - state.modelRmse / state.dspRmse)
          : undefined;
      audioSurveyModelPreferenceRef.current = {
        jobId: job.id,
        preferred: state.modelPreferred === true,
        ...(relativeScore === undefined ? {} : { score: relativeScore }),
      };
      for (const candidate of candidates) {
        await audioSurveyRepository.saveCandidate({
          ...candidate,
          demodulationModelPreferred: state.modelPreferred === true,
          ...(relativeScore === undefined
            ? {}
            : { demodulationModelScore: relativeScore }),
        });
      }
    }
    await refreshAudioSurveySnapshot(job.id, job.config.storageCapBytes);
  }, [audioSurveyJob, refreshAudioSurveySnapshot]);

  const importAudioSurveyPythonModel = useCallback(
    async (files: AudioSurveyPythonArtifactFiles) => {
      const job = audioSurveyJob;
      if (!job) {
        throw new Error(
          "Start or restore an audio survey before loading a Python model",
        );
      }
      setAudioSurveyError(null);
      try {
        const imported = await loadAudioSurveyPythonArtifact(files, job.id);
        const payload = {
          artifactType: "audio-survey-trained-model",
          state: imported.training,
          model: imported.model,
          onnxModelData: imported.modelData,
          sourceArtifactIds: [],
          seed: 1729,
          maxTrainingSamples: imported.model.trainingSamples,
          learningRate: 0,
          pythonArtifact: {
            modelSha256: imported.modelSha256,
            datasetSha256: imported.datasetSha256,
          },
        };
        const artifact: AudioSurveyArtifact = {
          id: `${job.id}:audio-demod-training`,
          jobId: job.id,
          kind: "model",
          sizeBytes: estimateAudioSurveyArtifactBytes(payload),
          score: imported.training.modelPreferred ? 1 : 0.5,
          createdAt: Date.now(),
          payload,
        };
        await audioSurveyRepository.saveArtifact(
          artifact,
          job.config.storageCapBytes,
        );
        setAudioSurveyModel(imported.model);
        setAudioSurveyOnnxModelData(imported.modelData.slice());
        setAudioSurveyTraining(imported.training);
        setAudioSurveyNeuralBackendState("onnx");
        audioSurveyModelPreferenceRef.current = {
          jobId: job.id,
          preferred: imported.training.modelPreferred === true,
        };
        await refreshAudioSurveySnapshot(job.id, job.config.storageCapBytes);
        return imported.training;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setAudioSurveyError(message);
        throw error;
      }
    },
    [audioSurveyJob, refreshAudioSurveySnapshot],
  );

  const pauseAudioSurveyTraining = useCallback(() => {
    audioSurveyTrainerRef.current?.pause();
  }, []);

  const playAudioSurveyArtifact = useCallback(
    async (artifactId: string) => {
      try {
        const artifact = await audioSurveyRepository.getArtifact(artifactId);
        const payload = artifact?.payload as { pcmData?: unknown } | undefined;
        if (!(payload?.pcmData instanceof Float32Array)) {
          throw new Error("This survey artifact has no playable PCM clip");
        }
        playFmAudio(payload.pcmData);
      } catch (error) {
        setAudioSurveyError(
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    [playFmAudio],
  );

  const playAudioSurveyCandidate = useCallback(
    async (candidateId: string) => {
      try {
        const candidate =
          audioSurveyCandidates.find((item) => item.id === candidateId) ??
          (audioSurveyJob
            ? (
                await audioSurveyRepository.listCandidates(audioSurveyJob.id)
              ).find((item: CandidateRecord) => item.id === candidateId)
            : undefined);
        if (!candidate)
          throw new Error(
            "Audio candidate was removed or is no longer available",
          );
        const artifacts = (
          await audioSurveyRepository.listArtifacts(candidate.jobId)
        )
          .filter(
            (artifact: AudioSurveyArtifact) =>
              artifact.candidateId === candidate.id &&
              artifact.kind === "event-clip",
          )
          .sort(
            (left: AudioSurveyArtifact, right: AudioSurveyArtifact) =>
              right.createdAt - left.createdAt,
          );
        const clip = artifacts.find((artifact: AudioSurveyArtifact) => {
          const payload = artifact.payload as {
            iqData?: unknown;
            pcmData?: unknown;
          };
          return (
            payload.iqData instanceof Uint8Array &&
            payload.pcmData instanceof Float32Array
          );
        });
        if (!clip)
          throw new Error("No retained candidate clip is available to play");
        const payload = clip.payload as {
          iqData: Uint8Array;
          iqSampleRateHz: number;
          pcmData: Float32Array;
          pcmSampleRateHz: number;
        };
        let output = payload.pcmData;
        if (candidate.demodulationModelPreferred) {
          const trainedArtifact = await audioSurveyRepository.getArtifact(
            `${candidate.jobId}:audio-demod-training`,
          );
          const trainedPayload = trainedArtifact?.payload as
            | {
                artifactType?: string;
                model?: any;
                onnxModelData?: unknown;
              }
            | undefined;
          if (
            trainedPayload?.artifactType === "audio-survey-trained-model" &&
            trainedPayload.model
          ) {
            if (
              audioSurveyNeuralBackend === "onnx" &&
              trainedPayload.onnxModelData instanceof Uint8Array &&
              trainedPayload.onnxModelData.byteLength > 0
            ) {
              const runtime = await createAudioSurveyOnnxRuntime(
                trainedPayload.onnxModelData,
              );
              try {
                const stream = new TimeDomainOnnxDemodStream(runtime, {
                  inputSampleRateHz: payload.iqSampleRateHz,
                  pcmSampleRateHz: trainedPayload.model.pcmSampleRateHz,
                });
                output = await stream.processIqChunk(payload.iqData);
                stream.reset();
              } finally {
                await runtime.release();
              }
            } else {
              output = predictTimeDomainAudio(trainedPayload.model, {
                iqData: payload.iqData,
                sampleRateHz: payload.iqSampleRateHz,
                pcmSampleRateHz: payload.pcmSampleRateHz,
                outputSampleCount: payload.pcmData.length,
              }).samples;
            }
          }
        }
        playFmAudio(output);
      } catch (error) {
        setAudioSurveyError(
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    [
      audioSurveyCandidates,
      audioSurveyJob,
      audioSurveyNeuralBackend,
      playFmAudio,
    ],
  );

  const recordAudioSurveyStimulusReference = useCallback(
    async (input: {
      captureId: string;
      pcmData: Float32Array;
      pcmSampleRateHz: number;
      startedAtMs?: number;
      liveCapture?: Promise<{
        pcmData: Float32Array;
        pcmSampleRateHz: number;
      }>;
      startPlayback?: () => Promise<number> | number;
      audioSignalLabel?: AudioSurveyReferenceLabel;
      referenceTrackId?: string;
      referenceTrackName?: string;
      labels?: string[];
    }) => {
      const resumeRunner =
        audioSurveyJob?.status === "running"
          ? audioSurveyRunnerRef.current
          : null;
      const releaseActiveAcquisition = registerActiveAcquisitionOperation(
        "audio-reference-capture",
        activeSourceId,
        { streamDeliveryPolicy: "lossless" },
      );
      const releaseWakeLock = keepScreenAwakeDuringPairing();
      let resumeAfterCapture = false;
      try {
        setAudioSurveyError(null);
        const activeRun = audioSurveyRunnerRef.current?.pauseAtBoundary();
        if (activeRun) {
          const pausedJob = await activeRun;
          resumeAfterCapture = pausedJob.status === "paused";
        }
        if (surveyChannels.length === 0) {
          throw new Error(
            "Configured audio survey prerequisite channel metadata is required for a paired stimulus capture",
          );
        }
        const centerFrequencyHz =
          demodState.bandwidthCenterFreqHz ??
          demodState.centerFreqHz ??
          ((demodLiveFrequencyRange?.min ?? 0) +
            (demodLiveFrequencyRange?.max ?? 0)) /
            2;
        const channel = surveyChannels.find(
          (candidate) =>
            centerFrequencyHz >= candidate.minHz &&
            centerFrequencyHz <= candidate.maxHz,
        );
        if (!channel) {
          const allowedLabels = surveyChannels
            .map((candidate) => candidate.label)
            .join(" or ");
          throw new Error(
            `Select a demodulation frequency in ${allowedLabels} before capturing a stimulus pair`,
          );
        }
        const algorithm =
          demodState.algorithm === "am"
            ? "am"
            : demodState.algorithm === "aptAudio" ||
                demodState.algorithm === "aptImage"
              ? "apt"
              : "fm";
        const bandwidthHz = Math.max(
          2_000,
          (demodState.bandwidthKhz || (algorithm === "am" ? 25 : 200)) * 1_000,
        );
        let job = audioSurveyJob;
        if (!job) {
          const runner = createAudioSurveyRunner();
          audioSurveyRunnerRef.current = runner;
          job = await runner.createJob({
            ...DEFAULT_AUDIO_SURVEY_CONFIG,
            sourceMode: "live",
          });
          setAudioSurveyJob(job);
        }
        const source = createLiveAudioSurveySource({
          getSourceId: () => activeSourceId,
          sendFrequencyRange: (range: any) =>
            wsConnection.sendFrequencyRange(range),
        });
        let artifact: AudioSurveyArtifact | null;
        try {
          artifact = await captureAudioSurveyStimulusPair(
            {
              ...input,
              jobId: job.id,
              centerFrequencyHz,
              bandwidthHz,
              channelId: channel.id,
              baselineAlgorithm: algorithm,
              storageCapBytes: job.config.storageCapBytes,
            },
            {
              source,
              channels: surveyChannels,
              repository: audioSurveyRepository,
              ...(input.liveCapture ? { liveCapture: input.liveCapture } : {}),
              ...(input.startPlayback
                ? { startPlayback: input.startPlayback }
                : {}),
            },
          );
        } finally {
          source.endView?.();
        }
        if (!artifact) {
          throw new Error(
            "Could not collect enough timestamp-overlapping I/Q for this stimulus",
          );
        }
        await refreshAudioSurveySnapshot(job.id, job.config.storageCapBytes);
        return artifact;
      } catch (error) {
        setAudioSurveyError(
          error instanceof Error ? error.message : String(error),
        );
        throw error;
      } finally {
        releaseWakeLock();
        releaseActiveAcquisition();
        if (resumeAfterCapture && resumeRunner && audioSurveyJob) {
          void trackAudioSurveyRun(
            resumeRunner,
            audioSurveyJob.id,
            audioSurveyJob.config.sourceMode,
          )
            .then(setAudioSurveyJob)
            .catch((error: unknown) => {
              setAudioSurveyError(
                error instanceof Error ? error.message : String(error),
              );
            });
        }
      }
    },
    [
      activeSourceId,
      audioSurveyJob,
      createAudioSurveyRunner,
      demodLiveFrequencyRange,
      demodState.algorithm,
      demodState.bandwidthCenterFreqHz,
      demodState.bandwidthKhz,
      demodState.centerFreqHz,
      refreshAudioSurveySnapshot,
      surveyChannels,
      trackAudioSurveyRun,
      wsConnection,
    ],
  );

  useEffect(() => {
    let cancelled = false;
    const restoreAudioSurvey = async () => {
      try {
        const jobs = await audioSurveyRepository.listJobs();
        let usage = await audioSurveyRepository.getStorageUsage(
          AUDIO_SURVEY_STORAGE_CAP_BYTES,
        );
        if (cancelled) return;
        setAudioSurveyStorageUsage(usage);
        const latest = jobs[0];
        if (!latest) return;
        const restored =
          latest.status === "running"
            ? { ...latest, status: "paused" as const, updatedAt: Date.now() }
            : latest;
        if (restored !== latest) await audioSurveyRepository.saveJob(restored);
        usage = await audioSurveyRepository.getStorageUsage(
          restored.config.storageCapBytes,
        );
        if (cancelled) return;
        setAudioSurveyStorageUsage(usage);
        setAudioSurveyJob(restored);
        const [candidates, trainingArtifact] = await Promise.all([
          audioSurveyRepository.listCandidates(restored.id),
          audioSurveyRepository.getArtifact(
            `${restored.id}:audio-demod-training`,
          ),
        ]);
        if (cancelled) return;
        setAudioSurveyCandidates(candidates);
        const trainingPayload = trainingArtifact?.payload as
          | {
              artifactType?: string;
              state?: AudioSurveyTrainingState;
              model?: TimeDomainDemodModel;
              onnxModelData?: unknown;
            }
          | undefined;
        if (trainingPayload?.state) {
          setAudioSurveyTraining(trainingPayload.state);
          setAudioSurveyModel(
            trainingPayload.artifactType === "audio-survey-trained-model"
              ? (trainingPayload.model ?? null)
              : null,
          );
          setAudioSurveyOnnxModelData(
            trainingPayload.artifactType === "audio-survey-trained-model" &&
              trainingPayload.onnxModelData instanceof Uint8Array &&
              trainingPayload.onnxModelData.byteLength > 0
              ? trainingPayload.onnxModelData.slice()
              : null,
          );
          if (trainingPayload.state.status === "completed") {
            const trainingState = trainingPayload.state;
            audioSurveyModelPreferenceRef.current = {
              jobId: restored.id,
              preferred: trainingState.modelPreferred === true,
              ...(trainingState.modelRmse !== undefined &&
              trainingState.dspRmse !== undefined &&
              trainingState.dspRmse > 0
                ? {
                    score: Math.max(
                      0,
                      1 - trainingState.modelRmse / trainingState.dspRmse,
                    ),
                  }
                : {}),
            };
          }
        }
      } catch {
        // IndexedDB is unavailable in some browsers and test environments.
      }
    };
    void restoreAudioSurvey();
    return () => {
      cancelled = true;
      audioSurveyRunnerRef.current?.pause();
      audioSurveyTrainerRef.current?.pause();
    };
  }, []);

  // Throttled IQ demod processing — polls the frame runtime instead of subscribing
  // to dataFrameCounter to avoid re-rendering the entire DemodProvider tree on every frame.
  // 30fps is more than sufficient for audio buffer processing.
  useEffect(() => {
    let active = true;
    let onnxErrorReported = false;

    if (isPaused) {
      demodFrameRuntime.clear();
      stopFmAudio();
      stopAptImageAudio();
      stopAptAudio();
      liveNeuralDemodulator?.reset();
      liveOnnxNeuralDemodulator?.reset();
      audioSurveyNeuralFrameIdentityRef.current = null;
      return () => {
        active = false;
      };
    }

    if (
      !demodState.isListening ||
      (state.sourceMode !== "file" && !demodState.centerFreqHz)
    ) {
      demodFrameRuntime.clear();
      liveNeuralDemodulator?.reset();
      liveOnnxNeuralDemodulator?.reset();
      audioSurveyNeuralFrameIdentityRef.current = null;
      return () => {
        active = false;
      };
    }

    if (
      demodState.algorithm === "neural" &&
      audioSurveyNeuralBackend === "onnx" &&
      !audioSurveyOnnxModelAvailable
    ) {
      demodFrameRuntime.clear();
      audioSurveyNeuralFrameIdentityRef.current = null;
      setAudioSurveyError(
        "The selected ONNX model is no longer available for this channel profile.",
      );
      setAudioSurveyNeuralBackendState("typescript");
      return () => {
        active = false;
      };
    }

    if (
      demodState.algorithm === "neural" &&
      audioSurveyNeuralBackend === "typescript" &&
      !liveNeuralDemodulator
    ) {
      demodFrameRuntime.clear();
      audioSurveyNeuralFrameIdentityRef.current = null;
      reduxDispatch(setAlgorithm("fm"));
      setAudioSurveyError(
        "Neural live decoding needs a held-out-winning model trained at this channel's width and sample rate.",
      );
      return () => {
        active = false;
      };
    }

    if (
      demodState.algorithm === "neural" &&
      audioSurveyNeuralBackend === "onnx" &&
      !liveOnnxNeuralDemodulator
    ) {
      demodFrameRuntime.clear();
      liveNeuralDemodulator?.reset();
      audioSurveyNeuralFrameIdentityRef.current = null;
      stopFmAudio();
      return () => {
        active = false;
      };
    }

    const id = setInterval(() => {
      const queue = state.sourceMode === "file"
        ? (() => {
            const frame = fileFrameRuntime.read();
            if (!frame || frame === lastFileDemodFrameRef.current) return [];
            lastFileDemodFrameRef.current = frame;
            return [frame];
          })()
        : demodFrameRuntime
            .drain()
            .filter(
              (frame) => !activeSourceId || frame.source_id === activeSourceId,
            );
      if (queue.length === 0) return;

      const batch = queue;

      for (const current of batch) {
        if (!current || !current.iq_data) continue;

        const encoding = current.iq_sample_encoding;
        const displayIqData = current.iq_data as Uint8Array;
        const demodIqData = current.demod_iq_data as Uint8Array | undefined;
        const iqData =
          demodIqData
            ? demodIqData
            : displayIqData;
        const sampleRate = current.sample_rate || 3200000;
        const frameCenterFrequencyHz = current.center_frequency_hz ?? null;

        if (demodState.algorithm === "neural") {
          const identity: AudioSurveyNeuralFrameIdentity = {
            sourceId: current.source_id,
            streamEpoch: current.stream_epoch,
            sequence: current.sequence,
            optionsRevision: current.options_revision,
            centerFrequencyHz: frameCenterFrequencyHz,
            sampleRateHz: sampleRate,
          };
          if (
            shouldResetAudioSurveyNeuralStream(
              audioSurveyNeuralFrameIdentityRef.current,
              identity,
            )
          ) {
            liveNeuralDemodulator?.reset();
            liveOnnxNeuralDemodulator?.reset();
          }
          audioSurveyNeuralFrameIdentityRef.current = identity;
          if (audioSurveyNeuralBackend === "onnx") {
            const inference = liveOnnxNeuralDemodulator?.process(
              displayIqData,
              sampleRate,
              frameCenterFrequencyHz,
            );
            void inference
              ?.then((audioData: Float32Array) => {
                if (active && audioData.length > 0) playFmAudio(audioData);
              })
              .catch((error: unknown) => {
                if (!active || onnxErrorReported) return;
                onnxErrorReported = true;
                setAudioSurveyError(
                  error instanceof Error ? error.message : String(error),
                );
                setAudioSurveyNeuralBackendState("typescript");
              });
          } else {
            const audioData = liveNeuralDemodulator?.process(
              displayIqData,
              sampleRate,
              frameCenterFrequencyHz,
            );
            if (audioData && audioData.length > 0) playFmAudio(audioData);
          }
        } else if (
          demodState.algorithm === "fm" ||
          demodState.algorithm === "fmDiscriminator" ||
          demodState.algorithm === "am"
        ) {
          const audioData = processFmIQData(
            iqData,
            sampleRate,
            frameCenterFrequencyHz,
            encoding,
          );
          if (audioData) {
            playFmAudio(audioData);
          }
        } else if (demodState.algorithm === "aptImage") {
          processAptImageIQData(
            iqData,
            sampleRate,
            frameCenterFrequencyHz,
            encoding,
          );
          playAptImageAudio();
        } else if (demodState.algorithm === "aptAudio") {
          processAptAudioIQData(
            iqData,
            sampleRate,
            frameCenterFrequencyHz,
            encoding,
          );
          playAptAudio();
        } else {
          const _exhaustive: never = demodState.algorithm;
          void _exhaustive;
        }
      }
    }, 33);

    return () => {
      active = false;
      clearInterval(id);
      demodFrameRuntime.clear();
      lastFileDemodFrameRef.current = null;
      stopFmAudio();
      stopAptImageAudio();
      stopAptAudio();
      liveNeuralDemodulator?.reset();
      liveOnnxNeuralDemodulator?.reset();
      audioSurveyNeuralFrameIdentityRef.current = null;
    };
  }, [
    demodState.isListening,
    demodState.centerFreqHz,
    demodState.algorithm,
    audioSurveyNeuralBackend,
    audioSurveyOnnxModelAvailable,
    activeSourceId,
    isPaused,
    state.sourceMode,
    processFmIQData,
    playFmAudio,
    stopFmAudio,
    processAptImageIQData,
    playAptImageAudio,
    stopAptImageAudio,
    playAptAudio,
    stopAptAudio,
    processAptAudioIQData,
    liveNeuralDemodulator,
    liveOnnxNeuralDemodulator,
    reduxDispatch,
    setAudioSurveyError,
    stopFmAudio,
  ]);

  // Listen for capture status changes from Redux
  const captureStatus = useAppSelector(
    (state) => state.websocket.captureStatus,
  );

  useEffect(() => {
    if (!captureStatus || !analysisSession.jobId ||
        captureStatus.jobId !== analysisSession.jobId) return;

    if (
      captureStatus.status === "started" &&
      (analysisSession.state as any) === "starting"
    ) {
      // Backend confirmed capture has officially started
      const receivedAtMs = Date.now();
      setAnalysisSession((prev) => ({
        ...prev,
        state: "capturing",
        jobId: captureStatus.jobId,
        // The vision progress bar uses the browser clock; the server epoch has
        // no measured offset here. Preserve the server timestamp for audio.
        startTime:
          prev.type === "vision"
            ? receivedAtMs
            : (captureStatus.timestamp ?? receivedAtMs),
      }));
    } else if (
      captureStatus.status === "done" &&
      (analysisSession.state === "analyzing" ||
        analysisSession.state === "capturing")
    ) {
      // Update analysis session with real capture result
      setAnalysisSession((prev) => {
        // Favor the requested durationS for the report to match user input,
        // but calculate server-side elapsed time as fallback.
        let finalDuration = prev.durationS ? prev.durationS * 1000 : undefined;

        // If we want the absolute truth from the server timestamps (including overhead):
        // finalDuration = (captureStatus.timestamp && prev.startTime)
        //   ? captureStatus.timestamp - prev.startTime
        //   : (prev.durationS ? prev.durationS * 1000 : undefined);

        return {
          ...prev,
          state: "result",
          result: {
            jobId: captureStatus.jobId,
            naptFilePath: captureStatus.downloadUrl ?? undefined,
            fileName: captureStatus.filename ?? undefined,
            isEphemeral: captureStatus.ephemeral || false,
            timestamp: captureStatus.timestamp ?? Date.now(),
            fileSize: captureStatus.fileSize,
            duration: finalDuration,
            sampleRateHz: prev.sampleRateHz,
            centerFrequencyHz: prev.centerFrequencyHz,
            summary:
              captureStatus.message ||
              `Capture ${captureStatus.jobId} completed successfully.`,
          },
        };
      });
    }
  }, [captureStatus, analysisSession.state, analysisSession.jobId]);

  useEffect(() => {
    const captureOrAnalysisActive =
      analysisSession.state === "starting" ||
      analysisSession.state === "capturing" ||
      analysisSession.state === "analyzing";
    if (!captureOrAnalysisActive || state.sourceMode !== "live" || isPaused) {
      return;
    }
    return registerActiveAcquisitionOperation(
      "live-reference-capture",
      activeSourceId,
    );
  }, [activeSourceId, analysisSession.state, isPaused, state.sourceMode]);

  const audioPlayback = useAudioExtraction({
    _targetSampleRate: 48000,
    _bufferSize: 4096,
    enableFiltering: true,
  });

  const [liveMode, setLiveMode] = useState(false);

  const progressTimerRef = React.useRef<NodeJS.Timeout | null>(null);

  const clearAnalysis = useCallback(() => {
    if (progressTimerRef.current) {
      clearTimeout(progressTimerRef.current);
    }
    progressTimerRef.current = null;
    setAnalysisSession({ state: "idle" });
  }, []);

  const startAnalysis = useCallback(
    (
      type: AnalysisType,
      isLive: boolean = false,
      durationSOrScriptContent: number | string = 5.0,
      scriptContentOrMediaContent?: string,
      mediaContentOrBaselineVector?: string | number[],
      baselineVector?: number[],
      captureLabels?: string[],
      outputDestination: "local" | "huggingface" = "local",
    ) => {
      const legacySignature = typeof durationSOrScriptContent === "string";
      const durationS = legacySignature ? 5.0 : durationSOrScriptContent;
      const scriptContent = legacySignature
        ? durationSOrScriptContent
        : scriptContentOrMediaContent;
      const mediaContent = legacySignature
        ? scriptContentOrMediaContent
        : typeof mediaContentOrBaselineVector === "string"
          ? mediaContentOrBaselineVector
          : undefined;
      const resolvedBaselineVector = legacySignature
        ? Array.isArray(mediaContentOrBaselineVector)
          ? mediaContentOrBaselineVector
          : baselineVector
        : baselineVector;

      const referenceCaptureRange = resolveDemodCaptureRange({
        explicitRange: state.frequencyRange,
        liveRange: demodLiveFrequencyRange,
        fileRange: fileCapturedRange,
        sampleRateHz: state.sampleRateHz,
      });
      const referenceCaptureCenterFrequencyHz = Math.round(
        (referenceCaptureRange.min + referenceCaptureRange.max) / 2,
      );

      clearAnalysis();

      const jobId = `ref_${type}_${Date.now()}`;
      setAnalysisSession({
        state: "starting",
        jobId,
        type,
        durationS,
        sampleRateHz: state.sampleRateHz,
        centerFrequencyHz: referenceCaptureCenterFrequencyHz,
        startTime: Date.now(),
        scriptContent,
        mediaContent,
        baselineVector: resolvedBaselineVector,
        outputDestination,
      });

      // Capture flow: request a real encrypted reference capture from the
      // backend; completion arrives via the websocket captureStatus stream.
      const fragments = [
        {
          minFreq: referenceCaptureRange.min,
          maxFreq: referenceCaptureRange.max,
        },
      ];

      sendCaptureCommand({
        jobId,
        sourceId: activeSourceId ?? undefined,
        fragments, // current range
        durationMode: durationS ? "timed" : "manual",
        durationS: durationS || undefined,
        fileType: ".napt",
        acquisitionMode: "whole_sample",
        encrypted: true,
        fftSize: 32768,
        fftWindow: "Hann",
        refBasedDemodBaseline:
          type === "audio"
            ? "audio_hearing"
            : ((type === "internal" ? "audio_internal" : type) as any),
        liveMode: isLive,
        captureLabels: captureLabels
          ?.map((label) => label.trim().slice(0, 80))
          .filter(Boolean)
          .slice(0, 32),
      });

      if (durationS > 0) {
        progressTimerRef.current = setTimeout(
          () => {
            setAnalysisSession((prev) => ({
              ...prev,
              state: "analyzing",
            }));
          },
          durationS * 1000 + 500,
        ); // Dynamic capture duration + 0.5s margin
      }
      return jobId;
    },
    [
      clearAnalysis,
      sendCaptureCommand,
      demodLiveFrequencyRange,
      fileCapturedRange,
      activeSourceId,
      state.frequencyRange,
      state.sampleRateHz,
    ],
  );

  const value = useMemo(
    () => ({
      audioPlayback,
      analysisSession,
      demodQualityStatus,
      setDemodQualityStatus,
      captureAlignmentWarning,
      setCaptureAlignmentWarning,
      selectedBaseline,
      setSelectedBaseline,
      visionPreset,
      setVisionPreset,
      liveMode,
      setLiveMode,
      startAnalysis,
      clearAnalysis,
      audioSurveyJob,
      audioSurveyCandidates,
      audioSurveyStorageUsage,
      audioSurveyTraining,
      audioSurveyNeuralModelReady,
      audioSurveyNeuralBackend,
      setAudioSurveyNeuralBackend,
      audioSurveyOnnxModelAvailable,
      audioSurveyOnnxLoading,
      audioSurveyError,
      startAudioSurvey,
      resumeAudioSurvey,
      pauseAudioSurvey,
      stopAudioSurvey,
      trainAudioSurveyModel,
      importAudioSurveyPythonModel,
      pauseAudioSurveyTraining,
      playAudioSurveyArtifact,
      playAudioSurveyCandidate,
      recordAudioSurveyStimulusReference,
      selectedAlgorithm,
      setSelectedAlgorithm,
      nodes,
      edges,
      onNodesChange,
      onEdgesChange,
      setNodes,
      setEdges,
      clearFlow,
      setFlow,
      flowVersion,
      fileCapturedRange,
      naptDetectionResult: aptAudioDemod.detectionResult,
      detectNaptSpikes: aptAudioDemod.detectSpikes,
    }),
    [
      audioPlayback,
      analysisSession,
      demodQualityStatus,
      captureAlignmentWarning,
      selectedBaseline,
      visionPreset,
      startAnalysis,
      clearAnalysis,
      audioSurveyJob,
      audioSurveyCandidates,
      audioSurveyStorageUsage,
      audioSurveyTraining,
      audioSurveyNeuralModelReady,
      audioSurveyNeuralBackend,
      setAudioSurveyNeuralBackend,
      audioSurveyOnnxModelAvailable,
      audioSurveyOnnxLoading,
      audioSurveyError,
      startAudioSurvey,
      resumeAudioSurvey,
      pauseAudioSurvey,
      stopAudioSurvey,
      trainAudioSurveyModel,
      importAudioSurveyPythonModel,
      pauseAudioSurveyTraining,
      playAudioSurveyArtifact,
      playAudioSurveyCandidate,
      recordAudioSurveyStimulusReference,
      selectedAlgorithm,
      nodes,
      edges,
      onNodesChange,
      onEdgesChange,
      setNodes,
      setEdges,
      clearFlow,
      setFlow,
      flowVersion,
      fileCapturedRange,
      aptAudioDemod.detectionResult,
      aptAudioDemod.detectSpikes,
    ],
  );

  const flowValue = useMemo<DemodFlowContextValue>(
    () => ({
      nodes,
      edges,
      onNodesChange,
      onEdgesChange,
      setNodes,
      setEdges,
      clearFlow,
      setFlow,
      flowVersion,
    }),
    [
      nodes,
      edges,
      onNodesChange,
      onEdgesChange,
      setNodes,
      setEdges,
      clearFlow,
      setFlow,
      flowVersion,
    ],
  );

  const analysisValue = useMemo<DemodAnalysisContextValue>(
    () => ({ analysisSession }),
    [analysisSession],
  );

  const audioValue = useMemo<DemodAudioContextValue>(
    () => ({ audioPlayback }),
    [audioPlayback],
  );

  return (
    <DemodContext.Provider value={value}>
      <DemodAnalysisContext.Provider value={analysisValue}>
        <DemodAudioContext.Provider value={audioValue}>
          <DemodFlowContext.Provider value={flowValue}>
            {children}
          </DemodFlowContext.Provider>
        </DemodAudioContext.Provider>
      </DemodAnalysisContext.Provider>
    </DemodContext.Provider>
  );
};
