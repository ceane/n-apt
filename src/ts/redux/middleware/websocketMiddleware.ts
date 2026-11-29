import { Middleware, Dispatch } from "@reduxjs/toolkit";
import { equalValue } from "../websocketEquality";
import { clearPersistedPauseSnapshots } from "@n-apt/app/infrastructure/storage/clearPersistedPauseSnapshots";
import { loadStoredActiveSignalArea as getPersistedActiveSignalArea } from "@n-apt/spectrum/public/sourcePersistence";
import {
  setConnecting,
  setConnected,
  softDisconnect,
  setDisconnected,
  setReconnecting,
  setError,
  setOperationalError,
  updateDeviceState,
  setCaptureStatus,
  queueMessage,
  clearQueuedMessages,
  setSpectrumFrames,
  restartSettled,
  setAppliedStreamOptions,
  clearAppliedStreamOptions,
} from "../slices/websocketSlice";
import {
  setSelectedSourceId,
  setSelectionIntentSourceId,
  setPendingSourceSwitchId,
} from "../slices/sourceSelectionSlice";
import {
  setDeviceSignalAreaAndRange,
  setDeviceSdrSettingsBundle,
  setSdrSettingsBundle,
  setTxSafetyResult,
} from "../slices/spectrumSlice";
import { setMirrorIqBasebandBelowZero } from "../slices/settingsSlice";
import { setHardwareInfo } from "../slices/demodSlice";
import {
  type DeviceState,
  type SourceInfo,
  type IqRawFrameV2,
  type SpectrumFrame,
} from "@n-apt/consts/schemas/websocket";
import { scannerWorkerManager } from "@n-apt/workers/scannerWorkerManager";
import {
  processWebSocketMessageWithValidation,
  isValidChannelsMessageEnhanced,
  isValidSourceInfoMessage,
  isValidSourceStatusMessage,
  isValidSourceSdrSettingsMessage,
  isValidSignalsDefaultsMessage,
  isValidSourceErrorMessage,
  isValidActiveSourceMessage,
  isValidObject,
} from "@n-apt/validation";
import { sourceSpectrumRuntime } from "@n-apt/app/infrastructure/visualization/sourceVisualizationRuntime";
import { isMockTxSource } from "@n-apt/app/infrastructure/services/deviceCapabilities";
import {
  isSourceStreamAvailable,
  normalizeSourceDuplexMode,
  pruneRemovedSourcePauseState,
  resolveSourceModeManagement,
  shouldHoldSourceSubscription,
} from "@n-apt/app/infrastructure/streams/sourceModeManagement";
import type { StreamControlMode } from "@n-apt/app/infrastructure/streams/streamContract";
import {
  getStreamDeliveryDemandPolicy,
  subscribeStreamDeliveryDemand,
} from "@n-apt/app/infrastructure/streams/streamDeliveryDemand";
import { filterMultiplexStreamPresentationFrames } from "@n-apt/spectrum/model/multiplexStream";
import {
  createSourceModeStreamManager,
  type StreamSubscription,
  type StreamOptions,
} from "@n-apt/app/infrastructure/streams/sourceModeStreamManager";
import {
  createDeviceOptionScheduler,
  type DeviceOptionPublishMode,
} from "@n-apt/app/infrastructure/streams/deviceOptionScheduler";
import { createMultiplexedStreamTransport } from "@n-apt/app/infrastructure/streams/multiplexedStreamTransport";
import { presentationController } from "@n-apt/app/infrastructure/streams/sourcePresentationController";
import { resolveTxStandbyAnnouncement } from "@n-apt/app/infrastructure/streams/txStandbyAnnouncement";
import { demodFrameQueue } from "@n-apt/app/infrastructure/visualization/demodFrameQueue";
import {
  notifyFrameArrival,
  notifyRawIqFrameArrival,
} from "@n-apt/app/infrastructure/visualization/frameArrivalRuntime";
import { resolveMirroredDevicePanOffset } from "@n-apt/math/basebandMirror";
import {
  isRtlSdrDevice,
  MOCK_TX_MIN_MONITOR_SAMPLE_RATE_HZ,
} from "@n-apt/app/infrastructure/io/sdrSampleRateGuards";
import { CLIENT_ORIGIN_ID } from "../clientOrigin";
import {
  resolveMockTxTransmitViewCenterHz,
  resolveMockTxTransmitViewSampleRateHz,
} from "@n-apt/transmit/public/txSliderPlacement";

export { resolveMockTxTransmitViewCenterHz } from "@n-apt/transmit/public/txSliderPlacement";

type ManagedTxStreamOptions = Extract<StreamOptions, { mode: "tx" }>;

/** Stable identity attached to legacy client-originated broadcasts. */
export { CLIENT_ORIGIN_ID } from "../clientOrigin";

/**
 * Central presentation controller — single source of truth for per-source,
 * per-mode frame acceptance, pause/freeze, standby, and canvas key decisions.
 */
export const isBoundTxPreviewStandby = ({
  activeSourceId,
  boundTxSourceId,
  sourceStatus,
}: {
  activeSourceId: string | null | undefined;
  boundTxSourceId: string | null | undefined;
  sourceStatus: SourceInfo["status"];
}): boolean =>
  !!activeSourceId &&
  activeSourceId === boundTxSourceId &&
  sourceStatus === "standby";

export { decodeIqFrameEnvelope } from "@n-apt/app/infrastructure/io/iqStreamProtocol";

const isDemodEligibleLiveFrame = (frame: IqRawFrameV2): boolean =>
  !!frame?.source_id &&
  !!frame?.iq_data &&
  frame?.frame_status !== "standby" &&
  frame?.frame_status !== "transmitting" &&
  frame?.is_tx_preview !== true &&
  frame?.is_mock_tx_preview !== true;

// Tracks the requested/selected source during transition to filter out old frames
let requestedSourceId: string | null = null;
/** Keep the client frame gate aligned with the server's active-source mode. */
export const isSourceModePaused = (sourceMode: unknown): boolean =>
  sourceMode === "file";

const deriveLegacyStateFromSource = (source: SourceInfo) => {
  const sourceStatus = source.status ?? "disconnected";
  const sourceGain = source.sdr.settings.gain;
  const tunerGain =
    typeof sourceGain === "number" ? sourceGain : sourceGain?.tuner_gain;
  return {
    deviceState: sourceStatus,
    deviceLoadingReason:
      sourceStatus === "loading" || sourceStatus === "initializing"
        ? "connect"
        : null,
    backend: source.kind,
    deviceInfo: source.name,
    deviceName: source.name,
    deviceProfile: {
      // Kept for compatibility with older consumers; behavior is driven by
      // the generic source capabilities below.
      kind: source.kind,
      is_rtl_sdr: false,
      supports_approx_dbm: source.supports_approx_dbm,
      iq_format: source.iq_format,
      power_calibration: source.capabilities?.power_calibration,
    },
    maxSampleRateHz: source.sdr.max_sample_rate,
    sampleRateOptions: source.sdr.sample_rate_options,
    sampleRateHz: source.sdr.settings.sample_rate ?? null,
    sdrSettings: {
      fftSize: source.sdr.settings.fft_size,
      fftWindow: source.sdr.settings.fft_window,
      frameRate: source.sdr.settings.frame_rate,
      sampleRate: source.sdr.settings.sample_rate,
      gain: tunerGain,
      hackrfLnaGain: source.sdr.settings.hackrf_lna_gain,
      hackrfVgaGain: source.sdr.settings.hackrf_vga_gain,
      hackrfAmpEnabled: source.sdr.settings.hackrf_amp_enable,
      ppm: source.sdr.settings.ppm,
      appPpm: source.sdr.settings.app_ppm,
      useAppPpmCorrection: source.sdr.settings.use_app_ppm_correction,
      tunerAGC: source.sdr.settings.tuner_agc,
      rtlAGC: source.sdr.settings.rtl_agc,
    },
    sdrLimitMarkers: source.sdr.fft_display.markers,
  };
};

type RxDeviceOptions = Extract<StreamOptions, { mode: "rx" }>;

const resolveManagedRxFrequencyRange = ({
  centerFrequencyHz,
  sampleRateHz,
}: Pick<RxDeviceOptions, "centerFrequencyHz" | "sampleRateHz">) => {
  const span = Math.max(1, Math.round(sampleRateHz));
  const min = Math.max(0, centerFrequencyHz - span / 2);
  return { min, max: min + span };
};

/**
 * Apply the backend's effective device options to the legacy source snapshot.
 * The stream manager is the authoritative source for these values while a
 * managed stream is active; waiting for a later source_info heartbeat leaves
 * Signal Display and the next subscription one revision behind.
 */
export const resolveManagedRxDeviceOptionUpdates = ({
  sourceId,
  options,
  rootState,
  reanchorMirroredView = false,
}: {
  sourceId: string;
  options: RxDeviceOptions;
  rootState: any;
  reanchorMirroredView?: boolean;
}): {
  device: Record<string, unknown>;
  spectrum: Record<string, unknown>;
} => {
  const websocketState = rootState.websocket ?? rootState;
  const spectrumState = rootState.spectrum ?? websocketState.spectrum ?? {};
  const currentSources: SourceInfo[] = websocketState.sources ?? [];
  const sourceForPpm = currentSources.find((source) => source.id === sourceId);
  const keepAppPpm =
    options.useAppPpmCorrection === true &&
    isRtlSdrDevice({
      deviceKind: sourceForPpm?.kind,
      deviceName: sourceForPpm?.name,
    });
  const nextSources = currentSources.map((source) =>
    source.id === sourceId
      ? {
          ...source,
          sdr: {
            ...source.sdr,
            settings: {
              ...source.sdr.settings,
              center_frequency: options.centerFrequencyHz,
              sample_rate: options.sampleRateHz,
              fft_size: options.fftSize,
              ...(typeof options.fftWindow === "string"
                ? { fft_window: options.fftWindow }
                : {}),
              ...(typeof options.frameRate === "number"
                ? { frame_rate: options.frameRate }
                : {}),
              ...(typeof options.gain === "number"
                ? { gain: options.gain }
                : {}),
              ...(typeof options.maxFrameRate === "number"
                ? { max_frame_rate: options.maxFrameRate }
                : {}),
              ...(typeof options.hackrfLnaGain === "number"
                ? { hackrf_lna_gain: options.hackrfLnaGain }
                : {}),
              ...(typeof options.hackrfVgaGain === "number"
                ? { hackrf_vga_gain: options.hackrfVgaGain }
                : {}),
              ...(typeof options.hackrfAmpEnable === "boolean"
                ? { hackrf_amp_enable: options.hackrfAmpEnable }
                : {}),
              ...(typeof options.ppm === "number" ? { ppm: options.ppm } : {}),
              ...(typeof options.appPpm === "number"
                ? { app_ppm: options.appPpm }
                : {}),
              ...(typeof options.useAppPpmCorrection === "boolean"
                ? { use_app_ppm_correction: options.useAppPpmCorrection }
                : {}),
              ...(typeof options.tunerAgc === "boolean"
                ? { tuner_agc: options.tunerAgc }
                : {}),
              ...(typeof options.rtlAgc === "boolean"
                ? { rtl_agc: options.rtlAgc }
                : {}),
              ...(typeof options.offsetTuning === "boolean"
                ? { offset_tuning: options.offsetTuning }
                : {}),
              ...(typeof options.directSampling === "number"
                ? { direct_sampling: options.directSampling }
                : {}),
              ...(typeof options.tunerBandwidth === "number"
                ? { tuner_bandwidth: options.tunerBandwidth }
                : {}),
            },
          },
        }
      : source,
  );
  const activeSource = nextSources.find(
    (source) => source.id === websocketState.activeSourceId,
  );
  const activeSourceUpdates =
    activeSource && activeSource.id === sourceId
      ? deriveLegacyStateFromSource(activeSource)
      : {};
  // The selected signal area is explicit state. A managed range/sample-rate
  // update can pan a Whole Channel window across another channel; deriving
  // ownership from the new center silently changes C to A and the next
  // channel-bound reconciliation snaps the range back.
  const activeSignalArea =
    options.signalArea ??
    (spectrumState.activeSignalArea === "manual"
      ? undefined
      : spectrumState.activeSignalArea);
  const frequencyRange =
    typeof options.minFrequencyHz === "number" &&
    typeof options.maxFrequencyHz === "number" &&
    options.maxFrequencyHz > options.minFrequencyHz
      ? { min: options.minFrequencyHz, max: options.maxFrequencyHz }
      : resolveManagedRxFrequencyRange(options);
  const previousHardwareCenter = spectrumState.frequencyRange
    ? (spectrumState.frequencyRange.min + spectrumState.frequencyRange.max) / 2
    : 0;
  const previousPanOffset = Number(spectrumState.vizPanOffset ?? 0);
  const mirroredPanOffset = reanchorMirroredView
    ? resolveMirroredDevicePanOffset({
        previousHardwareRange: spectrumState.frequencyRange,
        nextHardwareRange: frequencyRange,
        // Older persisted mirrored views stored the absolute negative display
        // center at the exact negative edge of the acquisition range.
        previousPanOffsetHz:
          previousPanOffset < 0 &&
          spectrumState.frequencyRange &&
          previousPanOffset === -spectrumState.frequencyRange.max
            ? previousPanOffset - previousHardwareCenter
            : previousPanOffset,
        previousZoom: Number(spectrumState.vizZoom ?? 1),
        mirrorEnabled:
          options.mirrorSpectrumBelowZero === true ||
          (options.mirrorSpectrumBelowZero === undefined &&
            rootState.settings?.mirrorIqBasebandBelowZero === true),
      })
    : null;

  return {
    device: {
      sources: nextSources,
      ...(activeSource?.id === sourceId ? activeSourceUpdates : {}),
    },
    spectrum: {
      sampleRateHz: options.sampleRateHz,
      fftSize: options.fftSize,
      frequencyRange,
      ...(mirroredPanOffset === null
        ? {}
        : { vizPanOffset: mirroredPanOffset }),
      ...(activeSignalArea ? { activeSignalArea } : {}),
      ...(typeof options.fftWindow === "string"
        ? { fftWindow: options.fftWindow }
        : {}),
      ...(typeof options.frameRate === "number"
        ? { fftFrameRate: options.frameRate }
        : {}),
      ...(typeof options.gain === "number" ? { gain: options.gain } : {}),
      ...(typeof options.maxFrameRate === "number"
        ? { maxFrameRate: options.maxFrameRate }
        : {}),
      ...(typeof options.hackrfLnaGain === "number"
        ? { hackrfLnaGain: options.hackrfLnaGain }
        : {}),
      ...(typeof options.hackrfVgaGain === "number"
        ? { hackrfVgaGain: options.hackrfVgaGain }
        : {}),
      ...(typeof options.hackrfAmpEnable === "boolean"
        ? { hackrfAmpEnabled: options.hackrfAmpEnable }
        : {}),
      ...(typeof options.ppm === "number"
        ? { ppm: keepAppPpm ? options.appPpm ?? spectrumState.ppm : options.ppm }
        : {}),
      ...(typeof options.useAppPpmCorrection === "boolean" &&
      isRtlSdrDevice({
        deviceKind: sourceForPpm?.kind,
        deviceName: sourceForPpm?.name,
      })
        ? { useAppPpmCorrection: options.useAppPpmCorrection }
        : {}),
      ...(typeof options.tunerAgc === "boolean"
        ? { tunerAGC: options.tunerAgc }
        : {}),
      ...(typeof options.rtlAgc === "boolean"
        ? { rtlAGC: options.rtlAgc }
        : {}),
      ...(typeof options.offsetTuning === "boolean"
        ? { offsetTuning: options.offsetTuning }
        : {}),
      ...(typeof options.directSampling === "number"
        ? { directSampling: options.directSampling }
        : {}),
      ...(typeof options.tunerBandwidth === "number"
        ? { tunerBandwidth: options.tunerBandwidth }
        : {}),
      ...(typeof options.mirrorSpectrumBelowZero === "boolean"
        ? { mirrorSpectrumBelowZero: options.mirrorSpectrumBelowZero }
        : {}),
      ...(typeof options.minFrequencyHz === "number"
        ? { minFrequencyHz: options.minFrequencyHz }
        : {}),
      ...(typeof options.maxFrequencyHz === "number"
        ? { maxFrequencyHz: options.maxFrequencyHz }
        : {}),
      ...(typeof options.signalArea === "string"
        ? { signalArea: options.signalArea }
        : {}),
      ...(typeof options.originId === "string"
        ? { originId: options.originId }
        : {}),
    },
  };
};

const mapSourceStatusToDeviceState = (
  status: SourceInfo["status"],
): DeviceState => {
  return status;
};

const normalizeTxIdentity = (value: unknown): string =>
  typeof value === "string"
    ? value
        .trim()
        .toLowerCase()
        .replace(/[\s_-]+/g, "")
    : "";

const sourceMatchesTxRequest = (
  source: SourceInfo,
  data: Record<string, unknown>,
): boolean => {
  const serialNumber = normalizeTxIdentity(data.serialNumber);
  const txDevice = normalizeTxIdentity(data.txDevice);
  const sourceId = normalizeTxIdentity(source.id);
  const sourceSerial = normalizeTxIdentity(source.serial_number);
  const sourceName = normalizeTxIdentity(source.name);

  if (
    serialNumber &&
    (serialNumber === sourceId || serialNumber === sourceSerial)
  ) {
    return true;
  }

  if (txDevice && (txDevice === sourceName || txDevice === sourceId)) {
    return true;
  }

  return false;
};

/**
 * Source snapshots can briefly describe a transmitting source as connected
 * while another source is becoming active. Preserve the already-confirmed Tx
 * state for that source; an explicit source status message can still replace
 * it with the authoritative stopped state.
 */
export const preserveTransmittingSourceStatuses = (
  previousSources: SourceInfo[],
  incomingSources: SourceInfo[],
): SourceInfo[] => {
  const transmittingSourceIds = new Set(
    previousSources
      .filter((source) => source.status === "transmitting")
      .map((source) => source.id),
  );
  return incomingSources.map((source) =>
    transmittingSourceIds.has(source.id) && source.status !== "transmitting"
      ? { ...source, status: "transmitting" }
      : source,
  );
};

/** Keep the bound Tx presentation in standby across a stale Rx snapshot. */
export const preserveBoundTxStandbyStatuses = (
  _previousSources: SourceInfo[],
  incomingSources: SourceInfo[],
  txBindingSourceId?: string | null,
): SourceInfo[] => {
  if (!txBindingSourceId) return incomingSources;
  return incomingSources.map((source) =>
    source.id === txBindingSourceId &&
    source.status !== "transmitting" &&
    (source.capability === "tx" || source.capability === "tx_rx")
      ? { ...source, status: "standby", paused: false }
      : source,
  );
};

/** Resolve the immediate source status for an explicit Tx/Rx control action. */
export const resolveOptimisticTransmitStatus = ({
  enabled,
  source,
  txBindingSourceId,
}: {
  enabled: boolean;
  source: SourceInfo;
  txBindingSourceId?: string | null;
}): SourceInfo["status"] => {
  if (enabled) return "transmitting";

  // Stopping active Tx enters Tx standby so the final Tx frame remains
  // visible. A source that is already in standby, however, is leaving the
  // Tx view when its binding is cleared and must return to Rx immediately.
  if (source.status === "transmitting") {
    return resolveSourceModeManagement({ source }).isTxMode
      ? "standby"
      : "receiving";
  }
  if (source.status === "standby" && txBindingSourceId === source.id) {
    return "standby";
  }
  return "receiving";
};

const applyOptimisticTransmitStatus = (
  dispatch: Dispatch,
  getState: () => any,
  data: Record<string, unknown>,
) => {
  const enabled = data.status === "transmitting";
  const websocketState = getState().websocket;
  const currentSources: SourceInfo[] = websocketState.sources ?? [];
  if (currentSources.length === 0) {
    return;
  }

  const targetSource =
    currentSources.find((source) => sourceMatchesTxRequest(source, data)) ??
    currentSources.find(
      (source) => source.capability === "tx" || source.capability === "tx_rx",
    );
  if (!targetSource) {
    return;
  }

  const nextStatus = resolveOptimisticTransmitStatus({
    enabled,
    source: targetSource,
    txBindingSourceId:
      websocketState.sourceRouting?.bindings?.["tx-suite:tx"] ?? null,
  });
  const nextSources = currentSources.map((source) => {
    if (source.id === targetSource.id) {
      return { ...source, status: nextStatus };
    }
    if (enabled && source.status === "transmitting") {
      return { ...source, status: "receiving" as const };
    }
    return source;
  });
  const nextSourceStatuses = Object.fromEntries(
    nextSources.map((source) => [source.id, source.status]),
  );
  const activeSource =
    nextSources.find((source) => source.id === websocketState.activeSourceId) ??
    nextSources.find((source) => source.id === targetSource.id) ??
    nextSources[0] ??
    null;
  const derived = activeSource ? deriveLegacyStateFromSource(activeSource) : {};

  dispatch(
    updateDeviceState({
      sources: nextSources,
      sourceStatuses: nextSourceStatuses,
      ...derived,
    }),
  );
};

interface WebSocketInstance {
  ws: WebSocket | null;
  reconnectTimeout: number | null;
  disconnectTimeout: number | null;
  reconnectAttempts: number;
  maxReconnectAttempts: number;
  url: string;
  aesKey: CryptoKey | null;
  enabled: boolean;
  disposed: boolean;
}

// Store WebSocket instance reference in middleware closure
let wsInstance: WebSocketInstance = {
  ws: null,
  reconnectTimeout: null,
  disconnectTimeout: null,
  reconnectAttempts: 0,
  maxReconnectAttempts: 5,
  url: "",
  aesKey: null,
  enabled: false,
  disposed: false,
};

let multiplexedStreamTransport: ReturnType<
  typeof createMultiplexedStreamTransport
> | null = null;
let sourceModeStreamManager: ReturnType<
  typeof createSourceModeStreamManager
> | null = null;
let managedRxSubscription: StreamSubscription | null = null;
let managedTxSubscription: StreamSubscription | null = null;
let managedRxSourceId: string | null = null;
let managedTxSourceId: string | null = null;
let managedRxSubscribePending = false;
let managedRxSubscribePendingSourceId: string | null = null;
let managedRxStartupFrameRequestSourceId: string | null = null;
let managedRxWatchdog: {
  sourceId: string;
  timer: ReturnType<typeof setInterval>;
  lastProgress: number;
  attempts: number;
} | null = null;
const RX_STALL_TIMEOUT_MS = 5_000;
const RX_STALL_MESSAGE = "No fresh I/Q frames from the selected source.";
let managedTxSubscribePending = false;
let managedTxSubscribePendingSourceId: string | null = null;
let pendingManagedTxOptions: ManagedTxStreamOptions | null = null;
let pendingManagedRxSubscribeOverrides: Partial<
  Omit<RxDeviceOptions, "mode">
> | null = null;
let unsubscribeDeliveryDemandListener: (() => void) | null = null;
const managedRxOptionsScheduler = createDeviceOptionScheduler<StreamOptions>({
  publish: (options) => managedRxSubscription?.updateOptions(options),
  equals: (left, right) => JSON.stringify(left) === JSON.stringify(right),
});
const managedTxOptionsScheduler = createDeviceOptionScheduler<StreamOptions>({
  publish: (options) => managedTxSubscription?.updateOptions(options),
  equals: (left, right) => JSON.stringify(left) === JSON.stringify(right),
});

const installDeliveryDemandListener = (): void => {
  unsubscribeDeliveryDemandListener?.();
  unsubscribeDeliveryDemandListener = subscribeStreamDeliveryDemand(
    (key, policy) => {
      if (
        key.mode === "rx" &&
        key.sourceId === managedRxSourceId &&
        managedRxSubscription
      ) {
        managedRxSubscription.setDeliveryPolicy(policy);
      }
    },
  );
};

/**
 * Runtime-only stream ownership snapshot for integration diagnostics. This
 * deliberately exposes subscription identity and epoch, not frame payloads;
 * high-rate IQ remains in the source presentation refs.
 */
export const getManagedStreamDebugSnapshot = () => ({
  rx: {
    sourceId: managedRxSourceId,
    subscribePending: managedRxSubscribePending,
    streamEpoch: managedRxSubscription?.streamEpoch ?? null,
    hasSubscription: managedRxSubscription !== null,
    metrics: managedRxSourceId
      ? sourceModeStreamManager?.getMetrics({
          sourceId: managedRxSourceId,
          mode: "rx",
        }) ?? null
      : null,
  },
  tx: {
    sourceId: managedTxSourceId,
    subscribePending: managedTxSubscribePending,
    streamEpoch: managedTxSubscription?.streamEpoch ?? null,
    hasSubscription: managedTxSubscription !== null,
    metrics: managedTxSourceId
      ? sourceModeStreamManager?.getMetrics({
          sourceId: managedTxSourceId,
          mode: "tx",
        }) ?? null
      : null,
  },
});

// Batching for high-frequency data
let dataBatchFrame: number | null = null;
type PendingLiveFrame = { frame: IqRawFrameV2; oneShot: boolean };
let pendingDataUpdate: PendingLiveFrame[] | null = null;
let statusBatchFrame: number | null = null;
let pendingStatusUpdates: any = null;
// A cold connection can receive the first paused-preview request before the
// managed RX subscription's promise has installed its logical subscriber.
// Keep that request scoped to the intended source and replay it only after
// the subscription exists; sending the legacy request in the meantime loses
// the one-shot for the managed subscriber.
let pendingManagedRxFrameRequestSourceId: string | null = null;
let managedRxFrameRequestGeneration = 0;
let pendingManagedTxFrameRequestSourceId: string | null = null;
let pendingManagedTxPreviewOptions: ManagedTxStreamOptions | null = null;
let lastPauseCommandTime = 0;
let lastExpectedPauseState: boolean | null = null;
// Visualizer pause is a subscriber concern. Keep it separate from the
// backend's source pause bit so one browser window cannot pause another.
const subscriberPausedBySource = new Map<string, boolean>();
// Pause is an explicit user intent, so it must outlive a Fast Refresh of this
// module: a fresh module scope would otherwise resume a stream the user had
// paused. It must NOT outlive the document, though. sessionStorage keeps the
// record per tab, matching the client pause latch, so a second window never
// inherits another window's pause.
const SUBSCRIBER_PAUSE_STORAGE_KEY = "n-apt:subscriber-pause-intent";
let subscriberPauseIntentRestored = false;

/** Stamped into the record so intent cannot leak past the document that wrote it. */
type PersistedPauseIntent = {
  page: string | null;
  paused: Record<string, boolean>;
};

const pauseIntentStorage = (): Storage | null => {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
};

const clearSubscriberPauseIntent = (): void => {
  subscriberPausedBySource.clear();
  subscriberPauseIntentRestored = false;
  try {
    pauseIntentStorage()?.removeItem(SUBSCRIBER_PAUSE_STORAGE_KEY);
  } catch {
    // Best effort: a blocked store must not disturb the stream.
  }
};

/**
 * Identifies the current document. A Fast Refresh re-evaluates this module
 * inside the same document, so `timeOrigin` is unchanged and the intent is
 * re-asserted; a full reload (or a second tab) is a new document and must not
 * inherit it.
 */
const currentPageGeneration = (): string | null => {
  try {
    const origin = globalThis.performance?.timeOrigin;
    return typeof origin === "number" && Number.isFinite(origin)
      ? String(origin)
      : null;
  } catch {
    return null;
  }
};

/**
 * A persisted pause belongs to the document that wrote it. Restoring it in a
 * different document pauses a subscription whose client state starts playing:
 * the backend publishes no frames, the display strands on the Loading
 * placeholder, and the user has to toggle pause/resume twice before the stream
 * returns.
 */
export const shouldRestorePersistedPauseIntent = ({
  storedPage,
  currentPage,
}: {
  storedPage?: string | null;
  currentPage?: string | null;
}): boolean => !!storedPage && !!currentPage && storedPage === currentPage;

/**
 * Parses a persisted record into the subscriber pause map to apply, or null
 * when it is malformed or belongs to another document.
 */
export const resolvePersistedPauseIntent = ({
  raw,
  currentPage,
}: {
  raw: string | null;
  currentPage: string | null;
}): Record<string, boolean> | null => {
  if (!raw) return null;
  let parsed: Partial<PersistedPauseIntent> | null = null;
  try {
    parsed = JSON.parse(raw) as Partial<PersistedPauseIntent>;
  } catch {
    return null;
  }
  if (
    !shouldRestorePersistedPauseIntent({
      storedPage: parsed?.page ?? null,
      currentPage,
    })
  ) {
    return null;
  }
  const paused = parsed?.paused;
  if (!paused || typeof paused !== "object") return null;
  const restored: Record<string, boolean> = {};
  for (const [sourceId, value] of Object.entries(paused)) {
    if (typeof value === "boolean") {
      restored[sourceId] = value;
    }
  }
  return restored;
};

const persistSubscriberPauseIntent = (): void => {
  const storage = pauseIntentStorage();
  if (!storage) return;
  try {
    if (subscriberPausedBySource.size === 0) {
      storage.removeItem(SUBSCRIBER_PAUSE_STORAGE_KEY);
      return;
    }
    const record: PersistedPauseIntent = {
      page: currentPageGeneration(),
      paused: Object.fromEntries(subscriberPausedBySource),
    };
    storage.setItem(SUBSCRIBER_PAUSE_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Best effort: a blocked or full store must not disturb the stream.
  }
};

/** Re-assert the persisted intent once per document, before any subscribe. */
const restoreSubscriberPauseIntent = (): void => {
  if (subscriberPauseIntentRestored) return;
  subscriberPauseIntentRestored = true;
  const storage = pauseIntentStorage();
  if (!storage) return;
  let raw: string | null = null;
  try {
    raw = storage.getItem(SUBSCRIBER_PAUSE_STORAGE_KEY);
  } catch {
    return;
  }
  const restored = resolvePersistedPauseIntent({
    raw,
    currentPage: currentPageGeneration(),
  });
  if (!restored) {
    // Malformed, or left behind by another document. This page starts playing,
    // so drop the record instead of pausing a fresh stream.
    if (raw) {
      try {
        storage.removeItem(SUBSCRIBER_PAUSE_STORAGE_KEY);
      } catch {
        // A blocked store must not disturb the stream.
      }
    }
    return;
  }
  for (const [sourceId, paused] of Object.entries(restored)) {
    subscriberPausedBySource.set(sourceId, paused);
  }
};
const DISCONNECT_GRACE_MS = 150;
// RATIONALE for Auto FFT:
// 1. Screen widths are typically smaller than the FFT size (which is width-based).
// 2. Performance: Smaller FFTs save resources; higher resolution (larger FFT) should be reserved for zoom states.

/** A channels broadcast may describe another source than this tab is viewing. */
export const shouldApplyIncomingChannelsToSelectedSource = ({
  targetSourceId,
  selectedSourceId,
}: {
  targetSourceId?: string | null;
  selectedSourceId?: string | null;
}): boolean =>
  !targetSourceId || !selectedSourceId || targetSourceId === selectedSourceId;

/**
 * Channel metadata describes the backend's default window, not the user's
 * current viewport. Keep an entered range while a source switch republishes
 * its channel list; the store's source-scoped restoration handles the target
 * source's saved view when the handoff completes.
 */
export const resolveIncomingChannelsFrequencyRange = (
  currentRange: { min: number; max: number } | null | undefined,
  incomingRange: { min: number; max: number },
): { min: number; max: number } => currentRange ?? incomingRange;

/**
 * A delayed channels message can carry an old active label while the range
 * has already been preserved from a newer device update. Derive the label
 * from that effective range first so the sidebar cannot flash back to the
 * previous channel during hydration.
 */
export const resolveIncomingChannelsActiveSignalArea = ({
  channels,
  currentRange,
  incomingActiveSignalArea,
  currentActiveSignalArea,
}: {
  channels: Array<{ label?: string; min_hz: number; max_hz: number }>;
  currentRange: { min: number; max: number } | null | undefined;
  incomingActiveSignalArea?: string | null;
  currentActiveSignalArea?: string | null;
}): string | null => {
  if (
    currentRange &&
    Number.isFinite(currentRange.min) &&
    Number.isFinite(currentRange.max)
  ) {
    const center = (currentRange.min + currentRange.max) / 2;
    const matchingChannel = channels.find(
      (channel) =>
        typeof channel.label === "string" &&
        center >= channel.min_hz &&
        center <= channel.max_hz,
    );
    if (matchingChannel?.label) return matchingChannel.label;
  }

  return (
    incomingActiveSignalArea ??
    currentActiveSignalArea ??
    channels.find((channel) => typeof channel.label === "string")?.label ??
    null
  );
};

/**
 * Coalesce a shared rAF batch independently for every source/mode stream.
 * Lossless delivery can carry RX and TX frames on the same socket; retaining
 * only the final global frame lets whichever stream arrived last starve the
 * other stream before presentation sees it.
 */
const resolvePendingFrameStreamKey = (frame: any): string => {
  const sourceId =
    typeof frame?.source_id === "string" && frame.source_id.length > 0
      ? frame.source_id
      : "unknown";
  const isTx =
    frame?.frame_status === "standby" ||
    frame?.frame_status === "transmitting" ||
    frame?.is_tx_preview === true ||
    frame?.is_mock_tx_preview === true;
  return `${sourceId}\u0000${isTx ? "tx" : "rx"}`;
};

/**
 * Whether a client pause/resume command is still awaiting backend
 * confirmation. The store uses this to reconcile its optimistic manual-pause
 * latch: a source the backend reports as unpaused should only release when no
 * pause command is in flight, otherwise a just-clicked pause would be undone
 * by the pre-echo backend snapshot.
 */
export const isPauseCommandInFlight = (): boolean =>
  lastExpectedPauseState !== null && Date.now() - lastPauseCommandTime < 1000;

export const resetWebSocketMiddlewareState = (): void => {
  clearPersistedPauseSnapshots();
  requestedSourceId = null;
  pendingDataUpdate = null;
  pendingStatusUpdates = null;
  demodFrameQueue.clear();
  presentationController.reset();
  managedRxSubscription?.unsubscribe();
  managedTxSubscription?.unsubscribe();
  clearManagedRxWatchdog();
  managedRxSubscription = null;
  managedTxSubscription = null;
  managedRxSourceId = null;
  managedTxSourceId = null;
  managedRxSubscribePending = false;
  managedRxSubscribePendingSourceId = null;
  managedRxStartupFrameRequestSourceId = null;
  pendingManagedRxFrameRequestSourceId = null;
  managedRxFrameRequestGeneration = 0;
  managedTxSubscribePending = false;
  managedTxSubscribePendingSourceId = null;
  pendingManagedTxFrameRequestSourceId = null;
  pendingManagedTxPreviewOptions = null;
  pendingManagedTxOptions = null;
  pendingManagedRxSubscribeOverrides = null;
  managedRxOptionsScheduler.cancel();
  managedTxOptionsScheduler.cancel();
  unsubscribeDeliveryDemandListener?.();
  unsubscribeDeliveryDemandListener = null;
  sourceModeStreamManager?.dispose();
  sourceModeStreamManager = null;
  multiplexedStreamTransport?.dispose();
  multiplexedStreamTransport = null;
  lastPauseCommandTime = 0;
  lastExpectedPauseState = null;
  clearSubscriberPauseIntent();
  if (dataBatchFrame !== null) {
    cancelAnimationFrame(dataBatchFrame);
    dataBatchFrame = null;
  }
  if (statusBatchFrame !== null) {
    cancelAnimationFrame(statusBatchFrame);
    statusBatchFrame = null;
  }
  if (wsInstance.ws) {
    wsInstance.ws.onclose = null;
    wsInstance.ws.onerror = null;
    wsInstance.ws.onmessage = null;
    wsInstance.ws.onopen = null;
    wsInstance.ws = null;
  }
  if (wsInstance.reconnectTimeout !== null) {
    clearTimeout(wsInstance.reconnectTimeout);
    wsInstance.reconnectTimeout = null;
  }
  if (wsInstance.disconnectTimeout !== null) {
    clearTimeout(wsInstance.disconnectTimeout);
    wsInstance.disconnectTimeout = null;
  }
  wsInstance.reconnectTimeout = null;
  wsInstance.disconnectTimeout = null;
  wsInstance.reconnectAttempts = 0;
  wsInstance.url = "";
  wsInstance.aesKey = null;
  wsInstance.enabled = false;
  wsInstance.disposed = false;
};

// Process batched data updates without putting raw I/Q into Redux.
const processBatchedData = (dispatch: Dispatch, getState: () => any) => {
  const hadPendingData = pendingDataUpdate !== null;
  if (pendingDataUpdate !== null) {
    const state = getState();
    const sourceMode = state.waterfall?.sourceMode;
    const isFileSource = sourceMode === "file";
    const presentation = presentationController.getActivePresentation();
    const presentationSourceId = presentation.sourceId || null;
    const deliveries = pendingDataUpdate;
    const acceptedDeliveries = deliveries.filter(({ frame }) => {
      const managedTxOptions =
        pendingManagedTxPreviewOptions ??
        (managedTxSubscription?.effectiveOptions.mode === "tx"
          ? managedTxSubscription.effectiveOptions
          : null);
      if (!managedTxOptions || frame?.source_id !== "mock-tx" || frame.frame_status !== "standby") {
        return true;
      }
      if (
        !shouldRejectManagedTxFrameForPreview({
          frame,
          previewOptions: managedTxOptions,
        })
      ) {
        pendingManagedTxPreviewOptions = null;
        return true;
      }
      // An automatic startup preview may already be queued here; it must not
      // replace an explicit preview with default geometry.
      return false;
    });
    const frames: IqRawFrameV2[] = [];
    for (const { frame, oneShot } of acceptedDeliveries) {
      const sourceId = frame?.source_id;
      if (
        !frame.iq_data?.length ||
        !presentationController.acceptFrame(frame, undefined, oneShot)
      ) continue;
      frames.push(frame);
      const watchdog = managedRxWatchdog;
      if (
        watchdog?.sourceId === sourceId &&
        frame.frame_status === "receiving" &&
        frame.is_fresh !== false
      ) {
        watchdog.lastProgress = performance.now();
        const transport = getState().websocket.sourceTransportByMode?.rx;
        const hadFailed =
          transport?.sourceId === sourceId && transport.phase === "failed";
        watchdog.attempts = 0;
        if (hadFailed) {
          publishSourceTransport(dispatch, getState, sourceId, "rx", "ready");
        }
      }
    }

    const presentationFrames = filterMultiplexStreamPresentationFrames(
      frames,
      presentation.mode === "tx",
    );
    const readinessFrame = presentationFrames.find((frame: any) => {
      return (
        frame?.source_id === presentationSourceId &&
        Number.isSafeInteger(frame?.stream_epoch) &&
        Number.isSafeInteger(frame?.sequence)
      );
    });
    const readinessMode = readinessFrame ? presentation.mode : null;
    const currentReadiness = readinessMode
      ? (state.websocket.sourceFrameReadinessByMode?.[readinessMode] ?? null)
      : null;
    if (
      readinessFrame &&
      readinessMode &&
      !isFileSource &&
      (!currentReadiness ||
        currentReadiness.sourceId !== readinessFrame.source_id ||
        currentReadiness.streamEpoch !== readinessFrame.stream_epoch)
    ) {
      const nextReadiness = {
        sourceId: readinessFrame.source_id,
        streamEpoch: readinessFrame.stream_epoch,
        sequence: readinessFrame.sequence,
      };
      dispatch(
        updateDeviceState({
          sourceFrameReadinessByMode: {
            ...(state.websocket.sourceFrameReadinessByMode ?? {
              rx: null,
              tx: null,
            }),
            [readinessMode]: nextReadiness,
          },
        }),
      );
    }
    pendingDataUpdate = null;
  }
  dataBatchFrame = null;
  if (hadPendingData) notifyFrameArrival();
};

const processBatchedStatus = (dispatch: Dispatch, getState: () => any) => {
  if (pendingStatusUpdates !== null) {
    const websocketState = getState().websocket;
    const hasChanges = Object.entries(pendingStatusUpdates).some(
      ([key, value]) => {
        return !equalValue(websocketState[key], value);
      },
    );
    if (hasChanges) {
      dispatch(updateDeviceState(pendingStatusUpdates));
    }
    pendingStatusUpdates = null;
  }
  syncManagedStreamSubscriptions(dispatch, getState);
  statusBatchFrame = null;
};

const applyStatusUpdates = (
  dispatch: Dispatch,
  getState: () => any,
  updates: Record<string, unknown>,
) => {
  const websocketState = getState().websocket;
  const hasChanges = Object.entries(updates).some(([key, value]) => {
    return !equalValue(websocketState[key], value);
  });
  if (hasChanges) {
    dispatch(updateDeviceState(updates));
  }
  syncManagedStreamSubscriptions(dispatch, getState);
};

const getPausedValue = (payload: unknown): boolean | null => {
  if (typeof payload === "boolean") {
    return payload;
  }

  if (
    payload &&
    typeof payload === "object" &&
    "isPaused" in payload &&
    typeof (payload as { isPaused?: unknown }).isPaused === "boolean"
  ) {
    return (payload as { isPaused: boolean }).isPaused;
  }

  return null;
};

const getPauseDuplexMode = (payload: unknown): string | null => {
  if (
    payload &&
    typeof payload === "object" &&
    "duplexMode" in payload &&
    typeof (payload as { duplexMode?: unknown }).duplexMode === "string" &&
    (payload as { duplexMode: string }).duplexMode.trim().length > 0
  ) {
    return (payload as { duplexMode: string }).duplexMode;
  }

  if (
    payload &&
    typeof payload === "object" &&
    "duplex_mode" in payload &&
    typeof (payload as { duplex_mode?: unknown }).duplex_mode === "string" &&
    (payload as { duplex_mode: string }).duplex_mode.trim().length > 0
  ) {
    return (payload as { duplex_mode: string }).duplex_mode;
  }

  return null;
};

const getPauseActiveMode = (payload: unknown): string | null => {
  if (
    payload &&
    typeof payload === "object" &&
    "activeMode" in payload &&
    typeof (payload as { activeMode?: unknown }).activeMode === "string" &&
    (payload as { activeMode: string }).activeMode.trim().length > 0
  ) {
    return (payload as { activeMode: string }).activeMode;
  }

  if (
    payload &&
    typeof payload === "object" &&
    "active_mode" in payload &&
    typeof (payload as { active_mode?: unknown }).active_mode === "string" &&
    (payload as { active_mode: string }).active_mode.trim().length > 0
  ) {
    return (payload as { active_mode: string }).active_mode;
  }

  return null;
};

const getPauseSourceId = (payload: unknown): string | null => {
  if (
    payload &&
    typeof payload === "object" &&
    "sourceId" in payload &&
    typeof (payload as { sourceId?: unknown }).sourceId === "string" &&
    (payload as { sourceId: string }).sourceId.trim().length > 0
  ) {
    return (payload as { sourceId: string }).sourceId;
  }

  if (
    payload &&
    typeof payload === "object" &&
    "source_id" in payload &&
    typeof (payload as { source_id?: unknown }).source_id === "string" &&
    (payload as { source_id: string }).source_id.trim().length > 0
  ) {
    return (payload as { source_id: string }).source_id;
  }

  return null;
};

const shouldClearStaleSpectrumFrames = (
  deviceState: DeviceState | null | undefined,
): boolean => deviceState === "disconnected" || deviceState === "stale";

export const resolveStaleSpectrumSourceId = ({
  deviceState,
  activeSourceId,
  selectedSourceId,
  sourceStatuses,
}: {
  deviceState: DeviceState | null | undefined;
  activeSourceId?: string | null;
  selectedSourceId?: string | null;
  sourceStatuses?: Record<string, SourceInfo["status"]> | null;
}): string | null => {
  if (!shouldClearStaleSpectrumFrames(deviceState)) return null;
  const staleSourceIds = Object.entries(sourceStatuses ?? {})
    .filter(([, status]) => status === "stale" || status === "disconnected")
    .map(([sourceId]) => sourceId);
  if (staleSourceIds.length === 0) return null;
  return (
    staleSourceIds.find(
      (sourceId) =>
        sourceId === activeSourceId || sourceId === selectedSourceId,
    ) ?? staleSourceIds[0]
  );
};

const clearLiveSpectrumFrames = (dispatch: Dispatch) => {
  presentationController.reset();
  sourceSpectrumRuntime.clear();
  demodFrameQueue.clear();
  dispatch(setSpectrumFrames([]));
};

const clearSourceLiveSpectrumFrames = (
  sourceId: string,
  dispatch: Dispatch,
  clearShared: boolean,
): void => {
  presentationController.resetSlot(sourceId, "rx");
  presentationController.resetSlot(sourceId, "tx");
  sourceSpectrumRuntime.clear(sourceId);
  if (clearShared) clearSpectrumFrames(dispatch);
};

const clearSpectrumFrames = (dispatch: Dispatch): void => {
  dispatch(setSpectrumFrames([]));
};

const queueLiveData = (
  data: IqRawFrameV2,
  dispatch: Dispatch,
  getState: () => any,
  oneShot = false,
) => {
  // Keep demodulation independent from the one-frame visualizer retention
  // policy below. Audio processing may poll less often than requestAnimationFrame,
  // so dropping frames here creates audible gaps even when the visualizer is smooth.
  if (isDemodEligibleLiveFrame(data)) {
    demodFrameQueue.push([data]);
    notifyRawIqFrameArrival(data);
  }

  if (pendingDataUpdate === null) {
    pendingDataUpdate = [{ frame: data, oneShot }];
  } else {
    pendingDataUpdate.push({ frame: data, oneShot });
    const latestByStream = new Map<string, PendingLiveFrame>();
    for (const delivery of pendingDataUpdate) {
      const key = resolvePendingFrameStreamKey(delivery.frame);
      const prior = latestByStream.get(key);
      latestByStream.set(key, {
        ...delivery,
        oneShot: delivery.oneShot || prior?.oneShot === true,
      });
    }
    pendingDataUpdate = Array.from(latestByStream.values());
  }

  if (dataBatchFrame === null) {
    dataBatchFrame = window.requestAnimationFrame(() =>
      processBatchedData(dispatch, getState),
    );
  }
};

export const __testQueueLiveDataForMiddleware = (
  data: IqRawFrameV2,
  dispatch: Dispatch,
  getState: () => any,
  oneShot = false,
) => {
  queueLiveData(data, dispatch, getState, oneShot);
};

/**
 * Test-only seam mirroring the control-socket `onmessage` path. Fuzz inputs
 * may be arbitrary JSON; this must never throw.
 */
export const __testIngestIncomingMessage = (
  dispatch: Dispatch,
  getState: () => any,
  raw: string | unknown,
): void => {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Unparseable frames are dropped exactly like the real onmessage path.
      return;
    }
  }
  if (parsed instanceof ArrayBuffer) {
    processWebSocketMessage(dispatch, getState, parsed);
    return;
  }
  if (!isValidObject(parsed)) {
    return;
  }
  const data = parsed as Record<string, unknown>;
  processWebSocketMessage(dispatch, getState, parsed);
};

const sourceCenterFrequencyHz = (state: any): number => {
  const range = state.spectrum?.frequencyRange;
  if (
    range &&
    typeof range.min === "number" &&
    typeof range.max === "number" &&
    range.max > range.min
  ) {
    return (range.min + range.max) / 2;
  }
  return Number(state.spectrum?.frequency ?? 0);
};

export const buildManagedRxOptions = (
  state: any,
  source: SourceInfo,
  overrides: Partial<Omit<RxDeviceOptions, "mode">> = {},
): StreamOptions => {
  const settings = source.sdr?.settings ?? {};
  const selectedRange = state.spectrum?.frequencyRange;
  const selectedRangeCenter =
    selectedRange &&
    Number.isFinite(selectedRange.min) &&
    Number.isFinite(selectedRange.max) &&
    selectedRange.max > selectedRange.min
      ? (selectedRange.min + selectedRange.max) / 2
      : undefined;
  const mirrorEnabled =
    overrides.mirrorSpectrumBelowZero ??
    state.settings?.mirrorIqBasebandBelowZero === true;
  const visualZoom = Number(state.spectrum?.vizZoom ?? 1);
  const safeVisualZoom =
    Number.isFinite(visualZoom) && visualZoom > 0
      ? Math.max(1, visualZoom)
      : 1;
  const rawPanOffset = Number(state.spectrum?.vizPanOffset ?? 0);
  let visualPanOffset = Number.isFinite(rawPanOffset) ? rawPanOffset : 0;
  if (selectedRangeCenter !== undefined && selectedRange && !mirrorEnabled) {
    // Match the mirror-off viewport renderer: a stale negative pan must not
    // tune the receiver below the displayed positive acquisition window.
    const halfVisibleSpan =
      (selectedRange.max - selectedRange.min) / (2 * safeVisualZoom);
    const minPan = selectedRange.min + halfVisibleSpan - selectedRangeCenter;
    const maxPan = selectedRange.max - halfVisibleSpan - selectedRangeCenter;
    visualPanOffset = Math.max(minPan, Math.min(maxPan, visualPanOffset));
  }
  const displayedCenter =
    selectedRangeCenter === undefined
      ? undefined
      : selectedRangeCenter + visualPanOffset;
  const selectedViewCenter =
    displayedCenter === undefined
      ? undefined
      : mirrorEnabled
        ? Math.max(1, Math.abs(displayedCenter))
        : displayedCenter;
  // Seed a new RX stream from the currently displayed acquisition position.
  // Backend settings may still describe a prior device's center (or report
  // zero during load), which can leave Channel A starting at the wrong edge.
  // A mirrored negative display position maps to the positive RF center.
  const centerFrequencyHz = [
    overrides.centerFrequencyHz,
    selectedViewCenter,
    settings.center_frequency,
    state.spectrum?.frequency,
  ]
    .map(Number)
    .find((frequency) => Number.isFinite(frequency) && frequency > 0) ?? 0;
  return {
    mode: "rx",
    centerFrequencyHz: Math.round(centerFrequencyHz),
    sampleRateHz: Number(
      overrides.sampleRateHz ??
        settings.sample_rate ??
        state.spectrum?.sampleRateHz ??
        1,
    ),
    fftSize: Number(
      overrides.fftSize ?? settings.fft_size ?? state.spectrum?.fftSize ?? 1024,
    ),
    fftWindow:
      overrides.fftWindow ?? settings.fft_window ?? state.spectrum?.fftWindow,
    frameRate:
      overrides.frameRate ??
      settings.frame_rate ??
      state.spectrum?.fftFrameRate,
    gain:
      typeof overrides.gain === "number"
        ? overrides.gain
        : typeof settings.gain === "number"
          ? settings.gain
          : settings.gain?.tuner_gain,
    maxFrameRate: overrides.maxFrameRate ?? settings.max_frame_rate,
    hackrfLnaGain:
      overrides.hackrfLnaGain ?? settings.hackrf_lna_gain ?? undefined,
    hackrfVgaGain:
      overrides.hackrfVgaGain ?? settings.hackrf_vga_gain ?? undefined,
    hackrfAmpEnable:
      overrides.hackrfAmpEnable ?? settings.hackrf_amp_enable ?? undefined,
    ppm:
      isRtlSdrDevice({ deviceKind: source.kind, deviceName: source.name }) &&
      (overrides.useAppPpmCorrection ??
        state.spectrum?.useAppPpmCorrection ??
        settings.use_app_ppm_correction ??
        true)
        ? 0
        : overrides.ppm ?? settings.ppm,
    ...(isRtlSdrDevice({ deviceKind: source.kind, deviceName: source.name })
      ? {
          appPpm:
            overrides.appPpm ??
            state.spectrum?.ppm ??
            settings.app_ppm ??
            settings.ppm,
          useAppPpmCorrection:
            overrides.useAppPpmCorrection ??
            state.spectrum?.useAppPpmCorrection ??
            settings.use_app_ppm_correction ??
            false,
        }
      : {}),
    tunerAgc: overrides.tunerAgc ?? settings.tuner_agc,
    rtlAgc: overrides.rtlAgc ?? settings.rtl_agc,
    offsetTuning: overrides.offsetTuning ?? settings.offset_tuning,
    directSampling: overrides.directSampling ?? settings.direct_sampling,
    tunerBandwidth:
      overrides.tunerBandwidth ?? settings.tuner_bandwidth ?? undefined,
    mirrorSpectrumBelowZero:
      overrides.mirrorSpectrumBelowZero ??
      state.settings?.mirrorIqBasebandBelowZero,
    minFrequencyHz: overrides.minFrequencyHz,
    maxFrequencyHz: overrides.maxFrequencyHz,
    signalArea: overrides.signalArea,
    originId: overrides.originId,
  };
};

/**
 * Existing managed RX subscriptions already contain the backend-accepted
 * device options. Merge an explicit device-scoped change into that snapshot so an
 * unrelated action cannot re-publish stale source hydration over the stream.
 */
export const mergeManagedRxOptions = (
  current: RxDeviceOptions,
  overrides: Partial<Omit<RxDeviceOptions, "mode">>,
  pending?: RxDeviceOptions,
): RxDeviceOptions => ({
  ...current,
  ...pending,
  ...overrides,
  mode: "rx",
});

/**
 * Preserve a device-scoped RX change that arrives while the subscription is
 * still opening. Redux has already accepted the action, but the initial
 * subscribe payload may have been built from the previous source snapshot.
 */
export const resolveManagedRxSubscribeOverrides = (
  pending: Partial<Omit<RxDeviceOptions, "mode">> | null | undefined,
  next: Partial<Omit<RxDeviceOptions, "mode">> | null | undefined,
): Partial<Omit<RxDeviceOptions, "mode">> => ({
  ...(pending ?? {}),
  ...(next ?? {}),
});

export const buildManagedTxOptions = (
  state: any,
  overrides: Partial<Omit<ManagedTxStreamOptions, "mode">> = {},
): ManagedTxStreamOptions => {
  // The stream protocol models carrier and monitor geometry as integer Hz
  // fields (`u64`/`u32` in Rust). Slider math may legitimately produce a
  // fractional number, but forwarding it verbatim makes serde reject the
  // entire Tx subscribe command and leaves the monitor waiting forever.
  const wholeHz = (value: unknown, fallback: number): number => {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Math.round(numeric) : fallback;
  };
  const spectrum = state.spectrum ?? {};
  const centerFrequencyHz = wholeHz(
    overrides.centerFrequencyHz ?? spectrum.txCenterFrequencyHz ?? 0,
    0,
  );
  const sampleRateHz = wholeHz(
    overrides.sampleRateHz ?? spectrum.txSampleRateHz ?? 1,
    1,
  );
  const bandwidthHz = wholeHz(
    overrides.bandwidthHz ?? spectrum.txSampleRateHz ?? 1,
    1,
  );
  // Power edits rebuild managed options too. Resolve their monitor span from
  // the active Tx viewport so a stale shared viewer rate cannot clip the IQ.
  const websocketState = state.websocket ?? state;
  const txSourceId = resolveManagedTxSourceId({
    ...websocketState,
    sourceRouting: state.sourceRouting ?? websocketState.sourceRouting,
    sourceSelection:
      state.sourceSelection ?? websocketState.sourceSelection,
  });
  const txSource = (websocketState.sources ?? []).find(
    (source: SourceInfo) => source.id === txSourceId,
  );
  const isMockTx = txSource
    ? isMockTxSource({ id: txSource.id, kind: txSource.kind })
    : true;
  const sourceViewRange =
    isMockTx && txSourceId
      ? spectrum.sourceViewFrequencyRanges?.[txSourceId]
      : null;
  const sourceViewSampleRateHz =
    sourceViewRange &&
    Number.isFinite(sourceViewRange.min) &&
    Number.isFinite(sourceViewRange.max) &&
    sourceViewRange.max > sourceViewRange.min
      ? sourceViewRange.max - sourceViewRange.min
      : null;
  const sharedViewSampleRateHz =
    spectrum.frequencyRange &&
    Number.isFinite(spectrum.frequencyRange.min) &&
    Number.isFinite(spectrum.frequencyRange.max) &&
    spectrum.frequencyRange.max > spectrum.frequencyRange.min
      ? spectrum.frequencyRange.max - spectrum.frequencyRange.min
      : null;
  const fallbackViewSampleRateHz =
    overrides.viewSampleRateHz ??
    overrides.sampleRateHz ??
    sourceViewSampleRateHz ??
    sharedViewSampleRateHz ??
    sampleRateHz;
  const preferredViewerSampleRateHz =
    overrides.viewSampleRateHz ??
    overrides.sampleRateHz ??
    (isMockTx
      ? (sourceViewSampleRateHz ?? spectrum.txViewerSampleRateHz)
      : spectrum.txViewerSampleRateHz);
  const viewSampleRateHz =
    resolveMockTxTransmitViewSampleRateHz({
      isMockTx,
      viewerSampleRateHz: preferredViewerSampleRateHz,
      fallbackSampleRateHz: fallbackViewSampleRateHz,
      txBandwidthHz: bandwidthHz,
      maxSampleRateHz: txSource?.sdr?.max_sample_rate,
    }) ?? sampleRateHz;
  return {
    mode: "tx",
    centerFrequencyHz,
    sampleRateHz,
    bandwidthHz,
    viewCenterHz: wholeHz(
      overrides.viewCenterHz ?? centerFrequencyHz,
      centerFrequencyHz,
    ),
    viewSampleRateHz: Math.max(
      wholeHz(viewSampleRateHz, sampleRateHz),
      MOCK_TX_MIN_MONITOR_SAMPLE_RATE_HZ,
    ),
    signal: String(overrides.signal ?? spectrum.txSignal ?? "wifi"),
    powerDbm: Number(overrides.powerDbm ?? spectrum.txPowerDbm ?? 0),
    ifftSize: wholeHz(overrides.ifftSize ?? spectrum.txIfftSize ?? 1024, 1024),
  };
};

/**
 * A Start Tx command can arrive while the managed Tx subscription is still
 * opening (for example after a standby preview or source switch). Keep the
 * newest device-scoped options and apply them once that subscription exists;
 * otherwise the stream remains on the options captured by the opening
 * subscribe until a later slider event happens to update it.
 */
export const resolveManagedTxOptionsAfterSubscribe = ({
  openingOptions,
  pendingOptions,
}: {
  openingOptions: ManagedTxStreamOptions;
  pendingOptions: ManagedTxStreamOptions | null;
}): ManagedTxStreamOptions => pendingOptions ?? openingOptions;

/** Trust the frame's producer tag across asynchronous source status changes. */
export const normalizeManagedStreamFrame = ({
  frame,
  mode,
}: {
  frame: IqRawFrameV2;
  mode: "rx" | "tx";
}): IqRawFrameV2 | null => {
  const preview = frame.is_tx_preview === true || frame.is_mock_tx_preview === true;
  if (mode === "rx") {
    return !preview && (frame.frame_status === "receiving" || frame.frame_status === "paused")
      ? frame
      : null;
  }
  if (frame.frame_status === "transmitting") return preview ? null : frame;
  if (frame.frame_status !== "standby") return null;
  return {
    ...frame,
    is_tx_preview: true,
    is_mock_tx_preview: frame.source_id === "mock-tx",
  };
};

export const managedTxFrameMatchesOptions = (
  frame: IqRawFrameV2,
  options: ManagedTxStreamOptions,
): boolean =>
  frame.center_frequency_hz ===
    (options.viewCenterHz ?? options.centerFrequencyHz) &&
  frame.sample_rate === (options.viewSampleRateHz ?? options.sampleRateHz);

/**
 * Preview requests are geometry-specific, but the live Tx monitor is not.
 * Its acquisition window can differ from the carrier preview while still
 * being the correct frame for the transmitting source.
 */
export const shouldRejectManagedTxFrameForPreview = ({
  frame,
  previewOptions,
}: {
  frame: IqRawFrameV2;
  previewOptions: ManagedTxStreamOptions | null | undefined;
}): boolean =>
  frame.frame_status !== "transmitting" &&
  previewOptions !== null &&
  previewOptions !== undefined &&
  !managedTxFrameMatchesOptions(frame, previewOptions);

/**
 * Managed Tx subscriptions deliver both continuous transmit frames and
 * request-driven Mock Tx standby previews. Continuous monitor playback stays
 * gated on the backend; standby only publishes when request_next_frame fires.
 */
export const txStreamConflictsWithActiveRx = ({
  activeSourceId,
  txSource,
}: {
  activeSourceId: string | null | undefined;
  txSource:
    | {
        id?: string | null;
        duplex_mode?: string | null;
      }
    | null
    | undefined;
}): boolean =>
  !!activeSourceId &&
  !!txSource &&
  txSource.id === activeSourceId &&
  normalizeSourceDuplexMode(txSource.duplex_mode) === "half_duplex";

export const resolveManagedTxSourceId = (state: any): string | null => {
  const sources: SourceInfo[] = state.sources ?? [];
  const sourceStatuses = state.sourceStatuses ?? {};
  const selectedSourceId =
    (typeof state.sourceSelection?.selectedSourceId === "string" &&
      state.sourceSelection.selectedSourceId) ||
    null;
  const isTxCapable = (source: SourceInfo | undefined): boolean =>
    !!source &&
    (source.capability === "tx" ||
      source.capability === "tx_rx" ||
      source.kind === "mock_tx" ||
      source.id === "mock-tx");
  const isTransmittingTxSource = (source: SourceInfo | undefined): boolean => {
    if (!isTxCapable(source)) return false;
    const status = sourceStatuses[source!.id] ?? source!.status;
    return status === "transmitting";
  };
  const isStandbyPreviewTxSource = (
    source: SourceInfo | undefined,
  ): boolean => {
    if (!isTxCapable(source)) return false;
    const status = sourceStatuses[source!.id] ?? source!.status;
    return (
      status !== "transmitting" &&
      isSourceStreamAvailable(status) &&
      (source!.id === "mock-tx" || source!.kind === "mock_tx")
    );
  };

  // A bound half-duplex hardware source in Tx preview is reported by the
  // backend as `paused` (the preview pauses the Rx stream first). Both the
  // optimistic `standby` and the authoritative `paused` must open the Tx
  // stream so the request_next_frame preview is delivered.
  const isStandbyHardwareTxSource = (
    source: SourceInfo | undefined,
  ): boolean => {
    if (!isTxCapable(source)) return false;
    if (source!.kind === "mock_tx" || source!.id === "mock-tx") return false;
    const status = sourceStatuses[source!.id] ?? source!.status;
    return (
      (status === "standby" || status === "paused") &&
      isSourceStreamAvailable(status)
    );
  };

  const boundSourceId = state.sourceRouting?.bindings?.["tx-suite:tx"];
  if (typeof boundSourceId === "string" && boundSourceId.length > 0) {
    const boundSource = sources.find((source) => source.id === boundSourceId);
    if (
      isTransmittingTxSource(boundSource) ||
      isStandbyHardwareTxSource(boundSource)
    ) {
      return boundSourceId;
    }
  }

  const selectedSource = sources.find(
    (source: SourceInfo) => source.id === selectedSourceId,
  );
  if (isTransmittingTxSource(selectedSource)) {
    return selectedSource!.id;
  }
  if (isStandbyPreviewTxSource(selectedSource)) {
    return selectedSource!.id;
  }

  const activeSource = sources.find(
    (source: SourceInfo) => source.id === state.activeSourceId,
  );
  if (isTransmittingTxSource(activeSource)) {
    return activeSource!.id;
  }
  if (isStandbyPreviewTxSource(activeSource)) {
    return activeSource!.id;
  }

  // Transmit ownership is device/global, while source presentation is local
  // to this client. Keep the monitor subscription attached to the source that
  // is actually transmitting even when this tab is currently viewing a
  // different RX source. Otherwise selecting Mock APT tears down the TX
  // stream, and returning to Mock Tx can leave both canvases waiting forever
  // for the first frame.
  const transmittingSource = sources.find(isTransmittingTxSource);
  if (transmittingSource) return transmittingSource.id;

  return null;
};

/**
 * An explicit Tx standby preview must stay on the source-owned Tx stream.
 * This is true even while that stream is still opening; falling through to
 * the legacy control socket can produce an Rx frame or lose the one-shot
 * request before the HackRF subscription exists.
 */
export const shouldUseManagedTxPreviewRequest = ({
  source,
}: {
  source?: Pick<SourceInfo, "id" | "kind" | "capability"> | null;
}): boolean =>
  !!source &&
  (source.capability === "tx" ||
    source.capability === "tx_rx" ||
    source.kind === "mock_tx" ||
    source.id === "mock-tx");

export const resolveManagedTxSubscriberPause = (
  _status: string | undefined,
  _subscriberPaused: boolean | undefined,
): false => false;

/** A logical Tx stream is ready independently of which source owns RX. */
export const shouldPublishManagedTxTransportReady = ({
  isCurrentTxTarget,
  streamEpoch,
}: {
  isCurrentTxTarget: boolean;
  streamEpoch: number;
}): boolean => isCurrentTxTarget && streamEpoch > 0;

/**
 * An async subscribe may resolve after a rapid source switch. The completed
 * subscription is stale only when its source no longer matches the desired
 * source; the caller must then run the normal reconciliation pass.
 */
export const shouldReconcileAfterStaleManagedSubscription = ({
  openedSourceId,
  desiredSourceId,
}: {
  openedSourceId: string;
  desiredSourceId: string | null;
}): boolean => openedSourceId !== desiredSourceId;

/** A logical RX stream is ready independently of which source owns global TX. */
export const shouldPublishManagedRxTransportReady = ({
  isCurrentRxTarget,
  streamEpoch,
}: {
  isCurrentRxTarget: boolean;
  streamEpoch: number;
}): boolean => isCurrentRxTarget && streamEpoch > 0;

const handleManagedStreamEvent = (
  sourceId: string,
  mode: StreamControlMode,
  event: import("@n-apt/app/infrastructure/streams/sourceModeStreamManager").StreamEvent,
  dispatch: Dispatch,
  getState: () => any,
): void => {
  if (
    mode === "rx" &&
    (event.type === "stream_opened" ||
      event.type === "stream_options_applied") &&
    event.options?.mode === "rx"
  ) {
    // Local option events advance the managed stream's expected revision and
    // reject frames from the previous settings. Their acknowledgements replace
    // the optimistic revision with the device-global revision used by frames.
    // Track both in Redux so classifier readiness follows a tune immediately,
    // then waits for a frame carrying the new options instead of page reload.
    dispatch(
      setAppliedStreamOptions({
        sourceId,
        streamEpoch: event.streamEpoch,
        optionsRevision: event.optionsRevision,
        options: event.options,
      }),
    );
    if (
      event.type === "stream_options_applied" &&
      event.origin === "acknowledgement"
    ) {
      const state = getState();
      const sourceExists = (state.websocket?.sources ?? []).some(
        (source: SourceInfo) => source.id === sourceId,
      );
      if (sourceExists) {
        const updates = resolveManagedRxDeviceOptionUpdates({
          sourceId,
          options: event.options,
          rootState: state,
        });
        // The local action already changed the user's spectrum controls. Sync
        // only the backend-owned source snapshot from the acknowledgement so
        // capture-quality checks and other source readers do not wait for a
        // later page hydration; do not re-anchor the user's view a second time.
        dispatch({
          ...updateDeviceState(updates.device as any),
          meta: { origin: "managed-stream-options-acknowledgement" },
        });
      }
    }
  }
  if (
    mode === "rx" &&
    (event.type === "stream_opened" ||
      event.type === "stream_options_applied") &&
    event.options?.mode === "rx" &&
    typeof event.options.mirrorSpectrumBelowZero === "boolean"
  ) {
    dispatch(
      setMirrorIqBasebandBelowZero(event.options.mirrorSpectrumBelowZero),
    );
  }
  if (
    (event.type === "stream_state" &&
      (event.state === "unavailable" || event.state === "error")) ||
    (mode === "rx" && event.type === "stream_error")
  ) {
    dispatch(clearAppliedStreamOptions(sourceId));
  }
  if (
    mode === "rx" &&
    event.type === "stream_options_applied" &&
    event.origin !== "local" &&
    event.origin !== "acknowledgement"
  ) {
    // A device revision from another subscriber supersedes any locally queued
    // gesture value. Never replay an older write after authoritative hydration.
    managedRxOptionsScheduler.cancel();
  }
  if (
    mode === "rx" &&
    (event.type === "stream_opened" ||
      (event.type === "stream_options_applied" &&
        event.origin !== "local" &&
        event.origin !== "acknowledgement")) &&
    event.options?.mode === "rx"
  ) {
    const updates = resolveManagedRxDeviceOptionUpdates({
      sourceId,
      options: event.options,
      rootState: getState(),
      reanchorMirroredView:
        event.type === "stream_options_applied" && event.origin !== "local",
    });
    dispatch({
      ...updateDeviceState(updates.device as any),
      meta: { origin: "managed-stream-hydration" },
    });
    const currentSpectrum = getState().spectrum ?? {};
    const knownSpectrumUpdates = Object.entries(updates.spectrum).filter(
      ([key]) => currentSpectrum[key] !== undefined,
    );
    const spectrumChanged =
      knownSpectrumUpdates.length === 0 ||
      knownSpectrumUpdates.some(
        ([key, value]) =>
          JSON.stringify(currentSpectrum[key]) !== JSON.stringify(value),
      );
    if (spectrumChanged) {
      dispatch(setDeviceSdrSettingsBundle(updates.spectrum as any));
    }
  } else if (event.type === "stream_frame") {
    if (event.sourceId !== sourceId || event.frame.source_id !== sourceId || event.mode !== mode) return;
    const frame = normalizeManagedStreamFrame({ frame: event.frame, mode });
    if (!frame) return;
    const managedTxOptions =
      pendingManagedTxPreviewOptions ??
      (managedTxSubscription?.effectiveOptions.mode === "tx"
        ? managedTxSubscription.effectiveOptions
        : null);
    if (
      mode === "tx" &&
      shouldRejectManagedTxFrameForPreview({
        frame,
        previewOptions: managedTxOptions,
      })
    ) {
      // An automatic standby request can still be in flight when the route
      // issues its explicit preview request. Do not let that old default
      // frame replace the requested waveform while the device update is
      // being acknowledged.
      return;
    }
    if (
      mode === "tx" &&
      frame.frame_status === "standby" &&
      pendingManagedTxPreviewOptions &&
      managedTxFrameMatchesOptions(frame, pendingManagedTxPreviewOptions)
    ) {
      pendingManagedTxPreviewOptions = null;
    }
    queueLiveData(
      frame,
      dispatch,
      getState,
      event.oneShot === true,
    );
  } else if (event.type === "stream_error") {
    dispatch(setOperationalError(event.message));
    if (event.code === "rx_read" || event.code === "startup") {
      publishSourceTransport(
        dispatch, getState, sourceId, mode, "failed", event.message, true,
      );
    }
  } else if (event.type === "stream_opened" || event.type === "stream_state") {
    const phase =
      event.state === "unavailable"
        ? "failed"
        : event.state === "opening"
          ? "warming"
          : "ready";
    publishSourceTransport(
      dispatch,
      getState,
      sourceId,
      mode,
      phase,
      event.reason ?? null,
      phase === "failed",
    );
  }
};

export { handleManagedStreamEvent };

export const isCurrentManagedRxTarget = (
  rootState: any,
  sourceId: string,
): boolean => {
  const state = rootState.websocket ?? rootState;
  const source = (state.sources ?? []).find(
    (candidate: SourceInfo) => candidate.id === sourceId,
  );
  const selectedSourceId =
    rootState.sourceSelection?.selectedSourceId ??
    state.sourceSelection?.selectedSourceId;
  const requestedSource = requestedSourceId
    ? (state.sources ?? []).find(
        (candidate: SourceInfo) => candidate.id === requestedSourceId,
      )
    : null;
  const resolvedSourceId = resolveManagedRxSourceId({
    activeSourceId: state.activeSourceId,
    requestedSourceId: requestedSource?.id ?? null,
    selectedSourceId,
    sources: state.sources ?? [],
  });
  return (
    resolvedSourceId === sourceId &&
    !!source &&
    source.capabilities?.can_receive !== false &&
    !!source.iq_format &&
    shouldHoldSourceSubscription(state.sourceStatuses?.[sourceId] ?? source.status)
  );
};

/**
 * A hotplugged source can be reported as active/receiving while its managed
 * stream was subscribed during the connected -> loading handoff. Request one
 * source-owned frame at that boundary so the acquisition loop cannot remain
 * asleep until a page reload recreates the subscription.
 */
export const shouldRequestManagedRxStartupFrame = ({
  activeSourceId,
  rxSourceId,
  isCurrentRxTarget = false,
  sourceStatus,
  hasFrame,
  alreadyRequested,
}: {
  activeSourceId: string | null | undefined;
  rxSourceId: string | null | undefined;
  /** Selected subscriber source can differ from the process-wide active device. */
  isCurrentRxTarget?: boolean;
  sourceStatus: unknown;
  hasFrame: boolean;
  alreadyRequested: boolean;
}): boolean =>
  (activeSourceId === rxSourceId || isCurrentRxTarget) &&
  (sourceStatus === "connected" ||
    sourceStatus === "receiving" ||
    sourceStatus === "streaming") &&
  !hasFrame &&
  !alreadyRequested;

export const shouldResetManagedRxStartupFrameRequest = ({
  sourceId,
  status,
  startupFrameRequestSourceId,
}: {
  sourceId: string;
  status: unknown;
  startupFrameRequestSourceId: string | null;
}): boolean =>
  sourceId === startupFrameRequestSourceId &&
  (status === "stale" ||
    status === "disconnected" ||
    status === "loading" ||
    status === "initializing");

/**
 * A paused subscriber that (re)opens its transport has nothing to show: the
 * pause gate suppressed the stream, and the presentation slot went with the
 * transport. The pause contract publishes exactly one frame per
 * `request_next_frame`, so a paused subscription must arm its own one-shot —
 * otherwise the canvas sits on a Loading placeholder over a healthy source,
 * which is what a paused stream does after its idle socket is dropped while the
 * tab is backgrounded and then reopens.
 */
export const shouldRequestPausedManagedRxFrame = ({
  paused,
  alreadyRequested,
}: {
  paused: boolean;
  alreadyRequested: boolean;
}): boolean => paused && !alreadyRequested;

/**
 * A lost hardware source must not leave its transport entry in the short
 * subscriber grace period. Reusing that entry after a quick replug skips the
 * backend subscribe/initialization handshake and strands the renderer at the
 * placeholder even though source_info says the device is receiving again.
 */
export const shouldImmediatelyResetManagedRxSubscription = ({
  currentSourceId,
  nextSourceId,
}: {
  currentSourceId: string | null;
  nextSourceId: string | null;
}): boolean => currentSourceId !== null && currentSourceId !== nextSourceId;

/**
 * Global source status broadcasts must not pause a subscriber-local RX view.
 * A source can be globally paused after another client switches the device,
 * while this client still owns an independent managed RX subscription for it.
 * An explicit local pause remains authoritative for that subscriber.
 */
export const shouldApplySourceStatusToPresentation = ({
  sourceId,
  status,
  activeSourceId,
  managedRxSourceId,
  subscriberPaused,
}: {
  sourceId: string;
  status: string;
  activeSourceId: string | null | undefined;
  managedRxSourceId: string | null;
  subscriberPaused?: boolean;
}): boolean =>
  status !== "paused" ||
  sourceId === activeSourceId ||
  sourceId !== managedRxSourceId ||
  subscriberPaused === true;

const isCurrentManagedTxTarget = (
  rootState: any,
  sourceId: string,
): boolean => {
  const state = rootState.websocket ?? rootState;
  const source = (state.sources ?? []).find(
    (candidate: SourceInfo) => candidate.id === sourceId,
  );
  const resolvedSourceId = resolveManagedTxSourceId({
    ...state,
    sourceRouting: rootState.sourceRouting ?? state.sourceRouting,
    sourceSelection: rootState.sourceSelection ?? state.sourceSelection,
  });
  const status = state.sourceStatuses?.[sourceId] ?? source?.status;
  return (
    resolvedSourceId === sourceId &&
    !!source &&
    (source.capability === "tx" ||
      source.capability === "tx_rx" ||
      source.kind === "mock_tx" ||
      source.id === "mock-tx") &&
    isSourceStreamAvailable(status)
  );
};

/**
 * Resolve the RX stream for this client, independently of global device
 * ownership. A passive client may select Mock APT while another client has
 * Mock Tx active; that client still needs its own RX subscription.
 */
export const resolveManagedRxSourceId = ({
  activeSourceId,
  requestedSourceId = null,
  selectedSourceId = null,
  sources,
}: {
  activeSourceId: string | null | undefined;
  requestedSourceId?: string | null;
  selectedSourceId?: string | null;
  sources: SourceInfo[];
}): string | null => {
  const isRxCapable = (source: SourceInfo | undefined): boolean =>
    !!source &&
    source.capability !== "tx" &&
    source.kind !== "mock_tx" &&
    source.capabilities?.can_receive !== false;
  for (const candidateId of [requestedSourceId, selectedSourceId]) {
    if (!candidateId || candidateId === activeSourceId) continue;
    const candidate = sources.find((source) => source.id === candidateId);
    if (candidate && isRxCapable(candidate)) return candidate.id;
  }
  const activeSource = sources.find((source) => source.id === activeSourceId);
  if (activeSource && isRxCapable(activeSource)) return activeSource.id;

  // The active source is process-wide and can disappear before the inventory
  // fallback is committed. Keep a surviving physical RX stream alive rather
  // than tearing down the subscriber's independent stream and waiting for a
  // new click. Mock APT remains the final fallback when no hardware RX source
  // is left.
  return (
    sources.find(
      (source) =>
        isRxCapable(source) &&
        source.capability !== "mock" &&
        source.kind !== "mock_apt" &&
        source.id !== "mock-apt",
    )?.id ??
    sources.find((source) => isRxCapable(source))?.id ??
    null
  );
};

const clearManagedRxWatchdog = (): void => {
  if (managedRxWatchdog) clearInterval(managedRxWatchdog.timer);
  managedRxWatchdog = null;
};

/**
 * Drop the current managed Rx subscription so the next sync re-establishes it.
 *
 * `cancelPending` also clears the watchdog and queued option writes when
 * the desired source changes.
 */
const dropManagedRxSubscription = ({
  immediate,
  cancelPending,
}: {
  immediate: boolean;
  cancelPending: boolean;
}): void => {
  if (cancelPending) {
    clearManagedRxWatchdog();
    managedRxOptionsScheduler.cancel();
    pendingManagedRxSubscribeOverrides = null;
  }
  managedRxSubscription?.unsubscribe({ immediate });
  managedRxSubscription = null;
  managedRxSourceId = null;
  managedRxStartupFrameRequestSourceId = null;
};

const armManagedRxWatchdog = (
  sourceId: string,
  dispatch: Dispatch,
  getState: () => any,
): void => {
  if (managedRxWatchdog?.sourceId === sourceId) return;
  clearManagedRxWatchdog();
  const timer = setInterval(() => {
    const watchdog = managedRxWatchdog;
    const subscription = managedRxSubscription;
    if (
      watchdog?.sourceId !== sourceId ||
      subscription?.stream.sourceId !== sourceId
    ) return;

    if (
      document.hidden ||
      subscriberPausedBySource.get(sourceId) === true ||
      wsInstance.ws?.readyState !== WebSocket.OPEN
    ) {
      watchdog.lastProgress = performance.now();
      return;
    }

    const options = subscription.effectiveOptions;
    const timeout = options.mode === "rx" && options.frameRate
      ? Math.max(RX_STALL_TIMEOUT_MS, 3_000 / options.frameRate)
      : RX_STALL_TIMEOUT_MS;
    if (performance.now() - watchdog.lastProgress < timeout) return;

    if (watchdog.attempts === 0) {
      watchdog.attempts = 1;
      watchdog.lastProgress = performance.now();
      dropManagedRxSubscription({ immediate: true, cancelPending: false });
      pendingManagedRxSubscribeOverrides =
        options.mode === "rx" ? options : null;
      syncManagedStreamSubscriptions(dispatch, getState);
    } else if (watchdog.attempts === 1) {
      watchdog.attempts = 2;
      publishSourceTransport(
        dispatch, getState, sourceId, "rx", "failed", RX_STALL_MESSAGE, true,
      );
    }
  }, 1_000);
  managedRxWatchdog = { sourceId, timer, lastProgress: performance.now(), attempts: 0 };
};

const syncManagedStreamSubscriptions = (
  dispatch: Dispatch,
  getState: () => any,
  rxOptionsOverride?: Partial<Omit<RxDeviceOptions, "mode">>,
  publishMode: DeviceOptionPublishMode = "immediate",
): void => {
  if (!sourceModeStreamManager) return;
  if (wsInstance.ws?.readyState !== WebSocket.OPEN) return;
  const rootState = getState();
  const state = rootState.websocket;
  const requestedSource = requestedSourceId
    ? (state.sources ?? []).find(
        (source: SourceInfo) => source.id === requestedSourceId,
      )
    : null;
  const selectedSourceId =
    rootState.sourceSelection?.selectedSourceId ??
    state.sourceSelection?.selectedSourceId;
  const selectedSource = selectedSourceId
    ? (state.sources ?? []).find(
        (source: SourceInfo) => source.id === selectedSourceId,
      )
    : null;
  const desiredRxSourceId = resolveManagedRxSourceId({
    activeSourceId: state.activeSourceId,
    requestedSourceId: requestedSource?.id ?? null,
    selectedSourceId: selectedSource?.id ?? null,
    sources: state.sources ?? [],
  });
  const desiredRxSource = (state.sources ?? []).find(
    (source: SourceInfo) => source.id === desiredRxSourceId,
  );
  // Resolve the desired Tx source before deciding the Rx subscription: a
  // half-duplex device (HackRF) cannot stream Rx and Tx simultaneously. When
  // the *active* source wants its Tx stream (standby preview or transmitting),
  // the Rx subscription must be released first or the backend arbitration
  // (`has_conflicting_mode`) rejects the Tx subscribe. A bound Tx source that
  // differs from the active source (Tx Suite with a separate Rx device) does
  // not conflict, so its Rx stream stays.
  const txSourceId = resolveManagedTxSourceId({
    ...state,
    sourceRouting: getState().sourceRouting,
    sourceSelection: rootState.sourceSelection,
  });
  const txSource = (state.sources ?? []).find(
    (source: SourceInfo) => source.id === txSourceId,
  );
  const txStatus =
    (txSourceId && state.sourceStatuses?.[txSourceId]) || txSource?.status;
  const wantsTx =
    !!txSource &&
    (txSource.capability === "tx" ||
      txSource.capability === "tx_rx" ||
      txSource.kind === "mock_tx" ||
      txSource.id === "mock-tx") &&
    isSourceStreamAvailable(txStatus);
  const txSourceConflictsWithActiveRx =
    wantsTx &&
    txStreamConflictsWithActiveRx({
      activeSourceId: desiredRxSource?.id,
      txSource,
    });

  // Release an existing Tx stream before opening Rx on the same half-duplex
  // device. The backend keeps an unsubscribed stream entry briefly for late
  // subscribers, so Rx must not race that grace period and get rejected by
  // the half-duplex arbitration guard.
  if (!wantsTx || !txSourceId) {
    managedTxOptionsScheduler.cancel();
    managedTxSubscription?.unsubscribe({ immediate: true });
    managedTxSubscription = null;
    managedTxSourceId = null;
  } else if (managedTxSourceId !== txSourceId) {
    managedTxOptionsScheduler.cancel();
    managedTxSubscription?.unsubscribe({ immediate: true });
    managedTxSubscription = null;
    managedTxSourceId = null;
  }

  const wantsRx =
    !!desiredRxSource?.iq_format &&
    desiredRxSource.capabilities?.can_receive !== false &&
    // Hold the transport through a stale device: acquisition is
    // subscriber-driven, so unsubscribing here would idle the device and make
    // the stale state permanent (permanent Loading in the UI).
    shouldHoldSourceSubscription(
      state.sourceStatuses?.[desiredRxSource.id] ?? desiredRxSource.status,
    ) &&
    !txSourceConflictsWithActiveRx;
  const rxSourceId = wantsRx ? desiredRxSource.id : null;
  if (
    rxSourceId &&
    rxOptionsOverride &&
    managedRxSubscribePendingSourceId === rxSourceId
  ) {
    pendingManagedRxSubscribeOverrides = resolveManagedRxSubscribeOverrides(
      pendingManagedRxSubscribeOverrides,
      rxOptionsOverride,
    );
  }
  if ((managedRxSourceId ?? managedRxWatchdog?.sourceId ?? null) !== rxSourceId) {
    dropManagedRxSubscription({
      immediate: shouldImmediatelyResetManagedRxSubscription({
        currentSourceId: managedRxSourceId,
        nextSourceId: rxSourceId,
      }),
      cancelPending: true,
    });
  }
  if (
    rxSourceId &&
    desiredRxSource &&
    !managedRxSubscription &&
    managedRxSubscribePendingSourceId !== rxSourceId
  ) {
    const subscribeOverrides = resolveManagedRxSubscribeOverrides(
      pendingManagedRxSubscribeOverrides,
      rxOptionsOverride,
    );
    pendingManagedRxSubscribeOverrides = null;
    managedRxSubscribePending = true;
    managedRxSubscribePendingSourceId = rxSourceId;
    const key = { sourceId: rxSourceId, mode: "rx" as const };
    void sourceModeStreamManager
      .subscribe(
        key,
        buildManagedRxOptions(getState(), desiredRxSource, subscribeOverrides),
        (event) =>
          handleManagedStreamEvent(rxSourceId, "rx", event, dispatch, getState),
        {
          paused: subscriberPausedBySource.get(rxSourceId) === true,
        },
      )
      .then((subscription) => {
        if (managedRxSubscribePendingSourceId === rxSourceId) {
          managedRxSubscribePending = false;
          managedRxSubscribePendingSourceId = null;
        }
        const currentState = getState();
        const currentTxSourceId = resolveManagedTxSourceId({
          ...currentState.websocket,
          sourceRouting: currentState.sourceRouting,
          sourceSelection: currentState.sourceSelection,
        });
        const currentTxSource = (currentState.websocket.sources ?? []).find(
          (source: SourceInfo) => source.id === currentTxSourceId,
        );
        if (
          !isCurrentManagedRxTarget(currentState, rxSourceId) ||
          txStreamConflictsWithActiveRx({
            activeSourceId: rxSourceId,
            txSource: currentTxSource,
          })
        ) {
          subscription.unsubscribe({ immediate: true });
          syncManagedStreamSubscriptions(dispatch, getState);
          return;
        }
        managedRxSubscription = subscription;
        managedRxSourceId = rxSourceId;
        armManagedRxWatchdog(rxSourceId, dispatch, getState);
        subscription.setDeliveryPolicy(
          getStreamDeliveryDemandPolicy({ sourceId: rxSourceId, mode: "rx" }),
        );
        const paused = subscriberPausedBySource.get(rxSourceId);
        // The resume may have arrived while subscribe() was still pending.
        // Absence from the map means playing, and must undo a subscription
        // that was initially created with paused=true.
        subscription.setPaused(paused === true);
        if (pendingManagedRxFrameRequestSourceId === rxSourceId) {
          pendingManagedRxFrameRequestSourceId = null;
          // Put the latest universal center on the managed device stream
          // before arming the one-shot. WebSocket ordering then guarantees
          // the frame is acquired from the same range the paused canvas has
          // already requested, instead of resuming the old center later.
          syncManagedStreamSubscriptions(
            dispatch,
            getState,
            resolveLocalRxTuningOverride(
              "spectrum/setFrequencyRange",
              getState(),
            ),
            "immediate",
          );
          managedRxStartupFrameRequestSourceId = rxSourceId;
          subscription.requestNextFrame();
        }
        const latestState = getState().websocket;
        const latestReadiness =
          latestState.sourceFrameReadinessByMode?.rx ?? null;
        if (
          shouldRequestPausedManagedRxFrame({
            paused: paused === true,
            alreadyRequested:
              managedRxStartupFrameRequestSourceId === rxSourceId,
          }) ||
          shouldRequestManagedRxStartupFrame({
            activeSourceId: latestState.activeSourceId,
            rxSourceId,
            isCurrentRxTarget: isCurrentManagedRxTarget(
              getState(),
              rxSourceId,
            ),
            sourceStatus:
              latestState.sourceStatuses?.[rxSourceId] ??
              latestState.sources?.find(
                (source: SourceInfo) => source.id === rxSourceId,
              )?.status,
            hasFrame: latestReadiness?.sourceId === rxSourceId,
            alreadyRequested:
              managedRxStartupFrameRequestSourceId === rxSourceId,
          })
        ) {
          managedRxStartupFrameRequestSourceId = rxSourceId;
          subscription.requestNextFrame();
        }
        syncManagedStreamSubscriptions(dispatch, getState);
      })
      .catch((error: unknown) => {
        if (managedRxSubscribePendingSourceId === rxSourceId) {
          managedRxSubscribePending = false;
          managedRxSubscribePendingSourceId = null;
        }
        dispatch(
          setOperationalError(
            error instanceof Error ? error.message : String(error),
          ),
        );
      });
  } else if (
    managedRxSubscription &&
    desiredRxSource &&
    rxOptionsOverride !== undefined
  ) {
    // Existing subscriptions already own the backend's effective options.
    // Status/frame hydration must not replay this client's cached center as a
    // device-wide write; only an explicit device-scoped option action supplies an
    // override and is allowed to enter the scheduler.
    const currentOptions = managedRxSubscription.effectiveOptions;
    if (currentOptions.mode === "rx") {
      const pendingOptions = managedRxOptionsScheduler.getPendingValue();
      managedRxOptionsScheduler.submit(
        mergeManagedRxOptions(
          currentOptions,
          rxOptionsOverride,
          pendingOptions?.mode === "rx" ? pendingOptions : undefined,
        ),
        publishMode,
      );
    }
  }
  if (managedRxSubscription && rxSourceId) {
    const latestState = getState().websocket;
    const latestReadiness = latestState.sourceFrameReadinessByMode?.rx ?? null;
    const rxStatus =
      latestState.sourceStatuses?.[rxSourceId] ?? desiredRxSource.status;
    if (
      shouldRequestManagedRxStartupFrame({
        activeSourceId: latestState.activeSourceId,
        rxSourceId,
        isCurrentRxTarget: isCurrentManagedRxTarget(getState(), rxSourceId),
        sourceStatus: rxStatus,
        hasFrame: latestReadiness?.sourceId === rxSourceId,
        alreadyRequested: managedRxStartupFrameRequestSourceId === rxSourceId,
      })
    ) {
      managedRxStartupFrameRequestSourceId = rxSourceId;
      managedRxSubscription.requestNextFrame();
    }
  }
  // A source handoff can commit after the stream acknowledgement. In that
  // ordering the stream_opened event was intentionally ignored while the old
  // source was still active, leaving the transport stuck at warming even
  // though the manager has a real epoch and is delivering frames.
  if (
    managedRxSubscription &&
    shouldPublishManagedRxTransportReady({
      isCurrentRxTarget: isCurrentManagedRxTarget(getState(), rxSourceId!),
      streamEpoch: managedRxSubscription.streamEpoch,
    }) &&
    (getState().websocket.sourceTransportByMode?.rx?.sourceId !== rxSourceId ||
      getState().websocket.sourceTransportByMode?.rx?.phase !== "ready")
  ) {
    publishSourceTransport(dispatch, getState, rxSourceId, "rx", "ready");
  }

  if (
    wantsTx &&
    txSourceId &&
    !(
      txSourceConflictsWithActiveRx &&
      managedRxSubscribePendingSourceId === txSourceId
    ) &&
    !managedTxSubscription &&
    !managedTxSubscribePending
  ) {
    managedTxSubscribePending = true;
    managedTxSubscribePendingSourceId = txSourceId;
    const key = { sourceId: txSourceId, mode: "tx" as const };
    const txOptions: ManagedTxStreamOptions =
      pendingManagedTxOptions ?? buildManagedTxOptions(getState());
    void sourceModeStreamManager
      .subscribe(
        key,
        txOptions,
        (event) =>
          handleManagedStreamEvent(txSourceId, "tx", event, dispatch, getState),
        {
          // Tx transmission is global. A client may switch its local view,
          // but it must never locally pause the managed Tx subscription: that
          // would make the stop control ineffective from another client and
          // would leave this client filtering the globally advancing stream.
          paused: false,
        },
      )
      .then((subscription) => {
        const optionsAfterSubscribe = resolveManagedTxOptionsAfterSubscribe({
          openingOptions: txOptions,
          pendingOptions: pendingManagedTxOptions,
        });
        managedTxSubscribePending = false;
        managedTxSubscribePendingSourceId = null;
        if (!isCurrentManagedTxTarget(getState(), txSourceId)) {
          subscription.unsubscribe({ immediate: true });
          const desiredTxSourceId = resolveManagedTxSourceId({
            ...getState().websocket,
            sourceRouting: getState().sourceRouting,
            sourceSelection: getState().sourceSelection,
          });
          if (
            shouldReconcileAfterStaleManagedSubscription({
              openedSourceId: txSourceId,
              desiredSourceId: desiredTxSourceId,
            })
          ) {
            syncManagedStreamSubscriptions(dispatch, getState);
          }
          return;
        }
        managedTxSubscription = subscription;
        managedTxSourceId = txSourceId;
        pendingManagedTxOptions = null;
        if (optionsAfterSubscribe !== txOptions) {
          // The subscription was opened with standby/hydration settings, but
          // Start Tx arrived before its promise settled. Apply the queued
          // Start Tx geometry immediately instead of waiting for a slider.
          void subscription
            .updateOptions(optionsAfterSubscribe)
            .catch(() => undefined);
        }
        // Mock Tx standby is request-driven by the presentation route. The
        // subscription can complete after an explicit request has already
        // arrived, so replay only that queued request here; never create an
        // unsolicited second preview on subscription hydration.
        const hasPendingTxFrameRequest =
          pendingManagedTxFrameRequestSourceId === txSourceId;
        if (hasPendingTxFrameRequest) {
          // The request below fulfills the request that arrived while the
          // managed subscription was still opening.
          pendingManagedTxFrameRequestSourceId = null;
        }
        subscription.setPaused(false);
        if (hasPendingTxFrameRequest) {
          subscription.requestNextFrame();
        }
        syncManagedStreamSubscriptions(dispatch, getState);
      })
      .catch((error: unknown) => {
        managedTxSubscribePending = false;
        managedTxSubscribePendingSourceId = null;
        dispatch(
          setOperationalError(
            error instanceof Error ? error.message : String(error),
          ),
        );
      });
  } else if (managedTxSubscription) {
    // Tx transmission is global, so a status-only transition must keep the
    // managed subscriber open and unpaused while this client changes views.
    managedTxSubscription.setPaused(false);
    if (pendingManagedTxOptions) {
      managedTxOptionsScheduler.submit(pendingManagedTxOptions, publishMode);
      pendingManagedTxOptions = null;
    }
  }
  if (
    managedTxSubscription &&
    shouldPublishManagedTxTransportReady({
      isCurrentTxTarget: isCurrentManagedTxTarget(getState(), txSourceId!),
      streamEpoch: managedTxSubscription.streamEpoch,
    }) &&
    (getState().websocket.sourceTransportByMode?.tx?.sourceId !== txSourceId ||
      getState().websocket.sourceTransportByMode?.tx?.phase !== "ready")
  ) {
    publishSourceTransport(dispatch, getState, txSourceId!, "tx", "ready");
  }
};

const MANAGED_STREAM_OPTION_ACTIONS = new Set([
  "spectrum/setFrequencyRange",
  "spectrum/setSignalAreaAndRange",
  "spectrum/setSampleRate",
  "spectrum/setFftSize",
  "spectrum/setTxGeometry",
  "spectrum/setTxCenterFrequencyHz",
  "spectrum/setTxSampleRateHz",
  "spectrum/setTxSignal",
  "spectrum/setTxPowerDbm",
  "spectrum/setTxIfftSize",
  "spectrum/setTxViewerSampleRateHz",
  "sourceRouting/setSourceBinding",
  "sourceRouting/setSourceBindings",
]);

const hasFftSizeInSettingsBundle = (action: {
  type: string;
  payload?: unknown;
}): boolean => {
  if (
    action.type !== "spectrum/setSdrSettingsBundle" ||
    typeof action.payload !== "object" ||
    action.payload === null ||
    !("fftSize" in action.payload)
  ) {
    return false;
  }

  const fftSize = (action.payload as { fftSize?: unknown }).fftSize;
  return typeof fftSize === "number" && Number.isFinite(fftSize) && fftSize > 0;
};

const MANAGED_TX_STREAM_OPTION_ACTIONS = new Set([
  "spectrum/setTxGeometry",
  "spectrum/setTxCenterFrequencyHz",
  "spectrum/setTxSampleRateHz",
  "spectrum/setTxSignal",
  "spectrum/setTxPowerDbm",
  "spectrum/setTxIfftSize",
  "spectrum/setTxViewerSampleRateHz",
]);

export const shouldSyncManagedStreamOptions = (type: string): boolean =>
  MANAGED_STREAM_OPTION_ACTIONS.has(type);

const LOCAL_RX_TUNING_ACTIONS = new Set([
  "spectrum/setFrequencyRange",
  "spectrum/setSignalAreaAndRange",
  "spectrum/setSampleRate",
  "spectrum/setFftSize",
]);

export const resolveLocalRxTuningOverride = (
  type: string,
  state: any,
  requestedFrequencyRange?: { min: number; max: number },
): Partial<Omit<RxDeviceOptions, "mode">> => {
  const range = requestedFrequencyRange ?? state.spectrum?.frequencyRange;
  const rangeOptions =
    range &&
    Number.isFinite(range.min) &&
    Number.isFinite(range.max) &&
    range.max > range.min
      ? {
          minFrequencyHz: Math.round(range.min),
          maxFrequencyHz: Math.round(range.max),
        }
      : {};
  const channelOptions = {
    ...rangeOptions,
    ...(typeof state.spectrum?.activeSignalArea === "string"
      ? { signalArea: state.spectrum.activeSignalArea }
      : {}),
    originId: CLIENT_ORIGIN_ID,
  };
  if (type === "spectrum/setSampleRate") {
    const sampleRateHz = state.spectrum?.sampleRateHz;
    const centerFrequencyHz =
      range &&
      typeof range.min === "number" &&
      typeof range.max === "number" &&
      Number.isFinite(range.min) &&
      Number.isFinite(range.max) &&
      range.max > range.min
        ? (range.min + range.max) / 2
        : null;
    return typeof sampleRateHz === "number" &&
      Number.isFinite(sampleRateHz) &&
      sampleRateHz > 0
      ? {
          sampleRateHz,
          ...(centerFrequencyHz !== null ? { centerFrequencyHz } : {}),
          ...channelOptions,
        }
      : {};
  }
  if (type === "spectrum/setFftSize") {
    const fftSize = state.spectrum?.fftSize;
    return typeof fftSize === "number" &&
      Number.isFinite(fftSize) &&
      fftSize > 0
      ? { fftSize }
      : {};
  }
  if (!LOCAL_RX_TUNING_ACTIONS.has(type)) return {};
  const centerFrequencyHz =
    rangeOptions && range
      ? (range.min + range.max) / 2
      : sourceCenterFrequencyHz(state);
  return Number.isFinite(centerFrequencyHz) && centerFrequencyHz > 0
    ? { centerFrequencyHz, ...channelOptions }
    : {};
};

const sameAesKeyReference = (
  current: CryptoKey | null,
  next: CryptoKey | null,
): boolean => current === next;

const resetManagedStreamPipeline = (recreate: boolean): void => {
  managedRxOptionsScheduler.cancel();
  managedTxOptionsScheduler.cancel();
  unsubscribeDeliveryDemandListener?.();
  unsubscribeDeliveryDemandListener = null;
  managedRxSubscription?.unsubscribe();
  managedTxSubscription?.unsubscribe();
  clearManagedRxWatchdog();
  managedRxSubscription = null;
  managedTxSubscription = null;
  managedRxSourceId = null;
  managedTxSourceId = null;
  managedRxSubscribePending = false;
  managedRxSubscribePendingSourceId = null;
  managedRxStartupFrameRequestSourceId = null;
  managedTxSubscribePending = false;
  managedTxSubscribePendingSourceId = null;
  pendingManagedTxFrameRequestSourceId = null;
  sourceModeStreamManager?.dispose();
  sourceModeStreamManager = null;
  multiplexedStreamTransport?.dispose();
  multiplexedStreamTransport = null;
  presentationController.reset();

  if (recreate && wsInstance.enabled && wsInstance.url && wsInstance.aesKey) {
    multiplexedStreamTransport = createMultiplexedStreamTransport({
      url: wsInstance.url,
      aesKey: wsInstance.aesKey,
    });
    sourceModeStreamManager = createSourceModeStreamManager({
      transportFactory: multiplexedStreamTransport.transportFactory,
    });
    installDeliveryDemandListener();
  }
};

const cleanupSocket = () => {
  requestedSourceId = null;
  if (wsInstance.reconnectTimeout) {
    clearTimeout(wsInstance.reconnectTimeout);
    wsInstance.reconnectTimeout = null;
  }

  if (wsInstance.ws) {
    wsInstance.ws.onclose = null;
    wsInstance.ws.onerror = null;
    wsInstance.ws.onmessage = null;
    wsInstance.ws.onopen = null;
    wsInstance.ws.close();
    wsInstance.ws = null;
  }
  resetManagedStreamPipeline(false);

  pendingDataUpdate = null;
  pendingStatusUpdates = null;
  demodFrameQueue.clear();
  wsInstance.disposed = true;
};

export const resolveTxPreviewSourceId = (
  state: any,
  sourceBindingGroup = "tx-suite",
): string | null => {
  const boundSourceId =
    state.sourceRouting?.bindings?.[`${sourceBindingGroup}:tx`];
  if (typeof boundSourceId === "string" && boundSourceId.length > 0) {
    return boundSourceId;
  }
  const activeSource = (state.sources ?? []).find(
    (source: SourceInfo) => source.id === state.activeSourceId,
  );
  if (!activeSource) return null;
  const mode = resolveSourceModeManagement({ source: activeSource });
  return mode.shouldRequestTxPreview ? activeSource.id : null;
};

/** Apply the local Tx-preview state before the backend status round trip. */
export const applyOptimisticTxPreviewState = (
  sources: SourceInfo[],
  sourceId: string | null,
): SourceInfo[] => {
  if (!sourceId) return sources;
  return sources.map((source) =>
    source.id === sourceId
      ? { ...source, status: "standby", paused: false }
      : source,
  );
};

const clearTxPreviewFrames = (
  getState: () => any,
  sourceIdOverride?: string | null,
) => {
  const state = getState().websocket;
  const txSourceId =
    sourceIdOverride ??
    resolveTxPreviewSourceId({
      ...state,
      sourceRouting: getState().sourceRouting,
    });
  if (!txSourceId) return;

  presentationController.resetSlot(txSourceId, "tx");
  sourceSpectrumRuntime.reset(txSourceId);
  // Clearing the binding is the explicit Tx -> Rx presentation boundary.
  presentationController.selectSource(txSourceId, "rx", true);
};

/**
 * Do not create a new raw-I/Q transport while the device is recovering.
 *
 * The control socket remains the lifecycle owner and continues to report
 * hotplug status. During USB recovery the raw stream may close, but opening a
 * replacement every retry interval only creates a socket storm and can make
 * the first post-reconnect payload miss the renderer. An already-open socket
 * is intentionally allowed to remain warm; this gate only applies to new
 * sockets.
 */
/** Publishes only transport boundary changes; raw frame traffic never enters Redux. */
const publishSourceTransport = (
  dispatch: Dispatch,
  getState: () => any,
  sourceId: string,
  mode: StreamControlMode,
  phase: "warming" | "ready" | "failed",
  error: string | null = null,
  replaceFailure = false,
) => {
  const websocket = getState().websocket;
  const current = websocket.sourceTransportByMode?.[mode] ?? {
    sourceId: null,
    phase: "idle" as const,
    error: null,
  };
  if (
    !replaceFailure &&
    current?.phase === "failed" &&
    current.sourceId !== sourceId
  ) {
    return;
  }
  if (
    mode === "rx" &&
    phase !== "failed" &&
    managedRxWatchdog?.sourceId === sourceId &&
    managedRxWatchdog.attempts === 2
  ) {
    return;
  }
  const nextTransport = { sourceId, phase, error };
  const sourceTransportByMode = {
    ...(websocket.sourceTransportByMode ?? {
      rx: {
        sourceId: null,
        phase: "idle" as const,
        error: null,
      },
      tx: { sourceId: null, phase: "idle" as const, error: null },
    }),
    [mode]: nextTransport,
  };
  if (!equalValue(current, nextTransport)) {
    dispatch(
      updateDeviceState({
        sourceTransportByMode,
      }),
    );
  }
};

export const shouldRetireRemovedSourceRequest = ({
  requestedSourceId,
  sources,
}: {
  requestedSourceId: string | null;
  sources: SourceInfo[];
}): boolean =>
  requestedSourceId !== null &&
  !sources.some((source) => source.id === requestedSourceId);

export const resolveSourceSelectionAfterFailedSwitch = ({
  failedSourceId,
  activeSourceId,
  selectedSourceId,
}: {
  failedSourceId: string;
  activeSourceId: string | null;
  selectedSourceId: string | null;
}): { fallbackSourceId: string } | null =>
  activeSourceId &&
  activeSourceId !== failedSourceId &&
  selectedSourceId === failedSourceId
    ? { fallbackSourceId: activeSourceId }
    : null;

/**
 * A hardware reader can disappear while the control socket is still alive.
 * When the backend publishes the resulting Mock APT fallback, treat that
 * active-source change as authoritative only when the old source is also
 * absent from the global inventory. A normal peer-tab source switch changes
 * the active source without removing the old source from any client's list.
 */
export const resolveSourceSelectionAfterBackendFallback = ({
  previousActiveSourceId,
  nextActiveSourceId,
  selectedSourceId,
  selectionIntentSourceId,
  sources,
}: {
  previousActiveSourceId: string | null;
  nextActiveSourceId: string;
  selectedSourceId: string | null;
  selectionIntentSourceId: string | null;
  sources: SourceInfo[];
}): { fallbackSourceId: string } | null =>
  previousActiveSourceId &&
  previousActiveSourceId !== "mock-apt" &&
  nextActiveSourceId === "mock-apt" &&
  !sources.some((source) => source.id === previousActiveSourceId) &&
  (selectedSourceId === previousActiveSourceId ||
    selectionIntentSourceId === previousActiveSourceId)
    ? { fallbackSourceId: nextActiveSourceId }
    : null;

/** Announce the Tx mode boundary without enabling RF transmission. */
const announceTxStandbyForSource = (
  sourceId: string | null | undefined,
  getState: () => any,
): void => {
  if (!sourceId || wsInstance.ws?.readyState !== WebSocket.OPEN) return;
  const source = (getState().websocket.sources ?? []).find(
    (candidate: SourceInfo) => candidate.id === sourceId,
  );
  if (!source) return;
  const mode = resolveSourceModeManagement({ source });
  if (!mode.canTransmit) return;
  wsInstance.ws.send(
    JSON.stringify({
      type: "status",
      scope: "device",
      ...resolveTxStandbyAnnouncement(source),
    }),
  );
};

// WebSocket message processing
export const processWebSocketMessage = (
  dispatch: Dispatch,
  getState: () => any,
  parsedData: any,
) => {
  // Validate the message first (skip binary data for performance)
  if (!processWebSocketMessageWithValidation(dispatch, getState, parsedData)) {
    console.warn("WebSocket message failed validation:", parsedData);
    return;
  }

  // Promote reconnect TCP opens only after real control-plane traffic arrives.
  // Also clear sticky control-plane "error" left by older stream/source races
  // once healthy control messages prove the socket is still live.
  const connectionStatus = getState().websocket.connectionStatus;
  if (
    !getState().websocket.isConnected &&
    getState().websocket.hasConnectedOnce &&
    (connectionStatus === "connecting" || connectionStatus === "reconnecting")
  ) {
    dispatch(setConnected());
  } else if (getState().websocket.isConnected && connectionStatus === "error") {
    dispatch(setConnected());
  }

  if (parsedData?.type === "tx_safety") {
    dispatch(
      setTxSafetyResult({
        sourceId: parsedData.source_id,
        effectivePowerDbm: parsedData.effective_power_dbm,
        maximumSafePowerDbm: parsedData.maximum_safe_power_dbm,
        minimumIqPowerFloorDbm: parsedData.minimum_iq_power_floor_dbm,
        recommendedIfftSize: parsedData.recommended_ifft_size,
        effectiveIfftSize: parsedData.effective_ifft_size,
        vgaGainDb: parsedData.vga_gain_db,
        ampEnabled: parsedData.amp_enabled,
        safetyClamped: parsedData.safety_clamped,
        validationErrors: parsedData.validation_errors,
      }),
    );
    return;
  }

  if (parsedData?.type === "signals_defaults") {
    if (!isValidSignalsDefaultsMessage(parsedData)) {
      console.error("Signals defaults message validation failed:", parsedData);
      return;
    }

    // Keep YAML defaults as a distinct, atomic snapshot. Mutable source
    // settings and user preferences remain separate from this read-only data.
    dispatch(
      updateDeviceState({
        signalsDefaults: parsedData.sdr,
      }),
    );
    return;
  }

  if (parsedData?.type === "signal_display_settings") {
    const deviceSettings = {
      fftSize: parsedData.fft_size,
      fftFrameRate: parsedData.frame_rate,
      ...(typeof parsedData.gain === "number" ? { gain: parsedData.gain } : {}),
      ...(typeof parsedData.hackrf_lna_gain === "number"
        ? { hackrfLnaGain: parsedData.hackrf_lna_gain }
        : {}),
      ...(typeof parsedData.hackrf_vga_gain === "number"
        ? { hackrfVgaGain: parsedData.hackrf_vga_gain }
        : {}),
      ...(typeof parsedData.hackrf_amp_enable === "boolean"
        ? { hackrfAmpEnabled: parsedData.hackrf_amp_enable }
        : {}),
      ...(typeof parsedData.tuner_bandwidth === "number"
        ? { hackrfBasebandBandwidth: parsedData.tuner_bandwidth }
        : {}),
      ...(typeof parsedData.ppm === "number" ? { ppm: parsedData.ppm } : {}),
      ...(typeof parsedData.tuner_agc === "boolean"
        ? { tunerAGC: parsedData.tuner_agc }
        : {}),
    };
    const currentSpectrum = getState().spectrum ?? {};
    const knownSettings = Object.entries(deviceSettings).filter(
      ([key]) => currentSpectrum[key] !== undefined,
    );
    const settingsChanged =
      knownSettings.length === 0 ||
      knownSettings.some(
        ([key, value]) =>
          JSON.stringify(currentSpectrum[key]) !== JSON.stringify(value),
      );
    if (settingsChanged) {
      dispatch(setDeviceSdrSettingsBundle(deviceSettings));
    }
    return;
  }

  // Status messages (backend-driven device state)
  if (parsedData?.type === "source_info") {
    if (!isValidSourceInfoMessage(parsedData)) {
      console.error("Source info message validation failed:", parsedData);
      return;
    }

    try {
      const previousActiveSourceId = getState().websocket.activeSourceId;
      const previousSources = getState().websocket.sources ?? [];
      const sourceSelection = getState().sourceSelection ?? {};
      const backendFallback = resolveSourceSelectionAfterBackendFallback({
        previousActiveSourceId: previousActiveSourceId ?? null,
        nextActiveSourceId: parsedData.active_source,
        selectedSourceId: sourceSelection.selectedSourceId ?? null,
        selectionIntentSourceId:
          sourceSelection.selectionIntentSourceId ?? null,
        sources: parsedData.sources,
      });
      if (parsedData.active_source !== previousActiveSourceId) {
        pendingDataUpdate = null;
        const selectedSourceId = sourceSelection.selectedSourceId ?? null;
        // A process-wide handoff invalidates the shared legacy frame only
        // when this tab was presenting the old/new control source. Preserve a
        // subscriber-local view when another tab changes the active device.
        if (
          !selectedSourceId ||
          selectedSourceId === previousActiveSourceId ||
          selectedSourceId === parsedData.active_source
        ) {
          clearSpectrumFrames(dispatch);
        }
        // The backend commonly confirms a source handoff with source_info
        // rather than a separate active_source event. Commit the presentation
        // target here so the first managed frame is not rejected as stale
        // while its slot is still in the switching phase.
        presentationController.commitActiveSource(parsedData.active_source);
      }
      let sources =
        parsedData.active_source !== previousActiveSourceId
          ? preserveTransmittingSourceStatuses(
              previousSources,
              parsedData.sources,
            )
          : parsedData.sources;
      sources = preserveBoundTxStandbyStatuses(
        previousSources,
        sources,
        getState().sourceRouting?.bindings?.["tx-suite:tx"] ?? null,
      );
      if (backendFallback) {
        // A fallback snapshot can race the inventory refresh and briefly carry
        // the just-removed hardware entry. Do not expose it as selectable or
        // React will immediately retry the failed hardware request.
        sources = sources.filter(
          (source: SourceInfo) => source.id !== previousActiveSourceId,
        );
        const requestedRange = getState().spectrum?.frequencyRange;
        if (
          requestedRange &&
          Number.isFinite(requestedRange.min) &&
          Number.isFinite(requestedRange.max) &&
          requestedRange.min >= 0 &&
          requestedRange.max > requestedRange.min
        ) {
          // Seed the new fallback subscription with the existing acquisition
          // window. Mock defaults can have a different center for the same
          // rate, causing its first frame to cross DC after a positive tune.
          // The stream acknowledgement will replace this optimistic snapshot.
          sources = sources.map((source: SourceInfo) =>
            source.id === backendFallback.fallbackSourceId
              ? {
                  ...source,
                  sdr: {
                    ...source.sdr,
                    settings: {
                      ...source.sdr.settings,
                      sample_rate: requestedRange.max - requestedRange.min,
                      center_frequency: (requestedRange.min + requestedRange.max) / 2,
                    },
                  },
                }
              : source,
          );
        }
        requestedSourceId = null;
        dispatch(setSelectedSourceId(backendFallback.fallbackSourceId));
        dispatch(setSelectionIntentSourceId(null));
        dispatch(setPendingSourceSwitchId(null));
        dispatch(setOperationalError(""));
      }
      pruneRemovedSourcePauseState(
        previousSources,
        sources,
        subscriberPausedBySource,
      );
      persistSubscriberPauseIntent();
      const requestedSourceWasRemoved = shouldRetireRemovedSourceRequest({
        requestedSourceId,
        sources,
      });
      if (requestedSourceWasRemoved) {
        // Hot-unplug can arrive after the failed select response. Retire the
        // speculative target before the next reconciliation pass, otherwise
        // the UI keeps retrying a source that no longer exists.
        requestedSourceId = null;
        dispatch(
          updateDeviceState({
            sourceTransportByMode: {
              rx: { sourceId: null, phase: "idle", error: null },
              tx: { sourceId: null, phase: "idle", error: null },
            },
            sourceFrameReadinessByMode: { rx: null, tx: null },
          }),
        );
        dispatch(setOperationalError(""));
      }
      const activeSource =
        sources.find(
          (source: SourceInfo) => source.id === parsedData.active_source,
        ) ??
        sources[0] ??
        null;
      const derived = activeSource
        ? deriveLegacyStateFromSource(activeSource)
        : {};
      const sourceStatuses = Object.fromEntries(
        sources.map((source: SourceInfo) => [source.id, source.status]),
      );
      if (
        "deviceState" in derived &&
        shouldClearStaleSpectrumFrames(derived.deviceState as any)
      ) {
        const staleSourceId = resolveStaleSpectrumSourceId({
          deviceState: derived.deviceState as DeviceState,
          activeSourceId: parsedData.active_source,
          selectedSourceId: getState().sourceSelection?.selectedSourceId,
          sourceStatuses,
        });
        if (staleSourceId) {
          clearSourceLiveSpectrumFrames(
            staleSourceId,
            dispatch,
            staleSourceId === parsedData.active_source ||
              staleSourceId === getState().sourceSelection?.selectedSourceId,
          );
        } else {
          clearLiveSpectrumFrames(dispatch);
        }
      }
      dispatch(restartSettled(sourceStatuses));
      if (parsedData.active_source === requestedSourceId) {
        requestedSourceId = null;
      }
      const serverIsPaused = isSourceModePaused(parsedData.active_source_mode);
      const subscriberPause = subscriberPausedBySource.get(
        parsedData.active_source,
      );
      let targetIsPaused = subscriberPause ?? serverIsPaused;
      if (subscriberPause === undefined) {
        if (
          lastExpectedPauseState !== null &&
          Date.now() - lastPauseCommandTime < 1000
        ) {
          targetIsPaused = lastExpectedPauseState;
        } else {
          lastExpectedPauseState = null;
        }
      }
      const updates: any = {
        activeSourceId: parsedData.active_source,
        activeSourceMode: parsedData.active_source_mode,
        isPaused: targetIsPaused,
        sources,
        sourceStatuses,
        ...(parsedData.active_source !== previousActiveSourceId
          ? {
              sourceFrameReadinessByMode: { rx: null, tx: null },
            }
          : {}),
        ...derived,
      };
      if (activeSource?.status) {
        // source_info is the authoritative handoff confirmation. A source
        // may still have a locally frozen presentation slot from the last
        // source switch; reconcile that slot with the backend's receiving /
        // paused status before the next frame arrives.
        presentationController.setSourceStatus(
          activeSource.id,
          activeSource.status,
        );
      }
      applyStatusUpdates(dispatch, getState, updates);
      const inventoryChanged =
        previousSources.length !== sources.length ||
        previousSources.some(
          (previous: SourceInfo) =>
            !sources.some((current) => current.id === previous.id),
        );
      if (
        parsedData.active_source !== previousActiveSourceId ||
        inventoryChanged
      ) {
        // Reconcile only at actual source/inventory boundaries. Running this
        // for every status heartbeat can reopen/fence the active stream and
        // make pause/resume controls appear frozen.
        syncManagedStreamSubscriptions(dispatch, getState);
      }
    } catch (e) {
      console.error("Failed to parse source_info message:", e);
    }
    return;
  }

  if (parsedData?.type === "active_source") {
    if (!isValidActiveSourceMessage(parsedData)) {
      console.error("Active source message validation failed:", parsedData);
      return;
    }

    try {
      const previousActiveSourceId = getState().websocket.activeSourceId;
      if (parsedData.source_id !== previousActiveSourceId) {
        pendingDataUpdate = null;
        const selectedSourceId =
          getState().sourceSelection?.selectedSourceId ?? null;
        if (
          !selectedSourceId ||
          selectedSourceId === previousActiveSourceId ||
          selectedSourceId === parsedData.source_id
        ) {
          clearSpectrumFrames(dispatch);
        }
      }
      if (parsedData.source_id === requestedSourceId) {
        requestedSourceId = null;
      }
      const serverIsPaused = isSourceModePaused(parsedData.source_mode);
      const subscriberPause = subscriberPausedBySource.get(
        parsedData.source_id,
      );
      let targetIsPaused = subscriberPause ?? serverIsPaused;
      if (subscriberPause === undefined) {
        if (
          lastExpectedPauseState !== null &&
          Date.now() - lastPauseCommandTime < 1000
        ) {
          targetIsPaused = lastExpectedPauseState;
        } else {
          lastExpectedPauseState = null;
        }
      }
      const updates: any = {
        activeSourceId: parsedData.source_id,
        activeSourceMode: parsedData.source_mode,
        isPaused: targetIsPaused,
        sources: (getState().websocket.sources ?? []).map(
          (source: SourceInfo) =>
            source.id === parsedData.source_id &&
            typeof parsedData.stream_epoch === "number"
              ? { ...source, stream_epoch: parsedData.stream_epoch }
              : source,
        ),
        ...(parsedData.source_id !== previousActiveSourceId
          ? {
              sourceFrameReadinessByMode: { rx: null, tx: null },
            }
          : {}),
      };

      presentationController.commitActiveSource(parsedData.source_id);

      const currentSources: SourceInfo[] = getState().websocket.sources ?? [];
      const activeSource =
        currentSources.find(
          (source: SourceInfo) => source.id === parsedData.source_id,
        ) ??
        currentSources[0] ??
        null;
      const derived = activeSource
        ? deriveLegacyStateFromSource(activeSource)
        : {};
      if (
        "deviceState" in derived &&
        shouldClearStaleSpectrumFrames(derived.deviceState as any)
      ) {
        const sourceStatuses = Object.fromEntries(
          currentSources.map((source: SourceInfo) => [
            source.id,
            source.status,
          ]),
        );
        const staleSourceId = resolveStaleSpectrumSourceId({
          deviceState: derived.deviceState as DeviceState,
          activeSourceId: parsedData.source_id,
          selectedSourceId: getState().sourceSelection?.selectedSourceId,
          sourceStatuses,
        });
        if (staleSourceId) {
          clearSourceLiveSpectrumFrames(
            staleSourceId,
            dispatch,
            staleSourceId === parsedData.source_id ||
              staleSourceId === getState().sourceSelection?.selectedSourceId,
          );
        } else {
          clearLiveSpectrumFrames(dispatch);
        }
      }

      const combinedUpdates = {
        ...updates,
        ...derived,
      };

      applyStatusUpdates(dispatch, getState, combinedUpdates);
    } catch (e) {
      console.error("Failed to parse active_source message:", e);
    }
    return;
  }

  if (parsedData?.type === "channels") {
    if (!isValidChannelsMessageEnhanced(parsedData)) {
      // Malformed channels must not manufacture an operational error; a
      // regressed or hostile peer could otherwise flip the UI into an error
      // state from garbage traffic. Log and ignore.
      console.error("Channels message validation failed:", parsedData);
      return;
    }

    try {
      if (typeof parsedData.mirror_spectrum_below_zero === "boolean") {
        dispatch(
          setMirrorIqBasebandBelowZero(parsedData.mirror_spectrum_below_zero),
        );
      }
      const channels = parsedData.channels as SpectrumFrame[];
      const firstChannel = channels[0];
      if (!firstChannel) {
        console.error("Channels message missing first channel:", parsedData);
        return;
      }

      const nextRange = {
        min: firstChannel.min_hz,
        max: firstChannel.max_hz,
      };
      const incomingRange = parsedData.frequency_range;
      const isLocalEcho = parsedData.origin_id === CLIENT_ORIGIN_ID;
      const targetSourceId =
        parsedData.source_id || getState().websocket.activeSourceId;
      const selectedSourceId =
        getState().sourceSelection?.selectedSourceId ?? null;
      const currentSources: SourceInfo[] = getState().websocket.sources ?? [];
      const targetSource = currentSources.find(
        (source) => source.id === targetSourceId,
      );
      const isMockTxTarget = isMockTxSource({
        id: targetSourceId,
        kind: targetSource?.kind,
      });
      const isSelectedSource = shouldApplyIncomingChannelsToSelectedSource({
        targetSourceId,
        selectedSourceId,
      });
      const currentRange = getState().spectrum?.frequencyRange;
      const currentSignalArea = getState().spectrum?.activeSignalArea;
      const incomingSignalArea =
        typeof parsedData.active_signal_area === "string" &&
        parsedData.active_signal_area.trim().length > 0
          ? parsedData.active_signal_area.trim()
          : null;
      const hasAuthoritativeSelection =
        incomingRange &&
        Number.isFinite(incomingRange.min) &&
        Number.isFinite(incomingRange.max) &&
        incomingRange.max >= incomingRange.min;
      const sameActiveSignalArea =
        typeof currentSignalArea === "string" &&
        typeof incomingSignalArea === "string" &&
        currentSignalArea.toLowerCase() === incomingSignalArea.toLowerCase();
      const preserveCurrentRange =
        isSelectedSource &&
        currentRange &&
        (isLocalEcho || incomingSignalArea === null || sameActiveSignalArea);
      const selectedRange = preserveCurrentRange
        ? currentRange
        : isSelectedSource && hasAuthoritativeSelection
          ? incomingRange
          : isSelectedSource
            ? resolveIncomingChannelsFrequencyRange(currentRange, nextRange)
            : (incomingRange ?? nextRange);
      const effectiveSignalArea = resolveIncomingChannelsActiveSignalArea({
        channels,
        currentRange: isSelectedSource ? selectedRange : null,
        incomingActiveSignalArea: isSelectedSource
          ? incomingSignalArea
          : (incomingSignalArea ?? firstChannel.label ?? null),
        currentActiveSignalArea: isSelectedSource ? currentSignalArea : null,
      });
      const persistedArea = targetSourceId
        ? getPersistedActiveSignalArea(targetSourceId)
        : null;
      const inManualMode =
        currentSignalArea === "manual" || persistedArea === "manual";

      const incomingSelectionChangesArea =
        !isMockTxTarget &&
        isSelectedSource &&
        (!currentRange ||
          (incomingSignalArea !== null &&
            (!currentSignalArea || !sameActiveSignalArea)));
      if (
        !isLocalEcho &&
        incomingSelectionChangesArea &&
        (!inManualMode || hasAuthoritativeSelection)
      ) {
        dispatch(
          setDeviceSignalAreaAndRange({
            area: effectiveSignalArea ?? firstChannel.label ?? "A",
            range: selectedRange,
          }),
        );
      }

      const targetSourceIdForState =
        parsedData.source_id || getState().websocket.activeSourceId;
      const centerFrequency =
        typeof selectedRange?.min === "number" &&
        typeof selectedRange?.max === "number"
          ? (selectedRange.min + selectedRange.max) / 2
          : null;
      const nextSources =
        !isMockTxTarget && centerFrequency !== null
          ? currentSources.map((source) =>
              source.id === targetSourceIdForState
                ? {
                    ...source,
                    sdr: {
                      ...source.sdr,
                      settings: {
                        ...source.sdr.settings,
                        ...(centerFrequency !== null
                          ? {
                              center_frequency: isSelectedSource
                                ? centerFrequency
                                : incomingRange &&
                                    Number.isFinite(incomingRange.min) &&
                                    Number.isFinite(incomingRange.max)
                                  ? (incomingRange.min + incomingRange.max) / 2
                                  : centerFrequency,
                            }
                          : {}),
                      },
                    },
                  }
                : source,
            )
          : currentSources;
      dispatch(
        updateDeviceState({
          // Channel definitions are the canonical signals.yaml catalog shared
          // by every source. The source_id scopes the selected tuning state
          // below, but must not hide A/B/C when a different connected device
          // is selected in this browser.
          channels,
          ...(!isLocalEcho && nextSources.length > 0
            ? { sources: nextSources }
            : {}),
        }),
      );
      if (
        !isLocalEcho &&
        !isMockTxTarget &&
        isSelectedSource &&
        hasAuthoritativeSelection
      ) {
        dispatch(setSdrSettingsBundle({ frequencyRange: selectedRange }));
      }
      if (parsedData.error) {
        dispatch(setOperationalError(`Error: ${parsedData.error}`));
      }
    } catch (e) {
      console.error("Failed to parse channels message:", e);
      dispatch(setOperationalError("Error: Bad JSON"));
    }
    return;
  }

  if (parsedData?.type === "status" && "source_id" in parsedData) {
    if (!isValidSourceStatusMessage(parsedData)) {
      console.error("Source status message validation failed:", parsedData);
      return;
    }

    try {
      const currentSources: SourceInfo[] = getState().websocket.sources ?? [];
      const txPreviewSourceId =
        getState().sourceRouting?.bindings?.["tx-suite:tx"] ?? null;
      const nextSources = currentSources.map((source) =>
        source.id === parsedData.source_id
          ? {
              ...source,
              // Pause broadcasts describe the transport, not the selected
              // Tx viewer mode. Keep an explicitly bound preview in standby
              // until the binding is cleared or transmission starts.
              status:
                txPreviewSourceId === parsedData.source_id &&
                source.status === "standby" &&
                parsedData.status !== "transmitting"
                  ? "standby"
                  : parsedData.status,
              loading_attempt:
                parsedData.loading_attempt ?? source.loading_attempt,
              loading_attempt_max:
                parsedData.loading_attempt_max ?? source.loading_attempt_max,
              stream_epoch: parsedData.stream_epoch ?? source.stream_epoch,
            }
          : source,
      );
      const activeSource =
        nextSources.find(
          (source) => source.id === getState().websocket.activeSourceId,
        ) ??
        nextSources[0] ??
        null;
      const derived = activeSource
        ? deriveLegacyStateFromSource(activeSource)
        : {};
      const sourceStatuses = {
        ...getState().websocket.sourceStatuses,
      };
      sourceStatuses[parsedData.source_id] =
        nextSources.find((source) => source.id === parsedData.source_id)
          ?.status ?? parsedData.status;
      dispatch(restartSettled(sourceStatuses));
      const websocketState = getState().websocket;
      if (
        shouldApplySourceStatusToPresentation({
          sourceId: parsedData.source_id,
          status: sourceStatuses[parsedData.source_id],
          activeSourceId: websocketState.activeSourceId,
          managedRxSourceId,
          subscriberPaused: subscriberPausedBySource.get(parsedData.source_id),
        })
      ) {
        presentationController.setSourceStatus(
          parsedData.source_id,
          sourceStatuses[parsedData.source_id],
        );
      }
      const updates: any = {
        sourceStatuses,
        sources: nextSources,
        ...derived,
      };
      if (
        shouldResetManagedRxStartupFrameRequest({
          sourceId: parsedData.source_id,
          status: sourceStatuses[parsedData.source_id],
          startupFrameRequestSourceId: managedRxStartupFrameRequestSourceId,
        })
      ) {
        managedRxStartupFrameRequestSourceId = null;
        const readiness =
          getState().websocket.sourceFrameReadinessByMode?.rx ?? null;
        if (readiness?.sourceId === parsedData.source_id) {
          updates.sourceFrameReadinessByMode = {
            ...(getState().websocket.sourceFrameReadinessByMode ?? {
              rx: null,
              tx: null,
            }),
            rx: null,
          };
        }
      }
      if (parsedData.source_id === getState().websocket.activeSourceId) {
        updates.deviceState = mapSourceStatusToDeviceState(parsedData.status);
        updates.deviceLoadingReason =
          parsedData.status === "loading" ||
          parsedData.status === "initializing"
            ? "connect"
            : null;
        if (
          parsedData.status === "loading" ||
          parsedData.status === "initializing" ||
          parsedData.status === "stale" ||
          parsedData.status === "disconnected"
        ) {
          clearSourceLiveSpectrumFrames(
            parsedData.source_id,
            dispatch,
            parsedData.source_id ===
              getState().sourceSelection?.selectedSourceId,
          );
        }
      }
      applyStatusUpdates(dispatch, getState, updates);
    } catch (e) {
      console.error("Failed to parse source status message:", e);
    }
    return;
  }

  if (parsedData?.type === "sdr_settings" && "source_id" in parsedData) {
    if (!isValidSourceSdrSettingsMessage(parsedData)) {
      console.error(
        "Source sdr settings message validation failed:",
        parsedData,
      );
      return;
    }

    try {
      const currentSources: SourceInfo[] = getState().websocket.sources ?? [];
      const nextSources = currentSources.map((source) =>
        source.id === parsedData.source_id
          ? {
              ...source,
              sdr: {
                ...source.sdr,
                settings: {
                  ...source.sdr.settings,
                  ...parsedData.sdr,
                },
              },
            }
          : source,
      );
      const activeSource =
        nextSources.find(
          (source) => source.id === getState().websocket.activeSourceId,
        ) ??
        nextSources[0] ??
        null;
      const derived = activeSource
        ? deriveLegacyStateFromSource(activeSource)
        : {};
      const updates: any = {
        sources: nextSources,
        ...derived,
      };
      if (pendingStatusUpdates === null) {
        pendingStatusUpdates = updates;
      } else {
        pendingStatusUpdates = { ...pendingStatusUpdates, ...updates };
      }
      if (statusBatchFrame === null) {
        statusBatchFrame = window.requestAnimationFrame(() =>
          processBatchedStatus(dispatch, getState),
        );
      }
    } catch (e) {
      console.error("Failed to parse source sdr settings message:", e);
    }
    return;
  }

  if (parsedData?.type === "error" && "source_id" in parsedData) {
    if (!isValidSourceErrorMessage(parsedData)) {
      console.error("Source error message validation failed:", parsedData);
      return;
    }

    const isPendingSourceSwitchFailure =
      parsedData.code === "source_switch_failed" &&
      parsedData.source_id === requestedSourceId;
    const activeSourceId = getState().websocket.activeSourceId;
    const sourceIsInInventory = (getState().websocket.sources ?? []).some(
      (source: SourceInfo) => source.id === parsedData.source_id,
    );
    const isRetiredFallbackFailure =
      parsedData.code === "source_switch_failed" &&
      activeSourceId === "mock-apt" &&
      !sourceIsInInventory;
    if (isRetiredFallbackFailure && !isPendingSourceSwitchFailure) {
      return;
    }
    if (isPendingSourceSwitchFailure) {
      // The backend kept the previous source active. Drop the speculative
      // target transport and immediately restore that active source instead
      // of leaving the presentation state waiting on a socket that can never
      // publish a valid frame.
      publishSourceTransport(
        dispatch,
        getState,
        parsedData.source_id,
        parsedData.source_id === "mock-tx" ? "tx" : "rx",
        "failed",
        parsedData.message,
        true,
      );
      const selectionFallback = resolveSourceSelectionAfterFailedSwitch({
        failedSourceId: parsedData.source_id,
        activeSourceId: getState().websocket.activeSourceId ?? null,
        selectedSourceId:
          getState().sourceSelection?.selectedSourceId ?? parsedData.source_id,
      });
      if (selectionFallback) {
        // A failed unplugged-device request must not remain as a durable UI
        // intent. Otherwise the source reconciliation effect retries the
        // missing device after every fallback status heartbeat.
        dispatch(setSelectedSourceId(selectionFallback.fallbackSourceId));
        dispatch(setSelectionIntentSourceId(null));
        dispatch(setPendingSourceSwitchId(null));
        dispatch(setOperationalError(""));
      } else {
        dispatch(setOperationalError(parsedData.message));
      }
      requestedSourceId = null;
      syncManagedStreamSubscriptions(dispatch, getState);
    }
    if (!isPendingSourceSwitchFailure) {
      dispatch(setOperationalError(parsedData.message));
    }
    return;
  }

  if (parsedData?.type === "status") {
    return;
  }

  // Capture status messages
  if (parsedData?.type === "capture_status") {
    // Temporarily skip strict validation to allow I/Q capture to work
    // TODO: Fix schema validation issue and re-enable proper validation

    // const statusData = parsedData.status || parsedData;
    // if (!validateCaptureStatus(statusData)) {
    //   console.error('Capture status validation failed:', statusData);
    //   return;
    // }

    try {
      const statusObj = parsedData.status || {};

      if (
        typeof statusObj.jobId === "string" &&
        (statusObj.status === "started" ||
          statusObj.status === "progress" ||
          statusObj.status === "done" ||
          statusObj.status === "failed")
      ) {
        const newStatus = {
          jobId: statusObj.jobId,
          sourceId: statusObj.sourceId,
          status: statusObj.status,
          settingsApplied: statusObj.settingsApplied,
          requestedSettings: statusObj.requestedSettings,
          effectiveSettings: statusObj.effectiveSettings,
          code: statusObj.code,
          message: statusObj.message,
          progress: statusObj.progress,
          downloadUrl: statusObj.downloadUrl,
          filename: statusObj.filename,
          fileCount:
            typeof statusObj.fileCount === "number"
              ? statusObj.fileCount
              : undefined,
          ephemeral:
            typeof statusObj.ephemeral === "boolean"
              ? statusObj.ephemeral
              : undefined,
          timestamp:
            typeof statusObj.timestamp === "number"
              ? statusObj.timestamp
              : undefined,
          fileSize:
            typeof statusObj.fileSize === "number"
              ? statusObj.fileSize
              : undefined,
          checksum:
            typeof statusObj.checksum === "string"
              ? statusObj.checksum
              : undefined,
          duration:
            typeof statusObj.duration === "number"
              ? statusObj.duration
              : undefined,
        };
        if (statusObj.error) {
          (newStatus as any).error = statusObj.error;
        }
        const currentStatus = getState().websocket.captureStatus;
        if (!equalValue(currentStatus, newStatus)) {
          dispatch(setCaptureStatus(newStatus));
        }
      }
    } catch (e) {
      console.error("Failed to parse capture status:", e);
    }
    return;
  }

  // Scan and Demodulation result messages
  if (
    parsedData?.type === "scan_result" ||
    parsedData?.type === "scan_progress" ||
    parsedData?.type === "demod_result"
  ) {
    scannerWorkerManager.handleWSResponse(parsedData);
    return;
  }

  // Hardware info messages
  if (parsedData?.type === "hardware_info") {
    try {
      if (
        parsedData.hardwareFreqRange &&
        typeof parsedData.sampleRate === "number"
      ) {
        dispatch(
          setHardwareInfo({
            range: {
              min: parsedData.hardwareFreqRange.min,
              max: parsedData.hardwareFreqRange.max,
            },
            sampleRate: parsedData.sampleRate,
          }),
        );
      }
    } catch (e) {
      console.error("Failed to parse hardware info:", e);
    }
    return;
  }

  // APT Analysis result messages
  if (parsedData?.type === "apt_analysis_result") {
    try {
      // Dispatch custom event for APT analysis results
      // This will be handled by the DemodContext
      const event = new CustomEvent("aptAnalysisResult", {
        detail: parsedData,
      });
      window.dispatchEvent(event);
    } catch (e) {
      console.error("Failed to process APT analysis result:", e);
    }
    return;
  }
};

const MANAGED_STREAM_ONLY_CONTROL_TYPES = new Set([
  "frequency_range",
  "set_frequency_range",
  "settings",
  "gain",
  "ppm",
  "pause",
  "request_next_frame",
  "demod_tune",
]);

// Create WebSocket middleware
const createWebSocketMiddleware =
  (): Middleware<{}, any> => (store) => (next) => (action: any) => {
    const { dispatch, getState } = store;

    // Handle WebSocket connection management actions
    switch (action.type) {
      case "websocket/connect": {
        const { url, aesKey, enabled = true } = action.payload;

        if (wsInstance.disconnectTimeout) {
          clearTimeout(wsInstance.disconnectTimeout);
          wsInstance.disconnectTimeout = null;
        }

        const existingSocket = wsInstance.ws;
        const hasReusableSocket =
          !!existingSocket &&
          !wsInstance.disposed &&
          wsInstance.enabled === enabled &&
          wsInstance.url === url &&
          sameAesKeyReference(wsInstance.aesKey, aesKey) &&
          (existingSocket.readyState === WebSocket.CONNECTING ||
            existingSocket.readyState === WebSocket.OPEN);

        if (hasReusableSocket) {
          if (existingSocket?.readyState === WebSocket.OPEN) {
            dispatch(setConnected());
            syncManagedStreamSubscriptions(dispatch, getState);
          } else {
            dispatch(setConnecting());
          }
          return next(action);
        }

        // Cleanup existing connection
        cleanupSocket();
        pendingDataUpdate = null;

        if (!enabled || !url) {
          dispatch(setDisconnected());
          return next(action);
        }

        wsInstance.url = url;
        wsInstance.aesKey = aesKey;
        wsInstance.enabled = enabled;
        wsInstance.reconnectAttempts = 0;
        wsInstance.disposed = false;
        multiplexedStreamTransport = createMultiplexedStreamTransport({
          url,
          aesKey,
        });
        sourceModeStreamManager = createSourceModeStreamManager({
          transportFactory: multiplexedStreamTransport.transportFactory,
        });
        // Re-assert the persisted pause intent before any subscription is
        // synced, so a reloaded page cannot silently resume a paused stream.
        restoreSubscriberPauseIntent();
        installDeliveryDemandListener();

        const connect = () => {
          if (wsInstance.disposed) return;

          try {
            dispatch(setConnecting());
            const ws = new WebSocket(url);
            wsInstance.ws = ws;

            ws.onopen = () => {
              if (wsInstance.disposed) {
                ws.close();
                return;
              }
              // After a live session, TCP open alone must not clear Server Down.
              // Wait for the first control-plane status/source_info before
              // marking connected — reconnect polling against a crashed backend
              // otherwise flashes Loading between abort loops.
              const hadSession = getState().websocket.hasConnectedOnce === true;
              if (hadSession) {
                dispatch(setConnecting());
              } else {
                dispatch(setConnected());
              }
              wsInstance.reconnectAttempts = 0;
              syncManagedStreamSubscriptions(dispatch, getState);

              // Send queued messages
              const state = getState();
              const queuedMessages = state.websocket.queuedMessages;
              if (queuedMessages.length > 0) {
                queuedMessages.forEach(
                  ({ type, data }: { type: string; data: any }) => {
                    ws.send(JSON.stringify({ type, ...data }));
                  },
                );
                dispatch(clearQueuedMessages());
              }
            };

            ws.onmessage = (event) => {
              if (wsInstance.disposed) return;

              const raw = event.data as string;
              let parsed: any;
              try {
                parsed = JSON.parse(raw);
              } catch (e) {
                console.error("Failed to parse websocket message:", e);
                return;
              }

              // Priority: Handle critical control messages immediately before any other processing
              if (
                parsed?.type === "status" ||
                parsed?.type === "capture_status"
              ) {
                processWebSocketMessage(dispatch, getState, parsed);
                return;
              }

              // Process status and control messages
              processWebSocketMessage(dispatch, getState, parsed);
            };

            ws.onclose = () => {
              if (wsInstance.disposed) return;
              // Drop stale multiplexed stream sockets pinned to the previous
              // backend before the control plane reconnects after a hot-reload
              // swap. Recreate so Mock APT / live sources can subscribe cleanly.
              resetManagedStreamPipeline(true);
              clearSubscriberPauseIntent();
              clearPersistedPauseSnapshots();
              clearLiveSpectrumFrames(dispatch);
              dispatch(softDisconnect());

              // Exponential backoff reconnection
              if (
                wsInstance.reconnectAttempts < wsInstance.maxReconnectAttempts
              ) {
                const delay = Math.min(
                  1000 * Math.pow(2, wsInstance.reconnectAttempts),
                  30000,
                );
                wsInstance.reconnectTimeout = window.setTimeout(() => {
                  wsInstance.reconnectAttempts++;
                  dispatch(setReconnecting(wsInstance.reconnectAttempts));
                  connect();
                }, delay);
              }
            };

            ws.onerror = (error) => {
              console.error("WebSocket error:", error);
              dispatch(setError("WebSocket connection error"));
            };
          } catch (error) {
            console.error("Failed to create WebSocket:", error);
            dispatch(setError("Failed to create WebSocket connection"));
          }
        };

        connect();
        return next(action);
      }

      case "websocket/disconnect": {
        if (wsInstance.disconnectTimeout) {
          clearTimeout(wsInstance.disconnectTimeout);
        }

        wsInstance.disposed = true;
        wsInstance.enabled = false;
        if (wsInstance.reconnectTimeout) {
          clearTimeout(wsInstance.reconnectTimeout);
          wsInstance.reconnectTimeout = null;
        }

        clearLiveSpectrumFrames(dispatch);
        clearSubscriberPauseIntent();
        clearPersistedPauseSnapshots();
        presentationController.reset();
        pendingDataUpdate = null;
        pendingStatusUpdates = null;
        if (statusBatchFrame !== null) {
          cancelAnimationFrame(statusBatchFrame);
          statusBatchFrame = null;
        }

        wsInstance.disconnectTimeout = window.setTimeout(() => {
          wsInstance.disconnectTimeout = null;
          cleanupSocket();
        }, DISCONNECT_GRACE_MS);

        if (dataBatchFrame !== null) {
          cancelAnimationFrame(dataBatchFrame);
          dataBatchFrame = null;
        }
        dispatch(setDisconnected());
        return next(action);
      }

      case "websocket/refreshStream": {
        const result = next(action);
        if (action.payload?.mode === "tx") {
          pendingManagedTxOptions = buildManagedTxOptions(
            getState(),
            action.payload.options ?? {},
          );
        }
        syncManagedStreamSubscriptions(dispatch, getState);
        return result;
      }

      case "websocket/viewSource": {
        const sourceId = action.payload?.sourceId;
        if (typeof sourceId !== "string" || sourceId.trim().length === 0) {
          return next(action);
        }

        // A page-level view is subscriber-scoped. Do not send select_source:
        // that command changes the process-wide active device and would make
        // another page lose its independent source runtime.
        clearSpectrumFrames(dispatch);
        pendingDataUpdate = null;
        requestedSourceId = sourceId;
        const requestedSource = (getState().websocket.sources ?? []).find(
          (source: SourceInfo) => source.id === sourceId,
        );
        const isTx =
          sourceId === "mock-tx" || requestedSource?.capability === "tx";
        presentationController.selectSource(sourceId, isTx ? "tx" : "rx", true);
        // This is a subscriber-local view change, so it must not wait for the
        // process-wide control source to confirm the target. The managed
        // stream is the authority for this session's presentation.
        presentationController.commitActiveSource(sourceId);
        dispatch(
          updateDeviceState({
            sourceFrameReadinessByMode: { rx: null, tx: null },
          }),
        );
        publishSourceTransport(
          dispatch,
          getState,
          sourceId,
          isTx ? "tx" : "rx",
          "warming",
          null,
          true,
        );
        syncManagedStreamSubscriptions(dispatch, getState);
        return next(action);
      }

      case "websocket/updateRxStreamOptions": {
        const result = next(action);
        const payload = action.payload ?? {};
        const options = isValidObject(payload.options)
          ? (payload.options as Partial<Omit<RxDeviceOptions, "mode">>)
          : {};
        if (Object.keys(options).length > 0) {
          const publishMode: DeviceOptionPublishMode =
            payload.publishMode === "gesture" ? "gesture" : "immediate";
          if (!wsInstance.ws || wsInstance.ws.readyState !== WebSocket.OPEN) {
            pendingManagedRxSubscribeOverrides =
              resolveManagedRxSubscribeOverrides(
                pendingManagedRxSubscribeOverrides,
                options,
              );
          } else {
            syncManagedStreamSubscriptions(
              dispatch,
              getState,
              options,
              publishMode,
            );
          }
        }
        return result;
      }

      case "websocket/requestManagedStreamFrame": {
        const result = next(action);
        const payload = action.payload ?? {};
        const mode = payload.mode === "tx" ? "tx" : "rx";
        const sourceId =
          (typeof payload.sourceId === "string" && payload.sourceId) ||
          (mode === "tx" ? managedTxSourceId : managedRxSourceId) ||
          requestedSourceId ||
          getState().websocket.activeSourceId;
        if (typeof sourceId !== "string" || sourceId.length === 0) {
          return result;
        }

        if (mode === "tx") {
          const previewOptions = buildManagedTxOptions(
            getState(),
            isValidObject(payload.options) ? payload.options : {},
          );
          pendingManagedTxOptions = previewOptions;
          pendingManagedTxPreviewOptions = previewOptions;
          pendingManagedTxFrameRequestSourceId = sourceId;
          const subscription = managedTxSubscription;
          if (subscription && managedTxSourceId === sourceId) {
            const optionsUpdate = subscription.updateOptions(previewOptions);
            // An update can be queued behind an earlier device update. Wait
            // for this geometry to be acknowledged before requesting its
            // preview, or the one-shot can capture the older settings.
            pendingManagedTxOptions = null;
            pendingManagedTxFrameRequestSourceId = null;
            void optionsUpdate
              .then(() => {
                if (
                  managedTxSubscription !== subscription ||
                  managedTxSourceId !== sourceId ||
                  pendingManagedTxPreviewOptions !== previewOptions
                ) {
                  return;
                }
                subscription.requestNextFrame();
              })
              .catch((error: unknown) => {
                if (
                  managedTxSubscription === subscription &&
                  managedTxSourceId === sourceId &&
                  pendingManagedTxPreviewOptions === previewOptions
                ) {
                  pendingManagedTxPreviewOptions = null;
                  dispatch(
                    setOperationalError(
                      error instanceof Error ? error.message : String(error),
                    ),
                  );
                }
              });
          } else {
            syncManagedStreamSubscriptions(dispatch, getState);
          }
          return result;
        }

        const options = isValidObject(payload.options)
          ? (payload.options as Partial<Omit<RxDeviceOptions, "mode">>)
          : resolveLocalRxTuningOverride(
              "spectrum/setFrequencyRange",
              getState(),
            );
        const requestGeneration = ++managedRxFrameRequestGeneration;
        pendingManagedRxFrameRequestSourceId = sourceId;
        if (!wsInstance.ws || wsInstance.ws.readyState !== WebSocket.OPEN) {
          if (Object.keys(options).length > 0) {
            pendingManagedRxSubscribeOverrides =
              resolveManagedRxSubscribeOverrides(
                pendingManagedRxSubscribeOverrides,
                options,
              );
          }
          return result;
        }
        const subscription = managedRxSubscription;
        if (subscription && managedRxSourceId === sourceId) {
          // A settled viewport request must follow any in-flight gesture
          // updates and wait for its own options acknowledgement. Otherwise
          // the one-shot can capture the previous center/span and no later
          // frame arrives to correct the paused canvas.
          managedRxOptionsScheduler.cancel();
          const currentOptions = subscription.effectiveOptions;
          if (currentOptions.mode !== "rx") return result;
          const nextOptions = mergeManagedRxOptions(currentOptions, options);
          void Promise.resolve()
            .then(() => subscription.updateOptions(nextOptions))
            .then(() => {
              if (
                requestGeneration !== managedRxFrameRequestGeneration ||
                managedRxSubscription !== subscription ||
                managedRxSourceId !== sourceId
              ) {
                return;
              }
              pendingManagedRxFrameRequestSourceId = null;
              managedRxStartupFrameRequestSourceId = sourceId;
              subscription.requestNextFrame();
            })
            .catch((error: unknown) => {
              if (requestGeneration !== managedRxFrameRequestGeneration) {
                return;
              }
              pendingManagedRxFrameRequestSourceId = null;
              if (
                managedRxSubscription === subscription &&
                managedRxSourceId === sourceId
              ) {
                dispatch(
                  setOperationalError(
                    error instanceof Error ? error.message : String(error),
                  ),
                );
              }
            });
        } else {
          if (Object.keys(options).length > 0) {
            pendingManagedRxSubscribeOverrides =
              resolveManagedRxSubscribeOverrides(
                pendingManagedRxSubscribeOverrides,
                options,
              );
          }
          syncManagedStreamSubscriptions(dispatch, getState);
        }
        return result;
      }

      case "websocket/sendMessage": {
        const { type, data }: { type: string; data: any } = action.payload;
        const normalizedData = data ?? {};
        if (MANAGED_STREAM_ONLY_CONTROL_TYPES.has(type)) {
          return next(action);
        }

        if (
          type === "status" &&
          wsInstance.ws &&
          wsInstance.ws.readyState === WebSocket.OPEN
        ) {
          if (normalizedData?.status === "transmitting") {
            pendingManagedTxOptions = buildManagedTxOptions(getState(), {
              centerFrequencyHz: normalizedData.centerFrequencyHz,
              sampleRateHz: normalizedData.sampleRateHz,
              bandwidthHz: normalizedData.bandwidthHz,
              viewCenterHz: normalizedData.viewCenterHz,
              viewSampleRateHz: normalizedData.viewSampleRateHz,
              signal: normalizedData.txSignal,
              powerDbm: normalizedData.powerDbm,
              ifftSize: normalizedData.txIfftSize,
            });
          }
          applyOptimisticTransmitStatus(
            dispatch,
            getState,
            normalizedData ?? {},
          );
          syncManagedStreamSubscriptions(dispatch, getState);
        }

        if (type === "select_source") {
          clearSpectrumFrames(dispatch);
          pendingDataUpdate = null;
          requestedSourceId =
            (normalizedData?.source_id as string | null) ?? null;
          if (requestedSourceId) {
            const requestedSource = (getState().websocket.sources ?? []).find(
              (source: SourceInfo) => source.id === requestedSourceId,
            );
            const isTx =
              requestedSourceId === "mock-tx" ||
              requestedSource?.capability === "tx";
            presentationController.selectSource(
              requestedSourceId,
              isTx ? "tx" : "rx",
              true,
            );
            dispatch(
              updateDeviceState({
                sourceFrameReadinessByMode: { rx: null, tx: null },
              }),
            );
            publishSourceTransport(
              dispatch,
              getState,
              requestedSourceId,
              isTx ? "tx" : "rx",
              "warming",
              null,
              true,
            );
          }
          syncManagedStreamSubscriptions(dispatch, getState);
        }

        if (wsInstance.ws && wsInstance.ws.readyState === WebSocket.OPEN) {
          wsInstance.ws.send(JSON.stringify({ type, ...normalizedData }));
          const selectedSource = (getState().websocket.sources ?? []).find(
            (source: SourceInfo) => source.id === normalizedData?.source_id,
          );
          const selectedMode = selectedSource
            ? resolveSourceModeManagement({ source: selectedSource })
            : null;
          if (selectedMode?.canTransmit && !selectedMode.canReceive) {
            announceTxStandbyForSource(selectedSource.id, getState);
          }
        } else {
          dispatch(queueMessage({ type, data: normalizedData }));
        }
        return next(action);
      }

      case "websocket/setPaused": {
        const isPaused = getPausedValue(action.payload);
        const sourceId =
          getPauseSourceId(action.payload) ??
          (getState().websocket.activeSourceId as string | null);

        if (isPaused === null) {
          return next(action);
        }

        const duplexMode = getPauseDuplexMode(action.payload);
        const activeMode = getPauseActiveMode(action.payload);
        const mode = duplexMode === "tx" || activeMode === "tx" ? "tx" : "rx";

        if (mode === "tx") {
          // Tx standby is a separate presentation mode. Do not write its
          // pause command into the global Rx pause bit; doing so paints
          // Resume Rx over a live Tx standby and makes the next Rx handoff
          // require repeated clicks. Preserve the reducer's existing Rx bit.
          return next({
            ...action,
            payload: getState().websocket.isPaused,
          });
        }

        lastPauseCommandTime = Date.now();
        lastExpectedPauseState = isPaused;

        if (isPaused) {
          pendingDataUpdate = null;
        } else {
          pendingManagedRxFrameRequestSourceId = null;
        }

        if (sourceId) {
          if (isPaused) {
            subscriberPausedBySource.set(sourceId, true);
          } else {
            subscriberPausedBySource.delete(sourceId);
          }
          persistSubscriberPauseIntent();
          presentationController.setPaused(sourceId, mode, isPaused);
          if (managedRxWatchdog?.sourceId === sourceId) {
            managedRxWatchdog.lastProgress = performance.now();
            if (!isPaused) managedRxWatchdog.attempts = 0;
          }
          if (managedRxSubscription?.stream.sourceId === sourceId) {
            managedRxSubscription.setPaused(isPaused);
            if (!isPaused) {
              const readiness =
                getState().websocket.sourceFrameReadinessByMode?.rx ?? null;
              if (readiness?.sourceId !== sourceId) {
                // Resume can arrive after a source switch whose stream opened
                // but never delivered its first frame. Explicitly wake the
                // source-owned acquisition worker so the canvas does not stay
                // in Loading while the control still says it is streaming.
                managedRxStartupFrameRequestSourceId = sourceId;
                managedRxSubscription.requestNextFrame();
              }
            }
          }
        }

        return next({
          ...action,
          payload: isPaused,
        });
      }

      case "websocket/updateDeviceState": {
        const previousState = getState().websocket;
        const previousActiveSourceId = previousState.activeSourceId;
        const result = next(action);
        const nextState = getState().websocket;
        const isManagedStreamHydration =
          action.meta?.origin === "managed-stream-hydration";
        const activeSourceChanged =
          typeof nextState.activeSourceId === "string" &&
          nextState.activeSourceId !== previousActiveSourceId;
        // activeSourceId is process-wide control-plane state. A foreign
        // client may change it while this client is still presenting its
        // selected RX source, so that transition alone must not erase the
        // subscriber's live frame. Explicit view/select actions already clear
        // the old presentation before a local handoff; only stale transport
        // state is a global invalidation here.
        if (shouldClearStaleSpectrumFrames(nextState.deviceState)) {
          const staleSourceId = resolveStaleSpectrumSourceId({
            deviceState: nextState.deviceState,
            activeSourceId: nextState.activeSourceId,
            selectedSourceId: getState().sourceSelection?.selectedSourceId,
            sourceStatuses: nextState.sourceStatuses,
          });
          if (staleSourceId) {
            clearSourceLiveSpectrumFrames(
              staleSourceId,
              dispatch,
              staleSourceId === nextState.activeSourceId ||
                staleSourceId === getState().sourceSelection?.selectedSourceId,
            );
          } else {
            // Legacy/global disconnect snapshots have no source identity and
            // still require a full reset. Source-aware snapshots take the
            // per-source path above so a failed HackRF cannot erase RTL.
            clearLiveSpectrumFrames(dispatch);
          }
        }
        if (activeSourceChanged) {
          syncManagedStreamSubscriptions(dispatch, getState);
        }
        if (sourceModeStreamManager && !isManagedStreamHydration) {
          syncManagedStreamSubscriptions(dispatch, getState);
        }
        return result;
      }

      case "txSuite/requestPreview": {
        const result = next(action);
        const state = getState();
        const sourceBindingGroup =
          (action as any).payload?.sourceBindingGroup ?? "tx-suite";
        const sourceId = resolveTxPreviewSourceId(
          {
            ...state.websocket,
            sourceRouting: state.sourceRouting,
          },
          sourceBindingGroup,
        );
        if (sourceId) {
          // Tx standby is a presentation-mode transition, not an Rx pause.
          presentationController.selectSource(sourceId, "tx", true);
          sourceSpectrumRuntime.clear(sourceId);
        }
        clearSpectrumFrames(dispatch);
        const sources = applyOptimisticTxPreviewState(
          state.websocket.sources ?? [],
          sourceId,
        );
        if (sourceId && sources !== state.websocket.sources) {
          dispatch(
            updateDeviceState({
              sources,
              sourceStatuses: Object.fromEntries(
                sources.map((source) => [source.id, source.status]),
              ),
            }),
          );
        }
        const txSource = sourceId
          ? (getState().websocket.sources ?? []).find(
              (source: SourceInfo) => source.id === sourceId,
            )
          : null;
        if (sourceId && txSource?.kind === "hackrf_one") {
          // Hardware standby is request-driven. Arm a fallback request at the
          // Tx mode boundary itself so a route render cannot be the only thing
          // that causes HackRF IQ generation. The route may issue a later
          // geometry-specific request; the managed stream keeps both requests
          // source-owned and in Tx mode.
          const previewOptions = buildManagedTxOptions(getState());
          pendingManagedTxOptions = previewOptions;
          pendingManagedTxPreviewOptions = previewOptions;
          pendingManagedTxFrameRequestSourceId = sourceId;
          const activeSubscription =
            managedTxSubscription && managedTxSourceId === sourceId
              ? managedTxSubscription
              : null;
          if (activeSubscription) {
            void activeSubscription
              .updateOptions(previewOptions)
              .then(() => {
                if (
                  managedTxSubscription === activeSubscription &&
                  managedTxSourceId === sourceId
                ) {
                  pendingManagedTxFrameRequestSourceId = null;
                  activeSubscription.requestNextFrame();
                }
              })
              .catch(() => undefined);
          }
        }
        if (sourceModeStreamManager) {
          syncManagedStreamSubscriptions(dispatch, getState);
        }
        return result;
      }

      default: {
        const isSourceBindingAction =
          action.type === "sourceRouting/setSourceBinding" ||
          action.type === "sourceRouting/setSourceBindings";
        const previousTxBinding = isSourceBindingAction
          ? (getState().sourceRouting?.bindings?.["tx-suite:tx"] ?? null)
          : null;
        const result = next(action);
        if (MANAGED_TX_STREAM_OPTION_ACTIONS.has(action.type)) {
          pendingManagedTxOptions = buildManagedTxOptions(getState());
        }
        const nextTxBinding = isSourceBindingAction
          ? (getState().sourceRouting?.bindings?.["tx-suite:tx"] ?? null)
          : null;
        if (previousTxBinding && !nextTxBinding) {
          clearTxPreviewFrames(getState, previousTxBinding);
        }
        const includesManagedFftSize = hasFftSizeInSettingsBundle(action);
        if (
          sourceModeStreamManager &&
          (shouldSyncManagedStreamOptions(action.type) ||
            includesManagedFftSize ||
            isSourceBindingAction)
        ) {
          const rxOptionsOverride = hasFftSizeInSettingsBundle(action)
            ? { fftSize: getState().spectrum?.fftSize }
            : LOCAL_RX_TUNING_ACTIONS.has(action.type)
              ? resolveLocalRxTuningOverride(
                  action.type,
                  getState(),
                  action.meta?.managedRxFrequencyRange,
                )
              : undefined;
          syncManagedStreamSubscriptions(
            dispatch,
            getState,
            rxOptionsOverride,
            action.type === "spectrum/setFrequencyRange" ||
              action.type === "spectrum/setSignalAreaAndRange"
              ? "gesture"
              : "immediate",
          );
        }
        if (
          isSourceBindingAction &&
          nextTxBinding &&
          nextTxBinding !== previousTxBinding
        ) {
          announceTxStandbyForSource(nextTxBinding, getState);
        }
        return result;
      }
    }
  };

// Export the middleware factory
const websocketMiddleware = createWebSocketMiddleware();
export default websocketMiddleware;
