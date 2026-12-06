import {
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  forwardRef,
  useImperativeHandle,
  useMemo,
  useState,
  memo,
  Suspense,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import styled from "styled-components";
import { ChevronRight, Lock, Unlock, Zap } from "lucide-react";
import { useFftRenderCoordinator } from "@n-apt/spectrum/hooks/useFftRenderCoordinator";
import { registerActiveAcquisitionOperation } from "@n-apt/spectrum/activeAcquisitionOperations";
import { useAuthentication } from "@n-apt/app/hooks/useAuthentication";
import {
  formatLiveCanvasStatusRow,
  type LiveCanvasStatusRow,
} from "@n-apt/spectrum/hooks/useDraw2DFFTSignal";
import type { TemporalResolution } from "@n-apt/math/temporalResolution";
import {
  CLASSIFIER_TRAINING_QUALITY_PROFILE,
  evaluateCaptureQuality,
} from "@n-apt/features/capture/quality";
import { usePauseLogic } from "@n-apt/spectrum/hooks/usePauseLogic";
import { usePausedSpectrumRecovery } from "@n-apt/spectrum/hooks/usePausedSpectrumRecovery";
import { useFftCanvasInvalidation } from "@n-apt/spectrum/hooks/useFftCanvasInvalidation";
import { useSpectrumRenderer } from "@n-apt/spectrum/hooks/useSpectrumRenderer";
import { RESAMPLE_WGSL } from "@n-apt/shaders";
import { useDrawWebGPUFIFOWaterfall } from "@n-apt/spectrum/hooks/useDrawWebGPUFIFOWaterfall";
import {
  useSpectrumInteraction,
  type CanvasTxSliderState,
} from "@n-apt/spectrum/hooks/useSpectrumInteraction";
import { useWebGPULifecycle } from "@n-apt/spectrum/hooks/useWebGPUInit";
import { useSpectrumWorker } from "@n-apt/spectrum/hooks/useSpectrumWorker";
import { useSpectrumMath } from "@n-apt/spectrum/public/useWasmSimdMath";
import { useAppDispatch, useAppSelector } from "@n-apt/redux";
import { VISUALIZER_MAX_ZOOM } from "@n-apt/consts/visualizerControls";
import {
  setGpuSpikeCount,
  setGpuSpikeAnalysis,
  setTxCenterFrequencyHz,
  setTxSampleRateHz,
} from "@n-apt/redux/slices/spectrumSlice";
import { WATERFALL_COLORMAPS } from "@n-apt/consts/colormaps";
import { THEME_TOKENS } from "@n-apt/consts/theme";
import CanvasPlaceholder, {
  type CanvasPlaceholderState,
} from "@n-apt/ui/CanvasPlaceholder";
import { RetryableMlFeature } from "@n-apt/shared/ui/RetryableMlFeature";
import type {
  DevicePowerCalibration,
  DeviceProfile,
} from "@n-apt/consts/schemas/websocket";
import type { LiveFrameData } from "@n-apt/consts/schemas/websocket";
import * as NativeClassifier from "@n-apt/classification";
import {
  buildNativeClassifierDownloadLinks,
  loadPersistedNativeClassifierDownloads,
  persistNativeClassifierDownloads,
  type NativeClassifierCaptureUploadResponse,
  type PersistedNativeClassifierDownload,
} from "@n-apt/classification";
import { loadEncryptedMlModule } from "@n-apt/shared/ui/loadEncryptedMlModule";
import type { Alignment, FrequencyRange } from "@n-apt/consts/types";
import type { FFTCanvasWaterfallBindings } from "@n-apt/types/canvas";
import type { SdrLimitMarker } from "@n-apt/math/sdrLimitMarkers";
import {
  isRtlSdrDevice,
  isValidSampleRateHz,
  resolveRenderableFrequencyRange,
} from "@n-apt/app/infrastructure/io/sdrSampleRateGuards";
import { subscribeFrameArrivals } from "@n-apt/app/infrastructure/visualization/frameRuntime";
import {
  createDeviceOptionScheduler,
  type DeviceOptionScheduler,
} from "@n-apt/app/infrastructure/streams/deviceOptionScheduler";
const loadNativeClassifierPanel = () =>
  loadEncryptedMlModule().then((module) => ({
    default: module.nativeClassifier.NativeClassifierPanel,
  }));

// New hooks
import { useCanvasNodes } from "@n-apt/spectrum/hooks/useCanvasState";
import { useWaterfallBuffers } from "@n-apt/spectrum/hooks/useWaterfallBufferPool";
import { getTemporalResolutionWindow } from "@n-apt/math/temporalResolution";
import { presentSpikeAnalysis } from "@n-apt/spectrum/fft/spikeAnalysisPresentation";
import { shouldApplyFrontendSpectrumPpmCorrection } from "@n-apt/spectrum/fft/ppmCorrectionPolicy";
import {
  prepareSpectrumIqWindow,
  withSpectrumPpmCorrection,
} from "@n-apt/spectrum/fft/spectrumPpmInput";
import type { SpikeAnalysis } from "@n-apt/spectrum/hooks/useDrawWebGPUFFTSignal";
import type { PausedFrameSnapshot } from "@n-apt/spectrum/types/PausedFrameSnapshot";
import {
  accumulateFullChannelWaveform,
  isSpectrumViewportCoveredByAcquisition,
  newestIqWindow,
  prepareSpectrumRenderData,
  resolveLiveSpectrumCoordinateModel,
  resolveLiveSpectrumPaintContract,
  getSpectrumHistoryKey,
  resolveFrameTemporalWindow,
  resolveSpectrumWaveform,
  shouldAdoptLiveFrameRange,
  shouldClearSpectrumWaveformForRangeChange,
  updateTemporalWaveform,
} from "@n-apt/spectrum/fft/frameProcessing";
import { computeIqToDbSpectrumScalar } from "@n-apt/spectrum/fft/iqSpectrum";
import {
  drawDiagonalStripePatternOnCanvas,
  getSpectrumFillPolygon,
  isMockAptIdentity,
  isMockTxIdentity,
  shouldApplyNonHardwareSourcePattern,
} from "@n-apt/layout/rendering/nonHardwarePattern";
export { shouldApplyNonHardwareSourcePattern } from "@n-apt/layout/rendering/nonHardwarePattern";
export { invertSpectrumVertically } from "@n-apt/spectrum/fft/frameProcessing";
// spectrumToAmplitude removed — dB normalisation now handled in the waterfall WGSL shader
import {
  VISUALIZER_GAP,
  SECTION_TITLE_COLOR,
  SECTION_TITLE_AFTER_COLOR,
  FFT_MIN_DB,
  FFT_MAX_DB,
} from "@n-apt/consts";
import { FFT_AREA_MIN } from "@n-apt/consts";
import type {
  FFTVisualizerMachine,
  FFTVisualizerSnapshot,
} from "@n-apt/app/infrastructure/visualization/fftVisualizerMachine";
import {
  resolvePendingWaterfallRestore,
  type PendingWaterfallRestore,
} from "@n-apt/spectrum/utils/waterfallRestore";
import {
  resolvePausedWaterfallRow,
  shouldAppendWaterfallFrame,
} from "@n-apt/spectrum/utils/waterfallMotion";
import {
  copyValidWaterfallRow,
  createEmptyWaterfallSnapshot,
  repackWaterfallBytes,
  resolveWaterfallDisplayRow,
} from "@n-apt/spectrum/utils/waterfallRows";
import {
  flushWebGpuPresentation,
  flushWebGpuPresentationMultiple,
  shouldClearWebGpuForPlaceholder,
  getInitialHandledWebGpuResetEpoch,
  resetWebGpuStreamTemporalHistory,
  shouldCommitSourcePresentationReset,
  shouldScheduleSourcePresentationReset,
  isVisualizerSessionReadyForFrame,
  shouldPreserveRetainedPausedPresentation,
  shouldPreserveWaterfallOnTxStandby,
  shouldRestoreWebGpuStreamState,
} from "@n-apt/app/infrastructure/visualization/webgpuStreamReset";
import { formatFrequency, roundDbValue } from "@n-apt/math/frequency";
import { findBestFrequencyRange } from "@n-apt/consts";
import { resizeCanvasBackingStore } from "@n-apt/layout/rendering/canvasSize";
import { Vfo } from "@n-apt/layout/vfo/Vfo";
import { getFrontendFftSize } from "@n-apt/spectrum/utils/frontendFftSize";
import { computeApproximatePowerOffsetDb } from "@n-apt/spectrum/power/calibration";
import {
  TX_SLIDER_ROW_HEIGHT,
  useOverlayRenderer,
  type DemodFocusOverlay,
} from "@n-apt/spectrum/hooks/useOverlayRenderer";
import { useResolvedThemeMode } from "@n-apt/ui/Theme";
import { createFFTZoomProcessor } from "@n-apt/spectrum/utils/rendering/fftZoom";
import { type LiveSourcePresentationPolicy } from "@n-apt/spectrum/public/liveSourceLifecycle";
import {
  resolveFramePresentation,
  selectFrameForPresentation,
} from "@n-apt/spectrum/fft/framePresentation";
import { removeDcSpikeFromSpectrum } from "@n-apt/spectrum/utils/removeDcSpike";

let nativeCaptureSessionSequence = 0;

const createNativeCaptureSessionId = (): string => {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === "function") {
    return `capture-${cryptoApi.randomUUID()}`;
  }

  if (typeof cryptoApi?.getRandomValues === "function") {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
    const suffix = Array.from(bytes, (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    return `capture-${suffix}`;
  }

  // Browser crypto is expected, but keep capture usable in restricted test or
  // embedded environments without falling back to Math.random().
  nativeCaptureSessionSequence += 1;
  return `capture-${Date.now().toString(36)}-${nativeCaptureSessionSequence.toString(36)}`;
};

export const createVizPanScheduler = (
  publish: (pan: number) => void,
): DeviceOptionScheduler<number> =>
  createDeviceOptionScheduler<number>({
    publish,
    intervalMs: 50,
    idleFlushMs: 80,
    // Publish the first pan tick immediately so scrolling starts with the
    // gesture. Coalesce only the follow-up ticks at the 20 Hz Redux cadence.
    leadingPublish: true,
  });

export const resolveMirrorPanPropSync = ({
  pendingPublish,
  incomingPan,
  lastPublishedPan,
  livePan,
}: {
  pendingPublish: boolean;
  incomingPan: number;
  lastPublishedPan: number;
  /** The gesture ref's current value — what is actually on screen. */
  livePan: number;
}): { applyIncomingPan: boolean; clearPendingPublish: boolean } => {
  // Converged: the live ref already sits at the incoming value, so there is
  // nothing to move. Acknowledge (clears the pending guard) either way.
  if (incomingPan === livePan) {
    return { applyIncomingPan: true, clearPendingPublish: true };
  }
  // Stale echo of our own flush behind a live gesture: the scheduler
  // publishes at cadence while ticks keep advancing the ref, so the echo is
  // older than what is on screen. Applying it would rewind the viewport to
  // an older pan on every flush (scroll jumps back, then re-advances).
  if (incomingPan === lastPublishedPan) {
    return { applyIncomingPan: false, clearPendingPublish: false };
  }
  if (pendingPublish) {
    return { applyIncomingPan: false, clearPendingPublish: false };
  }
  return { applyIncomingPan: true, clearPendingPublish: false };
};

/**
 * Tracks hardware ranges a gesture published ahead of Redux, so lagging
 * echoes can be told apart from genuine external tunes. Echoes arrive
 * through renders one (or more) ticks behind a scroll burst; adopting one
 * over the live ref would rewind the gesture base and make the next tick
 * publish a backward window (scroll jumps back, then re-advances).
 */
export interface GestureRangeEchoTracker {
  record(range: { min: number; max: number }): void;
  /**
   * Consumes one outstanding record matching `range`. Returns true when the
   * incoming range is an echo of our own burst (possibly stale) rather than
   * an external change.
   */
  consume(range: { min: number; max: number }): boolean;
}

export const createGestureRangeEchoTracker = (
  cap = 32,
): GestureRangeEchoTracker => {
  const keys: string[] = [];
  const keyOf = (range: { min: number; max: number }) =>
    `${range.min}:${range.max}`;
  return {
    record(range) {
      const key = keyOf(range);
      if (keys[keys.length - 1] !== key) keys.push(key);
      while (keys.length > cap) keys.shift();
    },
    consume(range) {
      const key = keyOf(range);
      const index = keys.indexOf(key);
      if (index === -1) return false;
      keys.splice(index, 1);
      return true;
    },
  };
};

type FrameRenderRangeInput = {
  currentFrame: Pick<LiveFrameData, "center_frequency_hz" | "sample_rate">;
  requestedRange: FrequencyRange;
  propsCenterFrequencyHz: number;
  propsHardwareSampleRateHz?: number | null;
  preferRequestedRange?: boolean;
  deviceKind?: string | null;
  backend?: string | null;
  deviceName?: string | null;
  isRtlSdr?: boolean | null;
};

const _EMPTY_FLOAT32_ARRAY = new Float32Array(0);
const WATERFALL_BIN_COUNT = 4096;

const resolveTxSignalDisplayLabel = (signal: string) => {
  switch (signal) {
    case "d":
      return "D";
    case "wifi":
      return "Naive WiFi";
    case "d_sharp":
      return "D#";
    case "5g":
      return "Naive 5G";
    default:
      return signal.toUpperCase();
  }
};

/**
 * Full-channel accumulation is only needed for hardware that delivers a
 * channel through multiple tuned hops. Mock sources synthesize the requested
 * range directly; accumulating their changing preview windows causes old Tx
 * sample-rate windows to stack into the new one.
 */
export const shouldAccumulateFullChannelWaveform = ({
  isRtlSdr,
  deviceKind,
  backend,
  deviceName,
}: {
  isRtlSdr?: boolean | null;
  deviceKind?: string | null;
  backend?: string | null;
  deviceName?: string | null;
}): boolean =>
  !isRtlSdr &&
  !isMockAptIdentity({ deviceKind, backend, deviceName }) &&
  !isMockTxIdentity({ deviceKind, backend, deviceName });

export const resolveTxModeDeviceName = (
  sources: Array<{ status: string | null; name?: string | null }>,
  deviceName: string | null | undefined,
  canTransmit: boolean,
  isStandby: boolean,
): string | null => {
  const transmittingSource = sources.find(
    (item) => item.status === "transmitting",
  );
  if (transmittingSource?.name?.trim()) {
    return transmittingSource.name.trim();
  }

  if (isStandby && canTransmit) {
    return deviceName?.trim() || null;
  }

  return null;
};

/** True only when a blocking placeholder has entered a new visual state. */
export const shouldClearBlockingPlaceholder = (
  previousKind: number,
  nextKind: number,
): boolean => nextKind !== 0 && previousKind !== nextKind;

/** A paused one-shot frame is still newly processed data for downstream
 * source-bound views, even though it did not arrive through the play loop. */
export const shouldPublishProcessedSpectrumFrame = ({
  hasNewData,
  shouldReprocessCurrentFrame,
  processedCurrentFrame,
}: {
  hasNewData: boolean;
  shouldReprocessCurrentFrame: boolean;
  processedCurrentFrame: boolean;
}): boolean =>
  processedCurrentFrame || hasNewData || shouldReprocessCurrentFrame;

/** A hidden tab may lose its canvas contents while the resident frame stays unchanged. */
export const shouldReprocessSpectrumFrame = ({
  force,
  currentFrame,
  hasNewData,
  shouldReprocessCurrentFrame,
}: {
  force: boolean;
  currentFrame: Pick<LiveFrameData, "iq_data"> | null;
  hasNewData: boolean;
  shouldReprocessCurrentFrame: boolean;
}): boolean =>
  !!currentFrame?.iq_data &&
  (hasNewData || shouldReprocessCurrentFrame || force);

/**
 * Repaint a cached live FFT only when the new viewport is fully covered.
 * Partial coverage makes the renderer floor-fill missing bins, recreating the
 * blank/clipped plot while a replacement frame is in flight. Keep the last
 * complete plot visible until the backend supplies a complete new frame.
 */
export const shouldRepaintCachedSpectrumForViewportChange = ({
  hasNewData,
  shouldReprocessCurrentFrame,
  hasCachedWaveform,
  hasFullAcquisitionCoverage = false,
  zoomChanged,
  panChanged,
  rangeChanged = false,
  isPaused = false,
}: {
  hasNewData: boolean;
  shouldReprocessCurrentFrame: boolean;
  hasCachedWaveform: boolean;
  /** The requested live view is completely inside the cached frame's RF axis. */
  hasFullAcquisitionCoverage?: boolean;
  zoomChanged: boolean;
  panChanged: boolean;
  rangeChanged?: boolean;
  isPaused?: boolean;
}): boolean =>
  (isPaused || hasFullAcquisitionCoverage) &&
  !hasNewData &&
  !shouldReprocessCurrentFrame &&
  hasCachedWaveform &&
  (zoomChanged || panChanged || rangeChanged);

/**
 * Paused mirrored views can repaint from the resident FFT when only pan moved.
 * Live cached repaints use the separate full-coverage viewport gate.
 */
export const shouldMirrorPanOnlyRedraw = ({
  allowNegativeFrequencies,
  hasNewData,
  shouldReprocessCurrentFrame,
  hasCachedWaveform,
  lastPaintedMirrorPan,
  currentMirrorPan,
  isPaused = false,
}: {
  allowNegativeFrequencies: boolean;
  hasNewData: boolean;
  shouldReprocessCurrentFrame: boolean;
  hasCachedWaveform: boolean;
  lastPaintedMirrorPan: number;
  currentMirrorPan: number;
  isPaused?: boolean;
}): boolean =>
  isPaused &&
  allowNegativeFrequencies &&
  !hasNewData &&
  !shouldReprocessCurrentFrame &&
  hasCachedWaveform &&
  lastPaintedMirrorPan !== currentMirrorPan;

/**
 * GPU |f| fold must follow the mirror setting, not whether this frame's
 * display.min has crossed 0 Hz. Arming it only after the viewport dips
 * below DC floors the new negative sliver, then fills it in — a snap and a
 * wipe around 0 Hz.
 */
export const shouldEnableGpuMirrorFold = ({
  mirrorOnGpu,
  allowNegativeFrequencies,
  displayMinHz: _displayMinHz,
}: {
  mirrorOnGpu: boolean;
  allowNegativeFrequencies: boolean;
  displayMinHz: number;
}): boolean => Boolean(mirrorOnGpu && allowNegativeFrequencies);

export const resolveEffectiveDbmOffsetDb = ({
  powerScale,
  deviceKind,
  backend,
  deviceName,
  isTransmitting,
  tunerGainDb,
  powerCalibration,
}: {
  powerScale: "dB" | "dBm";
  deviceKind?: string | null;
  backend?: string | null;
  deviceName?: string | null;
  isTransmitting?: boolean;
  tunerGainDb?: number | null;
  powerCalibration?: DevicePowerCalibration | null;
}): number => {
  if (powerScale !== "dBm") return 0.0;

  const isMockTxDevice = isMockTxIdentity({ deviceKind, backend, deviceName });
  const isMockAptDevice = isMockAptIdentity({
    deviceKind,
    backend,
    deviceName,
  });
  if (isMockTxDevice || (isMockAptDevice && isTransmitting)) {
    return powerCalibration?.tx
      ? computeApproximatePowerOffsetDb(powerCalibration, "tx")
      : 15.0;
  }

  if (isTransmitting && powerCalibration?.tx) {
    return computeApproximatePowerOffsetDb(powerCalibration, "tx", {
      gainDb: tunerGainDb ?? 0,
    });
  }

  const normalizedDeviceIdentity = [deviceKind, backend, deviceName]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  const isHackrfDevice = normalizedDeviceIdentity.includes("hackrf");
  const isRtlSdrDevice =
    normalizedDeviceIdentity.includes("rtlsdr") ||
    normalizedDeviceIdentity.includes("rtl2832");

  if (!isTransmitting && (isHackrfDevice || isRtlSdrDevice)) {
    const configuredOffset = computeApproximatePowerOffsetDb(
      powerCalibration,
      "rx",
      { gainDb: tunerGainDb ?? 0 },
    );
    if (powerCalibration?.rx) return configuredOffset;
    return 30.0 - (tunerGainDb ?? 0);
  }

  return 30.0;
};

export const getTxSpectrumRevisionKey = ({
  centerFrequencyHz,
  sampleRateHz,
  signal,
  powerDbm,
}: {
  centerFrequencyHz?: number | null;
  sampleRateHz?: number | null;
  signal?: string | null;
  powerDbm?: number | null;
}) => {
  const center =
    typeof centerFrequencyHz === "number" && Number.isFinite(centerFrequencyHz)
      ? Math.round(centerFrequencyHz)
      : "n";
  const sampleRate =
    typeof sampleRateHz === "number" && Number.isFinite(sampleRateHz)
      ? Math.round(sampleRateHz)
      : "n";
  const normalizedSignal = signal ?? null;
  const signalKey =
    normalizedSignal === null
      ? "n"
      : `${normalizedSignal.length}:${normalizedSignal}`;
  const power =
    typeof powerDbm === "number" && Number.isFinite(powerDbm)
      ? Math.round(powerDbm * 1000) / 1000
      : "n";
  return `${center}|${sampleRate}|${signalKey}|${power}`;
};

export const resolveLiveFrameRenderableFrequencyRange = ({
  currentFrame,
  requestedRange,
  propsCenterFrequencyHz,
  propsHardwareSampleRateHz,
  preferRequestedRange,
  deviceKind,
  backend,
  deviceName,
  isRtlSdr,
}: FrameRenderRangeInput): FrequencyRange => {
  const mockTxMonitor = isMockTxIdentity({ deviceKind, backend, deviceName });
  const canonicalSampleRateHz = mockTxMonitor &&
    isValidSampleRateHz(propsHardwareSampleRateHz)
      ? propsHardwareSampleRateHz
      : isValidSampleRateHz(currentFrame.sample_rate)
        ? currentFrame.sample_rate
        : propsHardwareSampleRateHz;
  return resolveRenderableFrequencyRange({
    requestedRange,
    centerFrequencyHz: mockTxMonitor
      ? propsCenterFrequencyHz
      : currentFrame.center_frequency_hz,
    hardwareSampleRateHz: canonicalSampleRateHz,
    preferRequestedRange,
    deviceKind,
    backend,
    deviceName,
    isRtlSdr,
  });
};

// Use dynamic import for WASM module loading
(async () => {
  try {
    const wasmModule = await import("n_apt_canvas");
    const initWasm = wasmModule.default;
    const test_wasm_simd_availability = (
      wasmModule as typeof wasmModule & {
        test_wasm_simd_availability?: () => void;
      }
    ).test_wasm_simd_availability;

    // Initialize the WASM module first
    await initWasm();

    // Test WASM SIMD availability
    if (test_wasm_simd_availability) {
      test_wasm_simd_availability();

      // Expose globally for manual testing
      (window as any).testWasmSimd = test_wasm_simd_availability;
    }

    // sdrProcessor = new SIMDRenderingProcessor(); // Removed as sdrProcessor is unused
  } catch {
    // Silently handle WASM loading errors
  }
})();

const VisualizerContainer = memo(styled.div`
  flex: 1.25;
  display: flex;
  flex-direction: row;
  position: relative;
  overflow: hidden;
`);

const VisualizerContent = memo(styled.div`
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: ${VISUALIZER_GAP}px;
  min-height: 0;
`);

const SpectrumSection = memo(styled.div`
  flex: 2;
  display: flex;
  flex-direction: column;
  position: relative;
  min-height: 0;
  padding: 2px 2px 12px;
  box-sizing: border-box;
`);

const SectionTitle = memo(styled.div`
  font-size: 11px;
  color: ${SECTION_TITLE_COLOR};
  text-transform: uppercase;
  letter-spacing: 1px;
  margin-bottom: 0;
  line-height: 1;
  display: flex;
  align-items: center;
  gap: 8px;

  &::after {
    content: "/";
    color: ${SECTION_TITLE_AFTER_COLOR};
  }
`);

const SectionTitleRow = memo(styled.div`
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 14px;
  padding: 0 0 10px;
  margin-bottom: 0;
`);

const SectionTitleActions = memo(styled.div`
  display: flex;
  align-items: center;
  flex: 1;
  gap: 8px;
  flex-shrink: 0;
  transition: opacity 0.15s ease;

  &[data-disabled="true"] {
    opacity: 0.5;
    pointer-events: none;
  }
`);

const CanvasWrapper = memo(styled.div`
  position: relative;
  flex: 1;
  min-height: 0;
  border: 1px solid ${(props) => props.theme.canvasBorder};
  border-radius: 8px;
  overflow: hidden;
  background-color: ${(props) => props.theme.background};
  isolation: isolate;

  &.cursor-grab {
    cursor: grab !important;
  }
  &.cursor-grabbing {
    cursor: grabbing !important;
  }
  &.cursor-crosshair {
    cursor: crosshair !important;
  }
`);

const StatusCarouselButton = memo(styled.button`
  position: absolute;
  bottom: 4px;
  right: 3px;
  z-index: 200;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: ${(props) => props.theme.colors.textSecondary};
  opacity: 0.85;
  cursor: pointer;

  &:hover {
    opacity: 1;
  }

  &:focus-visible {
    outline: 2px solid ${(props) => props.theme.primary};
    outline-offset: 2px;
  }
`);

const NodePreviewCanvasWrapper = memo(styled(CanvasWrapper)`
  flex: 1 1 0;
  width: 100%;
  height: auto;
  min-width: 0;
  min-height: 0;
  align-self: stretch;
  border: none;
  border-radius: 0;
`);

const NodePreviewLayout = memo(styled.div<{
  $rightRailWidth?: number;
  $rightRailGap?: number;
}>`
  display: ${({ $rightRailWidth }) => ($rightRailWidth ? "grid" : "flex")};
  flex-direction: column;
  grid-template-columns: ${({ $rightRailWidth }) =>
    $rightRailWidth ? `minmax(0, 1fr) ${$rightRailWidth}px` : "none"};
  grid-template-rows: ${({ $rightRailWidth }) =>
    $rightRailWidth ? "minmax(0, 1fr)" : "none"};
  gap: ${({ $rightRailGap }) => $rightRailGap ?? 0}px;
  flex: 1 1 0;
  width: 100%;
  height: auto;
  min-width: 0;
  min-height: 0;
  align-self: stretch;

  > div:first-child {
    grid-column: 1;
    grid-row: 1;
  }

  > [data-testid="fft-node-info-rail"] {
    grid-column: 2;
    grid-row: 1;
  }
`);

const NodePreviewInfoRail = memo(styled.div<{ $paired?: boolean }>`
  box-sizing: border-box;
  display: ${({ $paired }) => ($paired ? "flex" : "contents")};
  flex-direction: column;
  align-items: stretch;
  justify-content: flex-start;
  gap: 8px;
  min-width: 0;
  min-height: 0;
  padding: ${({ $paired }) => ($paired ? "8px 6px" : "0")};
  overflow: hidden;
`);

const NodePreviewSelectionBar = memo(styled.div<{ $paired?: boolean }>`
  position: relative;
  flex: 0 0 44px;
  width: 100%;
  min-height: 44px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 18px;
  background: transparent;
  border-top: 1px solid ${({ theme }) => theme.colors.border};
  color: ${({ theme }) => theme.colors.textPrimary};
  font-family: ${({ theme }) => theme.typography.mono};
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.02em;
  pointer-events: none;
  white-space: nowrap;
  ${({ $paired }) =>
    $paired
      ? `
        flex: 0 0 auto;
        min-width: 0;
        height: auto;
        min-height: 0;
        align-items: flex-start;
        justify-content: flex-start;
        flex-direction: column;
        gap: 4px;
        border-top: 0;
        border-bottom: 1px solid #cbd5e1;
        white-space: normal;
        padding: 4px;
      `
      : ""}
`);

const NodePreviewStatsMeta = memo(styled.div<{ $paired?: boolean }>`
  flex: 0 0 34px;
  width: 100%;
  min-height: 34px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 14px;
  border-top: 1px solid ${({ theme }) => theme.colors.border};
  color: ${({ theme }) => theme.colors.textSecondary};
  font-family: ${({ theme }) => theme.typography.mono};
  font-size: 8px;
  font-weight: 700;
  white-space: nowrap;
  ${({ $paired }) =>
    $paired
      ? `
        flex: 0 0 auto;
        min-width: 0;
        min-height: 0;
        height: auto;
        align-items: flex-start;
        justify-content: flex-start;
        flex-direction: column;
        white-space: normal;
        padding: 4px;
        gap: 6px;
        border-top: 0;
      `
      : ""}
`);

const SpectrumRow = memo(styled.div`
  display: flex;
  flex-direction: row;
  flex: 1;
  min-height: 0;
`);

const CanvasLayer = memo(styled.canvas`
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  will-change: width, height;
`);

const SpectrumPatternCanvasLayer = memo(styled(CanvasLayer)`
  z-index: 2;
  mix-blend-mode: difference;
`);

const FloorLineOverlay = styled.div`
  position: absolute;
  left: 0;
  right: 0;
  top: var(--floor-line-top);
  height: 2px;
  background: repeating-linear-gradient(
    to right,
    rgba(255, 120, 150, 0.9) 0,
    rgba(255, 120, 150, 0.9) 24px,
    transparent 24px,
    transparent 38px
  );
  pointer-events: none;
  z-index: 4;
`;

const TxSliderVisualRow = memo(styled.div`
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: ${TX_SLIDER_ROW_HEIGHT}px;
  z-index: 130;
  overflow: visible;
  background: transparent;
  border: none;
  box-shadow: none;
  color: ${({ theme }) => theme.colors.textPrimary};
  font-family: ${({ theme }) => theme.typography.mono};
  display: flex;
  align-items: center;
  isolation: isolate;
`);

const TxSliderVisualLabel = styled.div`
  padding-left: 14px;
  font-size: 11px;
  font-weight: 700;
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  z-index: 1;
`;

const TxSliderLockButton = styled.button`
  width: 18px;
  height: 18px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: ${({ theme }) => theme.colors.textSecondary};
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  cursor: pointer;
  transition:
    background-color 0.15s ease,
    color 0.15s ease,
    border-color 0.15s ease;

  &:hover {
    background: ${({ theme }) => theme.colors.surfaceHover};
    border-color: ${({ theme }) => theme.colors.border};
    color: ${({ theme }) => theme.colors.textPrimary};
  }
`;

const _TxBlinkingDot = styled.div`
  position: absolute;
  top: -1px;
  right: -8px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: ${({ theme }) => theme.colors.primary};
  box-shadow: 0 0 8px ${({ theme }) => theme.colors.primary}66;
  z-index: 1;
`;

const TxSliderMetaText = styled.span`
  position: absolute;
  left: 50px;
  top: -9px;
  font-size: 11px;
  font-weight: 500;
  color: ${({ theme }) => theme.colors.textSecondary};
  opacity: 0.85;
  white-space: nowrap;
  letter-spacing: 0.02em;
  font-family: ${({ theme }) => theme.typography.mono};
`;

const TxSliderVisualTrack = styled.div`
  position: absolute;
  left: 50px;
  right: 40px;
  top: 8px;
  bottom: 0;
  z-index: 1;
`;

const TxSliderVisualBase = styled.div`
  position: absolute;
  left: 0;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  height: 4px;
  border-radius: 999px;
  background: ${({ theme }) => theme.colors.border};
  z-index: 1;
`;

const TxSliderVisualBand = styled.div<{
  $width: number;
  $centerLeft: number;
  $isTransmitting: boolean;
}>`
  position: absolute;
  left: ${({ $centerLeft }) => `${$centerLeft}%`};
  width: ${({ $width }) => `max(${$width}%, 6px)`};
  top: 50%;
  transform: translate(-50%, -50%);
  height: 8px;
  border-radius: 999px;
  background: ${({ theme, $isTransmitting }) =>
    $isTransmitting ? theme.colors.primary : theme.colors.textDisabled};
  transition: background 0.3s ease;
  z-index: 1;
`;

const TxSliderVisualText = styled.div<{
  $isTransmitting: boolean;
}>`
  position: absolute;
  left: var(--tx-label-left);
  top: calc(50% + 7px);
  transform: translate(-50%, 0);
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 14px;
  color: ${({ theme }) => theme.colors.textMuted};
  font-size: 10px;
  font-weight: 800;
  line-height: 1.05;
  white-space: nowrap;
  transition: color 0.3s ease;
  pointer-events: none;
  z-index: 1;
`;

const TxSliderVisualCenterFrequencyText = styled.div<{
  $isTransmitting: boolean;
  $isLocked: boolean;
}>`
  position: absolute;
  left: var(--tx-center-label-left);
  bottom: calc(50% + 7px);
  transform: translate(-50%, 0);
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 14px;
  color: ${({ theme }) => theme.colors.textMuted};
  font-size: 10px;
  font-weight: 800;
  line-height: 1.05;
  white-space: nowrap;
  transition: color 0.3s ease;
  pointer-events: none;
  z-index: 1;
`;

const TxSliderCenterLockIcon = styled.span`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: inherit;
  filter: none;
`;

const TxSliderVisualPower = styled.span<{ $isTransmitting: boolean }>`
  color: ${({ theme, $isTransmitting }) =>
    $isTransmitting ? theme.colors.textPrimary : theme.colors.textDisabled};
  font-size: 10px;
  font-weight: 600;
`;

const _TxSliderVisualPowerDot = styled.span<{ $isTransmitting: boolean }>`
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: ${({ $isTransmitting, theme }) =>
    $isTransmitting ? theme.colors.primary : theme.colors.textDisabled};
  box-shadow: 0 0 0 1px
    ${({ $isTransmitting, theme }) =>
      $isTransmitting ? theme.colors.primary : theme.colors.textDisabled};
  margin-right: 5px;
  transform: translateY(0px);
`;

const TxSliderVisualOffScreenIndicator = styled.button<{
  $direction: "left" | "right";
  $isTransmitting: boolean;
}>`
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  ${({ $direction }) => ($direction === "left" ? "left: 3px;" : "right: 3px;")}
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: ${({ theme, $isTransmitting }) =>
    $isTransmitting ? theme.colors.surface : theme.colors.textPrimary};
  background: ${({ theme, $isTransmitting }) =>
    $isTransmitting ? theme.colors.primary : theme.colors.surfaceHover};
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  white-space: nowrap;
  padding: 4px 8px;
  border-radius: 4px;
  box-shadow: 0 0 0 1px
    ${({ theme, $isTransmitting }) =>
      $isTransmitting ? theme.colors.primary : theme.colors.border};
  border: none;
  cursor: pointer;
  pointer-events: auto;
  z-index: 1;
  transition:
    opacity 0.15s ease,
    transform 0.15s ease;
  &:hover {
    opacity: 0.9;
    transform: translateY(-50%) scale(1.03);
  }
  &:active {
    transform: translateY(-50%) scale(0.97);
  }
`;

const SelectionTooltip = memo(styled.div`
  position: absolute;
  top: 12px;
  left: 12px;
  z-index: 120;
  pointer-events: none;
  display: inline-flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(7, 10, 18, 0.82);
  border: 1px solid rgba(255, 206, 84, 0.45);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.32);
  color: rgba(255, 247, 225, 0.98);
  font-size: 11px;
  line-height: 1.35;
  letter-spacing: 0.02em;
  backdrop-filter: blur(8px);

  strong {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.12em;
    color: rgba(255, 206, 84, 0.92);
  }
`);

const LOADING_PLACEHOLDER_TEXT = "Loading data from source...";
const LOADING_PLACEHOLDER_FONT = "24px 'JetBrains Mono', monospace";
const WATERFALL_PLACEHOLDER_FONT = "20px 'JetBrains Mono', monospace";
const LOADING_PLACEHOLDER_COLOR = "#888888";
const MIN_FFT_DB_SPAN = 5;
const NODE_PREVIEW_BACKGROUND_STYLE = { backgroundColor: "#05070d" } as const;
const COMPACT_VISUALIZER_STYLE = {
  backgroundColor: "#05070d",
  minHeight: 0,
} as const;
const COMPACT_VISUALIZER_CONTENT_STYLE = { gap: 0 } as const;
const EMPTY_STYLE = {} as const;

export const getNodePreviewSelectionBarLabels = (
  selectionRange?: FrequencyRange,
  fallbackRange?: FrequencyRange,
): { center: string; bandwidth: string } | null => {
  const range =
    selectionRange &&
    Number.isFinite(selectionRange.min) &&
    Number.isFinite(selectionRange.max) &&
    selectionRange.max > selectionRange.min
      ? selectionRange
      : fallbackRange &&
          Number.isFinite(fallbackRange.min) &&
          Number.isFinite(fallbackRange.max) &&
          fallbackRange.max > fallbackRange.min
        ? fallbackRange
        : null;

  if (!range) {
    return null;
  }

  const formatBarFrequency = (hz: number) =>
    formatFrequency(hz, {
      showUnits: true,
      precisionMHz: 3,
      precisionGHz: 3,
      precisionKHz: 3,
    }).replace(/(\d)(?=[A-Za-z])/g, "$1 ");

  return {
    center: `○ ${formatBarFrequency((range.min + range.max) / 2)}`,
    bandwidth: `| ${formatBarFrequency(range.max - range.min)} |`,
  };
};

export const getNodePreviewMiniVfoMetrics = ({
  displayRange,
  selectionRange,
}: {
  displayRange?: FrequencyRange;
  selectionRange?: FrequencyRange;
}): { center: string; leftPercent: number; widthPercent: number } | null => {
  if (
    !displayRange ||
    !Number.isFinite(displayRange.min) ||
    !Number.isFinite(displayRange.max) ||
    displayRange.max <= displayRange.min
  ) {
    return null;
  }

  const span = displayRange.max - displayRange.min;
  const selection =
    selectionRange &&
    Number.isFinite(selectionRange.min) &&
    Number.isFinite(selectionRange.max) &&
    selectionRange.max > selectionRange.min
      ? selectionRange
      : {
          min: (displayRange.min + displayRange.max) / 2 - span * 0.01,
          max: (displayRange.min + displayRange.max) / 2 + span * 0.01,
        };
  const leftPercent = Math.max(
    0,
    Math.min(100, ((selection.min - displayRange.min) / span) * 100),
  );
  const widthPercent = Math.max(
    0.8,
    Math.min(100 - leftPercent, ((selection.max - selection.min) / span) * 100),
  );
  const center = formatFrequency((selection.min + selection.max) / 2, {
    showUnits: true,
    precisionMHz: 3,
    precisionGHz: 3,
    precisionKHz: 3,
  }).replace(/(\d)(?=[A-Za-z])/g, "$1 ");

  return { center, leftPercent, widthPercent };
};

export const getNodePreviewVfoScaleTicks = (
  displayRange?: FrequencyRange,
): Array<{ frequencyHz: number; positionPercent: number }> => {
  if (
    !displayRange ||
    !Number.isFinite(displayRange.min) ||
    !Number.isFinite(displayRange.max) ||
    displayRange.max <= displayRange.min
  ) {
    return [];
  }
  const span = displayRange.max - displayRange.min;
  const stepHz = findBestFrequencyRange(span, 10);
  const ticks = [{ frequencyHz: displayRange.min, positionPercent: 0 }];
  for (
    let frequencyHz = Math.ceil(displayRange.min / stepHz) * stepHz;
    frequencyHz < displayRange.max;
    frequencyHz += stepHz
  ) {
    if (frequencyHz > displayRange.min) {
      ticks.push({
        frequencyHz,
        positionPercent: ((frequencyHz - displayRange.min) / span) * 100,
      });
    }
  }
  ticks.push({ frequencyHz: displayRange.max, positionPercent: 100 });
  return ticks;
};

const DB_MAX_RANGE: Record<"dB" | "dBm", { min: number; max: number }> = {
  dB: { min: FFT_MIN_DB, max: FFT_MAX_DB },
  dBm: { min: -100, max: 30 },
};

const DB_MIN_RANGE: Record<"dB" | "dBm", { min: number; max: number }> = {
  dB: { min: FFT_MIN_DB, max: -10 },
  dBm: { min: -120, max: -10 },
};
const clampDbMaxValue = (value: number, scale: "dB" | "dBm") => {
  const bounds = DB_MAX_RANGE[scale];
  return Math.min(Math.max(value, bounds.min), bounds.max);
};

const clampDbMinValue = (value: number, scale: "dB" | "dBm") => {
  const bounds = DB_MIN_RANGE[scale];
  return Math.min(Math.max(value, bounds.min), bounds.max);
};

const ensureValidDbRange = (
  minVal: number,
  maxVal: number,
  scale: "dB" | "dBm",
) => {
  let nextMin = clampDbMinValue(minVal, scale);
  let nextMax = clampDbMaxValue(maxVal, scale);

  if (nextMax - nextMin < MIN_FFT_DB_SPAN) {
    nextMax = clampDbMaxValue(nextMin + MIN_FFT_DB_SPAN, scale);
    if (nextMax - nextMin < MIN_FFT_DB_SPAN) {
      nextMin = clampDbMinValue(nextMax - MIN_FFT_DB_SPAN, scale);
    }
  }

  return { min: nextMin, max: nextMax };
};

const _toUnifiedWindowType = (
  windowType?: string,
): "rectangular" | "hanning" | "hamming" | "blackman" | "nuttall" => {
  switch ((windowType ?? "Rectangular").toLowerCase()) {
    case "rectangular":
    case "none":
      return "rectangular";
    case "hann":
    case "hanning":
      return "hanning";
    case "hamming":
      return "hamming";
    case "blackman":
      return "blackman";
    case "nuttall":
      return "nuttall";
    default:
      return "rectangular";
  }
};

/**
 * Props for FFTCanvas component
 */
export interface FFTCanvasProps {
  /** Reference to FFT data containing waveform and metadata */
  dataRef: React.MutableRefObject<any>;
  /** Frequency range to display */
  frequencyRange: FrequencyRange;
  /** Current center frequency in Hz (for overlay label) */
  centerFrequencyHz: number;
  /** Currently active signal area identifier */
  activeSignalArea: string;
  /** Signal area bounds for VFO drag clamping */
  signalAreaBounds?: Record<string, { min: number; max: number }>;
  /** Whether the visualization is paused */
  isPaused: boolean;
  /** Apply the shared waterfall palette to this spectrum trace. */
  waterfallThemeAffectsSpectrum?: boolean;
  displayBinSubset?: {
    mode: "none" | "interleaved";
    parity: "odd" | "even";
  };
  /** Target frame rate for the visualization */
  fftFrameRate?: number;
  fftSize?: number;
  fftWindow?: string;
  powerScale?: "dB" | "dBm";
  removeDcSpike?: boolean;
  /** Whether the RTL-SDR device is connected */
  isDeviceConnected?: boolean;
  /** Callback for frequency range changes */
  onFrequencyRangeChange?: (range: FrequencyRange) => void;
  /** Fires when the user double-clicks the center-frequency/VFO label region. */
  onCenterFrequencyDoubleClick?: () => void;
  /** Currently active demodulation selection range */
  selectionRange?: FrequencyRange;
  selectionMode?: "zoom" | "range";
  /** How range selection should move the spectrum when it crosses a plot edge. */
  selectionEdgePanMode?: "visual" | "frequency-range";
  /** How plain pointer drags interact with an existing range selection. */
  rangeSelectionInteraction?: "create-only" | "edit-existing";
  /** Whether the selection overlay is disabled */
  selectionDisabled?: boolean;
  /** Callback for selection range changes (dragging the box) */
  onSelectionChange?: (range: FrequencyRange) => void;
  bandwidthAlignment?: Alignment;
  displayTemporalResolution?: TemporalResolution;
  /** Callback to trigger a snapshot render for the sidebar */
  onSnapshot?: (data: {
    waveform: Float32Array;
    frequencyRange: FrequencyRange;
    dbMin: number;
    dbMax: number;
    centerFrequencyHz: number;
    isDeviceConnected: boolean;
    vizZoom: number;
    vizPanOffset: number;
    grid: boolean;
  }) => void;
  /** Grid preference for snapshot rendering (affects 2D shadow canvases) */
  snapshotGridPreference: boolean;
  /** Whether to hide title and use compact layout (for node integration) */
  compact?: boolean;
  /** Tighten FFT margins for small node previews */
  nodePreview?: boolean;
  /** Put node-preview metadata in a right rail shared with a paired waterfall. */
  nodePreviewRightRailWidth?: number;
  nodePreviewRightRailGap?: number;
  /** Hide the node-preview VFO when the paired waterfall owns the shared VFO. */
  hideNodePreviewVfo?: boolean;
  /** Multiplier applied to the backing-canvas pixel density. */
  canvasResolutionScale?: number;
  /** Publishes the processed source spectrum to sibling visualization targets. */
  onSpectrumFrame?: (
    spectrum: Float32Array,
    sourceFrame: LiveFrameData,
  ) => void;
  /** Optional overlay rendered inside the FFT canvas wrapper */
  overlayContent?: ReactNode;
  /** Optional TX slider drawn into the bottom FFT status band. */
  txSlider?: CanvasTxSliderState & {
    signalLabel?: string;
    powerDbm?: number;
  };
  /** Explicitly suppresses the canvas-owned Tx slider fallback in Rx mode. */
  txSliderAllowed?: boolean;
  /** Optional explicit labels for the bottom FFT status band. */
  canvasStatusRow?: LiveCanvasStatusRow | null;
  /** Optional action content rendered beside the FFT section title */
  headerActionContent?: ReactNode;
  /** Optional label used to personalize loading / error placeholders. */
  placeholderSourceLabel?: string;
  /** Optional pane label used by the placeholder copy. */
  placeholderPaneLabel?: string;
  /** Optional explicit playback error message for the placeholder overlay. */
  placeholderErrorReason?: string | null;
  /** Optional explicit placeholder state for non-loading display modes. */
  placeholderState?: CanvasPlaceholderState | null;
  /** Let the parent delay the canvas-owned loading placeholder. */
  deferLoadingPlaceholder?: boolean;
  /** Source lifecycle policy for stale-frame suppression and standby retention. */
  presentationPolicy?: LiveSourcePresentationPolicy;
  /** Vertically invert the FFT power plot for visual diagnostics. */
  invertSpectrum?: boolean;
  /** Disable canvas interactions while a placeholder is shown. */
  interactionDisabled?: boolean;
  /** Emits when the rAF loop sees a real live frame from a mutable data ref. */
  onRenderableFrameChange?: (hasRenderableFrame: boolean) => void;
  /** Emits the actual placeholder/loading state owned by the FFT canvas. */
  onCanvasLoadingChange?: (isLoading: boolean) => void;
  showSpikeOverlay?: boolean;
  /** Native classification is independent of demod spike detection. */
  showNativeClassifier?: boolean;
  isStandby?: boolean;
  vizZoom?: number;
  vizZoomFloor?: number;
  maxVizZoom?: number;
  vizZoomFloorPan?: number;
  vizPanOffset?: number;
  autoZoomStability?: boolean;
  onVizZoomChange?: (zoom: number) => void;
  onVizZoomFloorChange?: (zoomFloor: number) => void;
  onVizZoomFloorPanChange?: (pan: number) => void;
  onVizPanChange?: (pan: number) => void;
  /** Presentation-only pan used to keep a pinch/trackpad zoom anchored. */
  onVizZoomPanChange?: (pan: number) => void;
  /** Maximum allowed bandwidth for the selection range */
  maxBandwidthHz?: number;
  fftMin?: number;
  fftMax?: number;
  onFftDbLimitsChange?: (min: number, max: number) => void;
  hardwareSampleRateHz?: number;
  deviceProfile?: DeviceProfile | null;
  deviceBackend?: string | null;
  deviceName?: string | null;
  /** Playback source with no attached physical device. */
  isNonHardwareSource?: boolean;
  tunerGainDb?: number;
  /** Whether I/Q recording is active */
  isIqRecordingActive?: boolean;
  limitMarkers?: SdrLimitMarker[];
  isWaterfallCleared?: boolean;
  onResetWaterfallCleared?: () => void;
  awaitingDeviceData?: boolean | string;
  /** Source whose first frame may end the loading handoff. */
  expectedSourceId?: string | null;
  /** Active transport owner used when binary live frames are untagged. */
  frameSourceIdFallback?: string | null;
  visualizerMachine?: FFTVisualizerMachine;
  visualizerSessionKey?: string;
  /** Whether this canvas retains a paused frame in memory. */
  pauseSnapshotEnabled?: boolean;
  /** Increments at a source/reconnect boundary to discard stale GPU output. */
  webGpuStreamResetEpoch?: number;
  waterfallCanvasBindings?: FFTCanvasWaterfallBindings;
  demodulationCenterFreqHz?: number | null;
  demodulationRangeHz?: number | null;
}

export const getLatestLiveFrame = <T,>(
  liveData: T | T[] | null | undefined,
): T | null => {
  if (!liveData) return null;
  return Array.isArray(liveData)
    ? (liveData[liveData.length - 1] ?? null)
    : liveData;
};

export const getLiveFrameSignature = (
  liveFrame: LiveFrameData | null | undefined,
): LiveFrameData | string | null => {
  if (!liveFrame) return null;
  // The managed WebSocket transport may update one frame object in place as
  // new v2 packets arrive. Object identity therefore cannot tell the render
  // loop that the IQ window changed; the negotiated stream coordinates are
  // the stable per-frame identity.
  if (
    typeof liveFrame.stream_epoch === "number" &&
    typeof liveFrame.sequence === "number"
  ) {
    return `${liveFrame.source_id ?? ""}\u0000${liveFrame.stream_epoch}\u0000${liveFrame.sequence}`;
  }
  return liveFrame;
};

export const formatTxIfftSizeLabel = (
  ifftSize: number | null | undefined,
  fallbackSize: number,
): string => {
  const resolvedSize =
    typeof ifftSize === "number" && Number.isFinite(ifftSize) && ifftSize > 0
      ? ifftSize
      : fallbackSize;
  return resolvedSize.toLocaleString("en-US");
};

export const shouldRenderWaterfallWithFrameOrRestore = (
  hasDimensions: boolean,
  hasCurrentFrame: boolean,
  hasPendingRestore: boolean,
): boolean => hasDimensions && (hasCurrentFrame || hasPendingRestore);

export const shouldCreatePausedFallbackWaveform = (
  cachedWaveform: Float32Array | null,
): boolean => !cachedWaveform || cachedWaveform.length === 0;

/**
 * Paused standby views must not preserve a rendered waveform across a source
 * handoff. The selected source label can update before its first frame, so
 * retaining the old canvas would display a foreign signal under the new name.
 */
export const shouldDrawZoomMarkersForCanvas = (
  nodePreview: boolean,
  hasBlockingPlaceholder = false,
): boolean => !nodePreview && !hasBlockingPlaceholder;

export const getCanvasPixelRatio = (
  devicePixelRatio: number,
  resolutionScale = 1,
): number => {
  const safeDevicePixelRatio =
    Number.isFinite(devicePixelRatio) && devicePixelRatio > 0
      ? devicePixelRatio
      : 1;
  const safeResolutionScale =
    Number.isFinite(resolutionScale) && resolutionScale > 0
      ? resolutionScale
      : 1;
  // A scale above one used to multiply an already DPR-scaled canvas. In a
  // React Flow node that produced 4x linear resolution on Retina displays,
  // or 16x the base pixel work. Keep the argument for API compatibility but
  // cap live backing stores at the physical device density.
  return Math.min(
    safeDevicePixelRatio,
    safeDevicePixelRatio * safeResolutionScale,
  );
};

export const resolveDemodFocusOverlay = ({
  selectionMode,
  selectionRange,
  demodulationCenterFreqHz,
  demodulationRangeHz,
  bandwidthAlignment,
}: {
  selectionMode: "zoom" | "range";
  selectionRange?: FrequencyRange;
  demodulationCenterFreqHz?: number | null;
  demodulationRangeHz?: number | null;
  bandwidthAlignment: Alignment;
}): DemodFocusOverlay | null => {
  if (
    selectionMode !== "range" &&
    selectionRange &&
    Number.isFinite(selectionRange.min) &&
    Number.isFinite(selectionRange.max) &&
    selectionRange.max > selectionRange.min
  ) {
    return {
      centerFrequencyHz: (selectionRange.min + selectionRange.max) / 2,
      halfBandwidthHz: (selectionRange.max - selectionRange.min) / 2,
      alignment: bandwidthAlignment,
    };
  }

  if (
    demodulationCenterFreqHz === null ||
    demodulationCenterFreqHz === undefined ||
    !Number.isFinite(demodulationCenterFreqHz)
  ) {
    return null;
  }

  const range = demodulationRangeHz ?? 100_000;
  if (!Number.isFinite(range) || range <= 0) return null;

  return {
    centerFrequencyHz: demodulationCenterFreqHz,
    halfBandwidthHz: range / 2,
    alignment: bandwidthAlignment,
  };
};

/**
 * FFT canvas component with FFT spectrum and waterfall displays
 * Uses SDR++ style rendering for professional spectrum analysis
 */
export type SnapshotData = {
  waveform: Float32Array | null;
  fullChannelWaveform: Float32Array | null;
  frequencyRange: FrequencyRange;
  dbMin: number;
  dbMax: number;
  powerScale?: "dB" | "dBm";
  fftSize?: number;
  fftWindow?: string;
  centerFrequencyHz: number;
  isDeviceConnected: boolean;
  vizZoom: number;
  vizPanOffset: number;
  waterfallTextureSnapshot: Uint8Array | null;
  waterfallTextureMeta: {
    width: number;
    height: number;
    writeRow: number;
  } | null;
  waterfallBuffer: Uint8ClampedArray | null;
  waterfallDims: { width: number; height: number } | null;
  webgpuEnabled: boolean;
  hardwareSampleRateHz?: number;
  isIqRecordingActive?: boolean;
  demodFocusOverlay?: DemodFocusOverlay | null;
  activeSignalArea?: string;
  nonHardwarePattern?: boolean;

  colormap: number[][];
};

export type SnapshotDataOptions = {
  /**
   * Copy the waterfall texture and 2D buffer into the result. These are
   * multi-megabyte copies, so callers that render the waterfall from the live
   * GPU canvas instead (video recording) should opt out.
   */
  includeWaterfall?: boolean;
  /**
   * Copy the waveform arrays. When false the caller receives live references
   * that the renderer keeps mutating, so the data must be consumed
   * synchronously before yielding to the event loop.
   */
  copyWaveforms?: boolean;
};

export type FFTCanvasHandle = {
  getSpectrumCanvas: () => HTMLCanvasElement | null;
  getWaterfallCanvas: () => HTMLCanvasElement | null;
  getFastSnapshotCanvas: (
    target: "spectrum" | "waterfall",
  ) => HTMLCanvasElement | null;
  getSpectrumOverlayCanvas: () => HTMLCanvasElement | null;
  getWaterfallOverlayCanvas: () => HTMLCanvasElement | null;
  triggerSnapshotRender: () => void;
  getSnapshotData: (options?: SnapshotDataOptions) => SnapshotData | null;
  getCompositeSnapshot: () => {
    dataUrl: string;
    width: number;
    height: number;
  } | null;
};

const EMPTY_LIMIT_MARKERS: SdrLimitMarker[] = [];

export const resolveLimitMarkers = (
  limitMarkers: SdrLimitMarker[] | undefined,
): SdrLimitMarker[] => limitMarkers ?? EMPTY_LIMIT_MARKERS;

const FFTCanvas = memo(
  forwardRef<FFTCanvasHandle, FFTCanvasProps>((props, ref) => {
    const {
      dataRef,
      frequencyRange,
      centerFrequencyHz,
      activeSignalArea: _activeSignalArea,
      signalAreaBounds,
      isPaused,
      fftFrameRate,
      fftSize,
      fftWindow,
      powerScale,
      waterfallThemeAffectsSpectrum = false,
      displayBinSubset,
      removeDcSpike = false,
      isDeviceConnected = true,
      onFrequencyRangeChange,
      onCenterFrequencyDoubleClick,
      displayTemporalResolution = "reduced",
      onSnapshot: _onSnapshot,
      snapshotGridPreference,
      showSpikeOverlay = false,
      showNativeClassifier = false,
      headerActionContent,
      txSlider,
      txSliderAllowed = true,
      canvasStatusRow,
      placeholderSourceLabel,
      placeholderPaneLabel = "FFT",
      placeholderErrorReason = null,
      placeholderState: explicitPlaceholderState = null,
      presentationPolicy,
      invertSpectrum = false,
      interactionDisabled = false,
      isStandby: explicitIsStandby,
      onRenderableFrameChange,
      onCanvasLoadingChange,
      vizZoom = 1,
      vizZoomFloor = 1,
      maxVizZoom = VISUALIZER_MAX_ZOOM,
      vizPanOffset = 0,
      onVizZoomChange,
      onVizZoomFloorChange,
      onVizZoomFloorPanChange,
      onVizPanChange,
      onVizZoomPanChange,
      maxBandwidthHz,
      fftMin = FFT_MIN_DB,
      fftMax,
      onFftDbLimitsChange,
      hardwareSampleRateHz,
      deviceProfile,
      deviceBackend,
      deviceName,
      isNonHardwareSource = false,
      tunerGainDb,
      isIqRecordingActive = false,
      limitMarkers: limitMarkersProp,
      isWaterfallCleared = false,
      onResetWaterfallCleared,
      awaitingDeviceData = false,
      deferLoadingPlaceholder = false,
      expectedSourceId = null,
      frameSourceIdFallback = null,
      visualizerMachine,
      visualizerSessionKey = "default",
      pauseSnapshotEnabled = true,
      webGpuStreamResetEpoch = 0,
      waterfallCanvasBindings,
      compact = false,
      nodePreview = false,
      nodePreviewRightRailWidth,
      nodePreviewRightRailGap,
      hideNodePreviewVfo = false,
      canvasResolutionScale = 1,
      onSpectrumFrame,
      demodulationCenterFreqHz = null,
      demodulationRangeHz = null,
      selectionRange,
      selectionMode = "zoom",
      selectionEdgePanMode = "visual",
      rangeSelectionInteraction = "create-only",
      selectionDisabled = false,
      bandwidthAlignment = "centered",
      onSelectionChange,
      autoZoomStability = false,
    } = props;
    const renderabilityNotifiedRef = useRef(false);
    const notifyRenderableFrame = useCallback(
      (hasRenderableFrame: boolean) => {
        if (renderabilityNotifiedRef.current === hasRenderableFrame) return;
        renderabilityNotifiedRef.current = hasRenderableFrame;
        onRenderableFrameChange?.(hasRenderableFrame);
      },
      [onRenderableFrameChange],
    );
    const limitMarkers = resolveLimitMarkers(limitMarkersProp);
    const canRestoreVisualizerSession = shouldRestoreWebGpuStreamState(
      webGpuStreamResetEpoch,
    );
    const dispatch = useAppDispatch();
    const {
      drawMarkersOnContext,
      drawDemodFocusOnContext,
      drawSelectionOverlayOnContext,
      drawZoomMarkersOnContext,
      drawPowerLineOnContext,
      drawZoomboxOnContext,
    } = useOverlayRenderer();
    const fftColor = useAppSelector((reduxState) => reduxState.theme.fftColor);
    const gpuSpikeAnalysis = useAppSelector(
      (reduxState) => reduxState.spectrum.gpuSpikeAnalysis,
    );
    const hoveredSpikeIndex = useAppSelector(
      (reduxState) => reduxState.spectrum.hoveredSpikeIndex,
    );
    const themeAppMode = useAppSelector(
      (reduxState) => reduxState.theme.appMode,
    );
    const resolvedThemeMode = useResolvedThemeMode(themeAppMode);
    const waterfallBackgroundColor =
      THEME_TOKENS.colors[resolvedThemeMode].waterfallBackground;
    const reduxShowTxSlider = useAppSelector(
      (reduxState) => reduxState.spectrum.showTxSlider ?? true,
    );
    const reduxTxSignal = useAppSelector(
      (reduxState) => reduxState.spectrum.txSignal || "wifi",
    );
    const reduxTxCenterFrequencyHz = useAppSelector(
      (reduxState) => reduxState.spectrum.txCenterFrequencyHz,
    );
    const reduxTxSampleRateHz = useAppSelector(
      (reduxState) => reduxState.spectrum.txSampleRateHz,
    );
    const reduxTxIfftSize = useAppSelector(
      (reduxState) => reduxState.spectrum.txIfftSize,
    );
    const reduxTxPowerDbm = useAppSelector(
      (reduxState) => reduxState.spectrum.txPowerDbm,
    );
    const reduxDeviceKind = useAppSelector(
      (reduxState) => reduxState.spectrum.deviceKind,
    );
    const reduxPpm = useAppSelector((reduxState) => reduxState.spectrum.ppm);
    const reduxUseAppPpmCorrection = useAppSelector(
      (reduxState) => reduxState.spectrum.useAppPpmCorrection,
    );
    const reduxWebsocketSources = useAppSelector(
      (reduxState) => reduxState.websocket.sources,
    );
    const { sessionToken: nativeClassifierSessionToken } = useAuthentication();
    const nativeCaptureSelectedId = useAppSelector(
      (state) => state.sourceSelection?.selectedSourceId ?? null,
    );
    const nativeCaptureActiveId = useAppSelector(
      (state) => state.websocket.activeSourceId,
    );
    const nativeClassifierCanonicalChannels = useAppSelector(
      (state) => state.websocket.channels,
    );
    const nativeCaptureActiveMode = useAppSelector(
      (state) => state.websocket.activeSourceMode,
    );
    const nativeCaptureSourceMode = useAppSelector(
      (state) => state.waterfall.sourceMode,
    );
    const nativeCaptureConnected = useAppSelector(
      (state) => state.websocket.isConnected,
    );
    const nativeCaptureSource = useAppSelector(
      (state) =>
        state.websocket.sources.find(
          (source) => source.id === nativeCaptureSelectedId,
        ) ?? null,
    );
    const nativeAppliedStream = useAppSelector((state) =>
      nativeCaptureSelectedId
        ? (state.websocket.appliedStreamOptionsBySource[
            nativeCaptureSelectedId
          ] ?? null)
        : null,
    );
    const nativeCaptureSourceStatus = useAppSelector((state) =>
      nativeCaptureSelectedId
        ? (state.websocket.sourceStatuses[nativeCaptureSelectedId] ??
          nativeCaptureSource?.status ??
          null)
        : null,
    );
    const isTransmittingGlobal = useMemo(() => {
      return reduxWebsocketSources.some(
        (source) => source.status === "transmitting",
      );
    }, [reduxWebsocketSources]);
    const isStandby = useMemo(() => {
      if (typeof explicitIsStandby === "boolean") {
        return explicitIsStandby;
      }
      return !!(
        explicitPlaceholderState &&
        explicitPlaceholderState.kind === "idle" &&
        explicitPlaceholderState.title === "Start Tx to transmit"
      );
    }, [explicitIsStandby, explicitPlaceholderState]);
    const retainsFramePresentation = isPaused || isStandby;
    // Latches across the pause/standby -> live edge so the frozen frame keeps
    // painting until the first live frame replaces it (no timer, so there is no
    // window for the placeholder to flash through). Cleared by a source change,
    // an epoch change, or the first new frame.
    const resumeRetentionRef = useRef(false);
    const canTransmit = useMemo(() => {
      return (
        reduxDeviceKind === "hackrf_one" ||
        reduxDeviceKind === "mock_tx" ||
        reduxDeviceKind === "tx_rx" ||
        reduxDeviceKind === "tx"
      );
    }, [reduxDeviceKind]);
    const txModeDeviceName = useMemo(() => {
      return resolveTxModeDeviceName(
        reduxWebsocketSources,
        deviceName,
        canTransmit,
        isStandby,
      );
    }, [canTransmit, deviceName, isStandby, reduxWebsocketSources]);
    const explicitPlaceholderStateRef = useRef<CanvasPlaceholderState | null>(
      explicitPlaceholderState,
    );
    useLayoutEffect(() => {
      explicitPlaceholderStateRef.current = explicitPlaceholderState;
    }, [explicitPlaceholderState]);
    const pendingTxSliderDispatchRef = useRef<{
      centerHz?: number;
      sampleRateHz?: number;
    }>({});
    const txSliderDispatchTimerRef = useRef<ReturnType<
      typeof setTimeout
    > | null>(null);
    const flushTxSliderDispatch = useCallback(() => {
      txSliderDispatchTimerRef.current = null;
      const pending = pendingTxSliderDispatchRef.current;
      pendingTxSliderDispatchRef.current = {};
      if (typeof pending.sampleRateHz === "number") {
        dispatch(setTxSampleRateHz(pending.sampleRateHz));
      }
      if (typeof pending.centerHz === "number") {
        dispatch(setTxCenterFrequencyHz(pending.centerHz));
      }
    }, [dispatch]);
    const scheduleTxSliderDispatch = useCallback(
      (patch: { centerHz?: number; sampleRateHz?: number }) => {
        pendingTxSliderDispatchRef.current = {
          ...pendingTxSliderDispatchRef.current,
          ...patch,
        };
        if (txSliderDispatchTimerRef.current) return;
        txSliderDispatchTimerRef.current = setTimeout(
          flushTxSliderDispatch,
          16,
        );
      },
      [flushTxSliderDispatch],
    );
    useEffect(() => {
      return () => {
        if (txSliderDispatchTimerRef.current) {
          clearTimeout(txSliderDispatchTimerRef.current);
          txSliderDispatchTimerRef.current = null;
        }
      };
    }, []);
    const effectiveTxSlider = useMemo(() => {
      if (!txSliderAllowed) return null;
      if (txSlider?.visible) return txSlider;
      if (!reduxShowTxSlider || !canTransmit) return null;
      if (
        !frequencyRange ||
        !Number.isFinite(frequencyRange.min) ||
        !Number.isFinite(frequencyRange.max)
      ) {
        return null;
      }
      const visibleMinHz = frequencyRange.min;
      const visibleMaxHz =
        frequencyRange.max > visibleMinHz
          ? frequencyRange.max
          : visibleMinHz + 1;
      const visibleSpanHz = visibleMaxHz - visibleMinHz;
      const centerHz = Number.isFinite(reduxTxCenterFrequencyHz)
        ? reduxTxCenterFrequencyHz
        : visibleMinHz + visibleSpanHz / 2;
      const sampleRateHz = Number.isFinite(reduxTxSampleRateHz)
        ? Math.max(1, reduxTxSampleRateHz)
        : Math.max(1, Math.min(120_000, visibleSpanHz));
      return {
        visible: true,
        isTransmitting: isTransmittingGlobal,
        deviceLabel: txModeDeviceName ?? undefined,
        signalLabel: resolveTxSignalDisplayLabel(reduxTxSignal),
        powerDbm: reduxTxPowerDbm,
        visibleMinHz,
        visibleMaxHz,
        txCenterHz: centerHz,
        txSampleRateHz: sampleRateHz,
        rxSampleRateHz: visibleSpanHz,
        onCenterFrequencyChange: (value: number) =>
          scheduleTxSliderDispatch({ centerHz: value }),
        onSampleRateChange: (value: number) =>
          scheduleTxSliderDispatch({ sampleRateHz: value }),
      };
    }, [
      frequencyRange,
      canTransmit,
      reduxDeviceKind,
      reduxShowTxSlider,
      reduxTxCenterFrequencyHz,
      reduxTxPowerDbm,
      reduxTxSampleRateHz,
      reduxTxSignal,
      isTransmittingGlobal,
      scheduleTxSliderDispatch,
      txSlider,
      txSliderAllowed,
    ]);

    const autoZoomStabilityRef = useRef(autoZoomStability);
    useEffect(() => {
      autoZoomStabilityRef.current = autoZoomStability;
    }, [autoZoomStability]);
    const waterfallTheme = useAppSelector(
      (reduxState) => reduxState.theme.waterfallTheme,
    );
    const patternOverNonHardwareSources = useAppSelector(
      (reduxState) => reduxState.theme.patternOverNonHardwareSources,
    );
    const shouldPatternNonHardwareSource = shouldApplyNonHardwareSourcePattern({
      enabled: patternOverNonHardwareSources,
      deviceKind: deviceProfile?.kind,
      backend: deviceBackend,
      deviceName,
      isNonHardwareSource,
    });
    // dataFrameCounter subscription removed — live rendering is driven by
    // useFFTAnimation's rAF loop, and paused-frame tracking uses a polling interval.
    const colormap = useMemo(
      () => WATERFALL_COLORMAPS[waterfallTheme] ?? WATERFALL_COLORMAPS.classic,
      [waterfallTheme],
    );
    const renderFftColor = useMemo(() => {
      if (!waterfallThemeAffectsSpectrum || colormap.length === 0) return fftColor;
      const [red, green, blue] = colormap[Math.floor((colormap.length - 1) * 0.84)];
      return `rgb(${red}, ${green}, ${blue})`;
    }, [colormap, fftColor, waterfallThemeAffectsSpectrum]);
    const fillColor = useMemo(() => {
      if (renderFftColor.startsWith("#")) return `${renderFftColor}33`;
      if (renderFftColor.startsWith("rgb(")) {
        return renderFftColor.replace("rgb(", "rgba(").replace(")", ", 0.2)");
      }
      return renderFftColor;
    }, [renderFftColor]);

    // Use new hooks for state management
    const canvasState = useCanvasNodes(waterfallCanvasBindings);
    const spectrumPatternCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const {
      spectrumGpuCanvasNode,
      setSpectrumGpuCanvasNode,
      spectrumOverlayCanvasNode,
      setSpectrumOverlayCanvasNode: _setSpectrumOverlayCanvasNode,
      waterfallGpuCanvasNode,
      waterfallOverlayCanvasNode,
      setWaterfallGpuCanvasNode: _setWaterfallGpuCanvasNode,
      setWaterfallOverlayCanvasNode: _setWaterfallOverlayCanvasNode,
      spectrumGpuCanvasRef,
      spectrumOverlayCanvasRef,
      waterfallGpuCanvasRef,
      waterfallOverlayCanvasRef,
      spectrumContainerRef,
    } = canvasState;
    const zoomboxStateRef = useRef<{
      startX: number;
      startY: number;
      currentX: number;
      currentY: number;
    } | null>(null);

    const [statusCanvasWidth, setStatusCanvasWidth] = useState(0);
    useEffect(() => {
      const container = spectrumContainerRef.current;
      if (!container) return;

      const measureWidth = () => setStatusCanvasWidth(container.clientWidth);
      measureWidth();
      window.addEventListener("resize", measureWidth);
      const observer = new ResizeObserver(measureWidth);
      observer.observe(container);
      return () => {
        window.removeEventListener("resize", measureWidth);
        observer.disconnect();
      };
    }, [nodePreview, spectrumContainerRef]);

    // Canvas node refs are synchronized by useCanvasNodes.

    const lastRenderedPowerScaleRef = useRef<"dB" | "dBm" | null>(null);
    const lastIncomingFrameRef = useRef<LiveFrameData | null>(null);
    const lastRenderableFrameRef = useRef<LiveFrameData | null>(null);
    const blockingPlaceholderClearKindRef = useRef(0);
    const pendingSourcePresentationResetRef = useRef(false);
    const [hasRenderedSpectrumFrame, setHasRenderedSpectrumFrame] =
      useState(false);
    const nativeExtractorRef = useRef<{
      device: GPUDevice;
      extractor: NativeClassifier.NativeGpuExtractor;
    } | null>(null);
    const nativeTemporalRef = useRef(new NativeClassifier.TemporalClassifier());
    const nativeLastStartMsRef = useRef(0);
    const nativeRequestRef = useRef("");
    const nativeModelRef = useRef<NativeClassifier.NativeModel | null>(null);
    const [nativeModel, setNativeModel] =
      useState<NativeClassifier.NativeModel | null>(null);
    const [nativeShadowResult, setNativeShadowResult] =
      useState<NativeClassifier.NativeShadowResult | null>(null);
    const [nativeShadowError, setNativeShadowError] = useState("");
    const nativeCaptureRef = useRef(
      new NativeClassifier.NativeTrainingCaptureSession(),
    );
    const nativeCaptureEligibilityRef = useRef(false);
    const nativeCaptureSourceStatusCodeRef =
      useRef<NativeClassifier.NativeTrainingCaptureSourceStatusCode | null>(
        null,
      );
    const nativeCaptureIngressStateRef =
      useRef<NativeClassifier.NativeTrainingCaptureIngressState>({
        selectedSourceId: null,
        appliedStream: null,
        eligible: false,
      });
    const nativeCaptureIngressBoundaryRef = useRef<{
      sourceId: string;
      streamEpoch: number;
      optionsRevision: number;
      sequence: number;
      timestampMs: number;
      sampleRateHz: number;
      centerFrequencyHz: number;
      fftSize: number;
      window: NativeClassifier.FrameMetadata["window"];
    } | null>(null);
    const nativeCaptureLatestFrameRef = useRef<{
      sourceId: string;
      streamEpoch: number;
      optionsRevision: number;
      appliedOptions: Extract<
        import("@n-apt/consts/schemas/websocket").IqAppliedStreamOptions,
        { mode: "rx" }
      >;
      sequence: number;
      timestampMs: number;
      status: string;
      sampleRateHz: number;
      centerFrequencyHz: number;
      configuredFftSize: number;
      fftSize: number;
      validSamples: number;
      rawIqByteCount: number;
      window: NativeClassifier.FrameMetadata["window"];
    } | null>(null);
    const [nativeClassifierSidebarTarget, setNativeClassifierSidebarTarget] =
      useState<HTMLElement | null>(null);
    const [nativeLatestFrameFresh, setNativeLatestFrameFresh] = useState(false);
    const [nativeLatestFrameRevision, setNativeLatestFrameRevision] =
      useState(0);
    const [nativeCaptureUi, setNativeCaptureUi] = useState({
      active: false,
      frameCount: 0,
      status: "",
    });
    const [
      nativeCaptureTimestampDiagnostic,
      setNativeCaptureTimestampDiagnostic,
    ] =
      useState<NativeClassifier.NativeTrainingFrameTimestampDiagnostic | null>(
        null,
      );
    const [
      persistedNativeClassifierDownloads,
      setPersistedNativeClassifierDownloads,
    ] = useState<PersistedNativeClassifierDownload[]>(
      loadPersistedNativeClassifierDownloads,
    );
    const latestPersistedNativeClassifierDownload =
      persistedNativeClassifierDownloads[0] ?? null;
    useEffect(() => {
      if (!nativeCaptureUi.active) return;
      return registerActiveAcquisitionOperation(
        "native-classifier-capture",
        nativeCaptureSelectedId,
      );
    }, [nativeCaptureSelectedId, nativeCaptureUi.active]);
    const nativeCaptureDownloads = useMemo(
      () =>
        buildNativeClassifierDownloadLinks(
          latestPersistedNativeClassifierDownload,
          nativeClassifierSessionToken,
        ),
      [latestPersistedNativeClassifierDownload, nativeClassifierSessionToken],
    );
    const clearNativeCaptureExport = useCallback(() => {
      nativeCaptureRef.current.clear();
      setNativeCaptureTimestampDiagnostic(null);
      setPersistedNativeClassifierDownloads([]);
      persistNativeClassifierDownloads([]);
      setNativeCaptureUi({ active: false, frameCount: 0, status: "" });
    }, []);
    useEffect(() => {
      if (typeof document !== "undefined") {
        setNativeClassifierSidebarTarget(
          document.getElementById("native-classifier-sidebar-slot"),
        );
      }
    }, []);
    const nativeCaptureIdentity = nativeCaptureSource
      ? isRtlSdrDevice({
          deviceKind: nativeCaptureSource.kind,
          backend: nativeCaptureSource.kind,
          deviceName: nativeCaptureSource.name,
        })
      : false;
    const nativeCaptureEligibility: NativeClassifier.NativeTrainingCaptureEligibility =
      {
        selectedSourceId: nativeCaptureSelectedId,
        activeSourceId: nativeCaptureActiveId,
        expectedSourceId,
        sourceMode:
          nativeCaptureActiveMode === "live" &&
          nativeCaptureSourceMode === "live"
            ? "live"
            : "file",
        temporalResolution: displayTemporalResolution,
        sourceCapability: nativeCaptureSource?.capability ?? "",
        sourceIsMock:
          nativeCaptureSource?.is_mock === true ||
          nativeCaptureSource?.capability === "mock",
        sourceStatus: nativeCaptureSourceStatus,
        deviceConnected: nativeCaptureConnected && isDeviceConnected === true,
        isRtlSdr: nativeCaptureIdentity,
      };
    const nativeCaptureSourceStatusCode =
      NativeClassifier.nativeTrainingCaptureSourceStatusCode(
        nativeCaptureEligibility,
      );
    nativeCaptureSourceStatusCodeRef.current = nativeCaptureSourceStatusCode;
    const nativeLatest = nativeCaptureLatestFrameRef.current;
    const nativeClassifierActiveStreamId = nativeLatest
      ? `${nativeLatest.sourceId}:${nativeLatest.streamEpoch}`
      : null;
    const nativeLatestFrameIsStale =
      NativeClassifier.isNativeTrainingFrameStale(nativeLatest, Date.now());
    const nativeReadinessSettings =
      NativeClassifier.resolveNativeTrainingReadinessSettings(
        nativeAppliedStream?.options ?? null,
        {
          centerFrequencyHz: nativeCaptureSource?.sdr.settings.center_frequency,
          sampleRateHz: nativeCaptureSource?.sdr.settings.sample_rate,
          fftSize: nativeCaptureSource?.sdr.settings.fft_size ?? fftSize,
          window:
            nativeCaptureSource?.sdr.settings.fft_window ??
            fftWindow ??
            "Rectangular",
        },
      );
    const nativeCaptureReadinessExpectation: NativeClassifier.NativeTrainingReadinessExpectation =
      {
        selectedSourceId: nativeCaptureSelectedId,
        sourceSampleRateHz: nativeReadinessSettings.sampleRateHz,
        sourceCenterFrequencyHz: nativeReadinessSettings.centerFrequencyHz,
        sourceFftSize: nativeReadinessSettings.fftSize,
        sourceWindow: nativeReadinessSettings.window,
        appliedStream:
          nativeAppliedStream?.options.mode === "rx"
            ? {
                streamEpoch: nativeAppliedStream.streamEpoch,
                optionsRevision: nativeAppliedStream.optionsRevision,
                mode: "rx",
              }
            : null,
        nowTimestampMs: Date.now(),
      };
    const nativeLatestMismatchReasons =
      NativeClassifier.nativeTrainingFrameMismatchReasons(
        nativeLatest,
        nativeCaptureReadinessExpectation,
      );
    const nativeLatestMatchesSelection =
      !!nativeLatest && nativeLatestMismatchReasons.length === 0;
    const classifierQuality = evaluateCaptureQuality({
      profile: CLASSIFIER_TRAINING_QUALITY_PROFILE,
      selectedSourceId: nativeCaptureSelectedId,
      sourceMode:
        nativeCaptureActiveMode === "live" && nativeCaptureSourceMode === "live"
          ? "live"
          : "file",
      source: nativeCaptureSource
        ? {
            id: nativeCaptureSource.id,
            capability: nativeCaptureSource.capability,
            isMock:
              nativeCaptureSource.is_mock === true ||
              nativeCaptureSource.capability === "mock",
            connected: nativeCaptureConnected && isDeviceConnected === true,
            receiving: nativeCaptureSourceStatus === "receiving",
            paused: nativeCaptureSourceStatus === "paused",
            maxSampleRateHz:
              nativeCaptureSource.capabilities?.max_sample_rate ??
              nativeCaptureSource.sdr.max_sample_rate,
            minSampleRateHz:
              nativeCaptureSource.sdr.settings.min_receive_sample_rate ??
              undefined,
            fftSizes: nativeCaptureSource.capabilities?.fft?.sizes,
            maxFrameRateHz:
              nativeCaptureSource.capabilities?.fft?.max_frame_rate,
          }
        : null,
      requested: {
        sampleRateHz: nativeCaptureSource?.sdr.settings.sample_rate,
        fftSize: nativeCaptureSource?.sdr.settings.fft_size,
        frameRateHz: nativeCaptureSource?.sdr.settings.frame_rate,
        window: nativeCaptureSource?.sdr.settings.fft_window,
        temporalResolution: displayTemporalResolution,
      },
      configured: {
        sampleRateHz: nativeCaptureSource?.sdr.settings.sample_rate,
        fftSize: nativeCaptureSource?.sdr.settings.fft_size,
        frameRateHz: nativeCaptureSource?.sdr.settings.frame_rate,
        window: nativeCaptureSource?.sdr.settings.fft_window,
        temporalResolution: displayTemporalResolution,
      },
      frames: nativeLatest
        ? [
            {
              sourceId: nativeLatest.sourceId,
              streamEpoch: nativeLatest.streamEpoch,
              sequence: nativeLatest.sequence,
              timestampMs: nativeLatest.timestampMs,
              status: nativeLatest.status,
              sampleRateHz: nativeLatest.sampleRateHz,
              centerFrequencyHz: nativeLatest.centerFrequencyHz,
              fftSize: nativeLatest.fftSize,
              window: nativeLatest.window,
              acquiredSampleCount: nativeLatest.validSamples,
              rawIqByteCount: nativeLatest.rawIqByteCount,
            },
          ]
        : [],
      nowTimestampMs: Date.now(),
    });
    const nativeCaptureAvailable =
      NativeClassifier.canStartNativeTrainingCapture(
        nativeCaptureEligibility,
      ) &&
      classifierQuality.fit !== "unmet" &&
      nativeLatestFrameFresh &&
      nativeLatestMatchesSelection;
    const nativeShadowResultState: NativeClassifier.NativeShadowResultState =
      !nativeShadowResult
        ? "current"
        : !nativeLatestFrameFresh ||
            NativeClassifier.isNativeTrainingFrameStale(
              { timestampMs: nativeShadowResult.frameMetadata.timestampMs },
              Date.now(),
            )
          ? "stale"
          : !nativeLatestMatchesSelection
            ? "metadata-mismatch"
            : "current";
    nativeCaptureEligibilityRef.current =
      NativeClassifier.canStartNativeTrainingCapture(nativeCaptureEligibility);
    nativeCaptureIngressStateRef.current = {
      selectedSourceId: nativeCaptureSelectedId,
      appliedStream: nativeAppliedStream,
      eligible: nativeCaptureEligibilityRef.current,
      ineligibleReason: nativeCaptureSourceStatusCodeRef.current,
    };
    if (!nativeCaptureEligibilityRef.current)
      nativeCaptureIngressBoundaryRef.current = null;
    const nativeCaptureConfig =
      useMemo<NativeClassifier.NativeTrainingCaptureConfig | null>(() => {
        const applied = nativeLatest?.appliedOptions;
        const sampleRateHz = nativeLatest?.sampleRateHz;
        const centerFrequencyHz = nativeLatest?.centerFrequencyHz;
        const configuredFftSize = applied?.fftSize;
        const configuredFrameRateHz = applied?.frameRate ?? null;
        const window = NativeClassifier.normalizeNativeWindowKind(
          applied?.fftWindow,
        );
        const streamEpoch = NativeClassifier.resolveNativeTrainingEpoch(
          nativeLatest?.streamEpoch,
          nativeCaptureSource?.stream_epoch,
        );
        if (
          !nativeCaptureAvailable ||
          !nativeLatest ||
          !applied ||
          applied.mode !== "rx" ||
          !nativeCaptureSelectedId ||
          typeof streamEpoch !== "number" ||
          typeof sampleRateHz !== "number" ||
          typeof centerFrequencyHz !== "number" ||
          typeof configuredFftSize !== "number" ||
          !["rectangular", "hann", "hamming", "blackman", "nuttall"].includes(
            window,
          )
        )
          return null;
        return {
          sessionId: "",
          visualizerSessionKey,
          sourceId: nativeCaptureSelectedId,
          streamEpoch,
          optionsRevision: nativeLatest.optionsRevision,
          appliedOptions: { ...applied },
          sampleRateHz,
          centerFrequencyHz,
          configuredFrameRateHz,
          configuredFftSize,
          fftSize: nativeLatest.fftSize,
          window: window as NativeClassifier.FrameMetadata["window"],
          temporalResolution: "lossless",
        };
      }, [
        nativeCaptureSource,
        nativeAppliedStream,
        nativeCaptureAvailable,
        nativeCaptureSelectedId,
        nativeLatest,
        fftSize,
        fftWindow,
        fftFrameRate,
        visualizerSessionKey,
        nativeLatestFrameRevision,
      ]);
    const nativeCaptureBlockReason = !nativeCaptureEligibility.selectedSourceId
      ? "Select the active RTL-SDR source."
      : nativeCaptureSourceStatusCode
        ? nativeCaptureSourceStatusCode
        : nativeCaptureEligibility.selectedSourceId !==
              nativeCaptureEligibility.activeSourceId ||
            nativeCaptureEligibility.selectedSourceId !==
              nativeCaptureEligibility.expectedSourceId
          ? "The selected, active, and displayed source must match."
          : nativeCaptureEligibility.sourceMode !== "live" ||
              nativeCaptureEligibility.sourceCapability !== "rx" ||
              nativeCaptureEligibility.sourceIsMock ||
              nativeCaptureEligibility.sourceStatus !== "receiving" ||
              !nativeCaptureEligibility.deviceConnected ||
              !nativeCaptureEligibility.isRtlSdr
            ? "A connected RTL-SDR must be receiving live frames."
            : displayTemporalResolution !== "lossless"
              ? "Set Temporal Resolution to Lossless."
              : nativeLatest?.status === "held"
                ? "The latest I/Q payload is held from the previous acquisition; waiting for a newly acquired frame."
                : nativeLatestFrameIsStale
                  ? "The RTL-SDR still reports Receiving, but its latest I/Q frame is stale. Please check the connection and reconnect it if the stream has stopped; capture will be ready after fresh frames resume."
                  : classifierQuality.fit === "unmet"
                    ? classifierQuality.reasons.join(" ")
                    : !nativeLatestMatchesSelection
                      ? `Latest frame mismatch: ${nativeLatestMismatchReasons.join("; ")}`
                      : !nativeLatestFrameFresh
                        ? "Waiting for a fresh, complete I/Q frame."
                        : nativeCaptureConfig === null
                          ? "Waiting for complete acquisition metadata."
                          : "";
    const nativeCaptureConfigRef = useRef(nativeCaptureConfig);
    nativeCaptureConfigRef.current = nativeCaptureConfig;
    const stopNativeCapture = useCallback((reason: string) => {
      nativeCaptureRef.current.stop(reason);
      setNativeCaptureUi({
        active: false,
        frameCount: nativeCaptureRef.current.frameCount,
        status: reason,
      });
    }, []);
    const reportNativeCaptureStopped = useCallback(() => {
      const session = nativeCaptureRef.current;
      const stoppedCapture = session.snapshot();
      setNativeCaptureTimestampDiagnostic(
        stoppedCapture?.stopReason === "non-increasing-frame-timestamp"
          ? session.lastFrameTimestampDiagnostic
          : null,
      );
      const tune =
        stoppedCapture?.tuneEvents[stoppedCapture.tuneEvents.length - 1];
      const optionsEvent =
        stoppedCapture?.optionsAppliedEvents[
          stoppedCapture.optionsAppliedEvents.length - 1
        ];
      const status = tune
        ? `center-frequency-changed:${tune.fromCenterFrequencyHz}:${tune.toCenterFrequencyHz}`
        : optionsEvent
          ? `options-applied:${optionsEvent.changedFields.join(",")}:rev-${optionsEvent.fromRevision}-to-${optionsEvent.toRevision}:${optionsEvent.fromFrameSequence ?? "start"}:${optionsEvent.toFrameSequence}`
          : (stoppedCapture?.stopReason ?? "stopped");
      setNativeCaptureUi({
        active: false,
        frameCount: session.frameCount,
        status,
      });
    }, []);
    const toggleNativeCapture = useCallback(
      (annotations: NativeClassifier.NativeTrainingCaptureAnnotations) => {
        if (nativeCaptureRef.current.active) {
          stopNativeCapture("user-stopped");
          return;
        }
        const latest = nativeCaptureLatestFrameRef.current;
        const ingressBoundary = nativeCaptureIngressBoundaryRef.current;
        if (
          !nativeCaptureAvailable ||
          !nativeCaptureConfig ||
          !latest ||
          NativeClassifier.isNativeTrainingFrameStale(latest, Date.now()) ||
          latest.sourceId !== nativeCaptureSelectedId ||
          latest.status !== "receiving" ||
          !NativeClassifier.isCompleteNativeTrainingFrame(latest) ||
          !ingressBoundary ||
          ingressBoundary.sourceId !== nativeCaptureSelectedId ||
          ingressBoundary.streamEpoch !== nativeCaptureConfig.streamEpoch ||
          ingressBoundary.optionsRevision !==
            nativeCaptureConfig.optionsRevision ||
          ingressBoundary.sampleRateHz !== nativeCaptureConfig.sampleRateHz ||
          ingressBoundary.centerFrequencyHz !==
            nativeCaptureConfig.centerFrequencyHz ||
          ingressBoundary.fftSize !== nativeCaptureConfig.fftSize ||
          ingressBoundary.window !== nativeCaptureConfig.window ||
          Date.now() - ingressBoundary.timestampMs >
            NativeClassifier.NativeTrainingCaptureSession.STALE_AFTER_MS
        )
          return;
        const sessionId = createNativeCaptureSessionId();
        const started = nativeCaptureRef.current.start(
          { ...nativeCaptureConfig, sessionId },
          performance.now(),
          Date.now(),
          annotations,
          {
            sequence: ingressBoundary.sequence,
            timestampMs: ingressBoundary.timestampMs,
          },
        );
        if (started) {
          setNativeCaptureTimestampDiagnostic(null);
          setNativeCaptureUi({
            active: true,
            frameCount: 0,
            status: "Waiting for a new live frame.",
          });
        }
      },
      [
        nativeCaptureAvailable,
        nativeCaptureConfig,
        nativeCaptureSelectedId,
        nativeCaptureSource,
        stopNativeCapture,
      ],
    );
    const updateNativeCaptureAnnotations = useCallback(
      (annotations: NativeClassifier.NativeTrainingCaptureAnnotations) => {
        nativeCaptureRef.current.updateAnnotations(annotations, Date.now());
      },
      [],
    );
    useEffect(
      () =>
        NativeClassifier.subscribeNativeTrainingCaptureIngress({
          session: nativeCaptureRef.current,
          getState: () => nativeCaptureIngressStateRef.current,
          onFrameObserved: (rawFrame, state) => {
            const frame = rawFrame as Partial<LiveFrameData> | null;
            if (
              frame?.source_id === state.selectedSourceId &&
              frame.is_fresh === false
            ) {
              nativeCaptureIngressBoundaryRef.current = null;
              setNativeLatestFrameFresh(false);
              return;
            }
            const appliedStream = state.appliedStream;
            const options = appliedStream?.options;
            if (
              !state.eligible ||
              !state.selectedSourceId ||
              !frame ||
              frame.source_id !== state.selectedSourceId ||
              frame.frame_status !== "receiving" ||
              !appliedStream ||
              !options ||
              options.mode !== "rx" ||
              appliedStream.streamEpoch !== frame.stream_epoch ||
              appliedStream.optionsRevision !== frame.options_revision ||
              !Number.isInteger(frame.sequence) ||
              !Number.isFinite(frame.timestamp) ||
              !Number.isFinite(frame.sample_rate) ||
              !Number.isFinite(frame.center_frequency_hz) ||
              !(frame.iq_data instanceof Uint8Array) ||
              frame.iq_data.length < 2 ||
              frame.iq_data.length % 2 !== 0
            )
              return;
            const window = NativeClassifier.normalizeNativeWindowKind(
              options.fftWindow,
            );
            if (
              ![
                "rectangular",
                "hann",
                "hamming",
                "blackman",
                "nuttall",
              ].includes(window)
            )
              return;
            nativeCaptureIngressBoundaryRef.current = {
              sourceId: state.selectedSourceId,
              streamEpoch: appliedStream.streamEpoch,
              optionsRevision: appliedStream.optionsRevision,
              sequence: frame.sequence!,
              timestampMs: frame.timestamp!,
              sampleRateHz: frame.sample_rate!,
              centerFrequencyHz: frame.center_frequency_hz!,
              fftSize: options.fftSize,
              window,
            };
          },
          onStopped: reportNativeCaptureStopped,
        }),
      [reportNativeCaptureStopped],
    );
    const exportNativeCapture = useCallback(() => {
      void (async () => {
        const session = nativeCaptureRef.current;
        if (latestPersistedNativeClassifierDownload) return;
        const frameCount = session.frameCount;
        try {
          if (!nativeClassifierSessionToken)
            throw new Error(
              "Sign in before saving classifier captures to backend storage.",
            );
          const artifact =
            await NativeClassifier.exportNativeTrainingCaptureV6(session);
          const captureId = artifact.annotations.captureId;
          const uploadPart = async (
            part: "iq" | "annotations",
            filename: string,
            body: Blob,
          ) => {
            const query = new URLSearchParams({ filename });
            const response = await fetch(
              `/api/classifier/captures/${encodeURIComponent(captureId)}/${part}?${query.toString()}`,
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${nativeClassifierSessionToken}`,
                  "Content-Type":
                    part === "iq"
                      ? "application/octet-stream"
                      : "application/json",
                },
                body,
              },
            );
            if (!response.ok) {
              const detail = await response.text();
              throw new Error(
                detail || `Backend upload failed (${response.status})`,
              );
            }
            return (await response.json()) as NativeClassifierCaptureUploadResponse;
          };
          const iqUpload = await uploadPart(
            "iq",
            artifact.captureFileName,
            new Blob([artifact.captureBytes as BlobPart], {
              type: "application/octet-stream",
            }),
          );
          const annotationUpload = await uploadPart(
            "annotations",
            artifact.annotationFileName,
            new Blob([JSON.stringify(artifact.annotations, null, 2)], {
              type: "application/json",
            }),
          );
          if (
            iqUpload.captureId !== captureId ||
            annotationUpload.captureId !== captureId ||
            iqUpload.jobId !== annotationUpload.jobId
          ) {
            throw new Error(
              "Backend returned mismatched classifier capture identities.",
            );
          }
          const record: PersistedNativeClassifierDownload = {
            captureId,
            jobId: iqUpload.jobId,
            packageFileName: `n-apt-classifier-${captureId.slice(0, 12)}.zip`,
            timestamp: Math.max(iqUpload.timestamp, annotationUpload.timestamp),
          };
          setPersistedNativeClassifierDownloads((current) => {
            const next = [
              record,
              ...current.filter((item) => item.captureId !== captureId),
            ];
            persistNativeClassifierDownloads(next);
            return next;
          });
          setNativeCaptureUi({
            active: false,
            frameCount,
            status:
              "V6 I/Q and detached labels are saved on the backend. Download one Data Package ZIP after refresh.",
          });
        } catch (error: unknown) {
          setNativeCaptureUi({
            active: false,
            frameCount,
            status: `Export failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      })();
    }, [latestPersistedNativeClassifierDownload, nativeClassifierSessionToken]);
    useEffect(() => {
      const timer = setInterval(() => {
        const latest = nativeCaptureLatestFrameRef.current;
        const fresh = NativeClassifier.isNativeTrainingReadinessFrameUsable(
          latest,
          nativeCaptureSelectedId,
          Date.now(),
        );
        setNativeLatestFrameFresh((current) =>
          current === fresh ? current : fresh,
        );
        if (!nativeCaptureUi.active) return;
        const session = nativeCaptureRef.current;
        if (!session.active) {
          setNativeCaptureUi({
            active: false,
            frameCount: session.frameCount,
            status: session.snapshot()?.stopReason ?? "stopped",
          });
          return;
        }
        const healthStopReason =
          NativeClassifier.stopNativeTrainingCaptureForHealth(session, {
            eligible: nativeCaptureEligibilityRef.current,
            ineligibleReason: nativeCaptureSourceStatusCodeRef.current,
            latestFrameFresh: fresh,
            nowMs: performance.now(),
          });
        if (healthStopReason) {
          setNativeCaptureUi({
            active: false,
            frameCount: session.frameCount,
            status: healthStopReason,
          });
          return;
        }
        setNativeCaptureUi((state) => {
          if (
            state.frameCount === session.frameCount &&
            (session.frameCount === 0 || !state.status)
          )
            return state;
          return {
            ...state,
            frameCount: session.frameCount,
            status: session.frameCount > 0 ? "" : state.status,
          };
        });
      }, 250);
      return () => clearInterval(timer);
    }, [
      nativeCaptureUi.active,
      nativeCaptureConfig,
      nativeCaptureSelectedId,
      nativeCaptureSource,
      stopNativeCapture,
    ]);
    useEffect(
      () => () => {
        nativeCaptureRef.current.stop("canvas-unmounted");
        nativeExtractorRef.current?.extractor.dispose();
        nativeExtractorRef.current = null;
        nativeTemporalRef.current.reset();
      },
      [],
    );

    const [isTxSliderLocked, setIsTxSliderLocked] = useState(false);
    const [_fontLoadedTrigger, setFontLoadedTrigger] = useState(0);

    const powerLineDbRef = useRef<number | null>(null);
    const isPowerLineHeldRef = useRef(false);
    const txSliderRef = useRef<CanvasTxSliderState | null>(null);
    useLayoutEffect(() => {
      txSliderRef.current = effectiveTxSlider?.visible
        ? effectiveTxSlider
        : null;
    }, [effectiveTxSlider]);
    const [txSliderVisualRevision, setTxSliderVisualRevision] = useState(0);
    const setPowerLineDb = useCallback((nextPowerLineDb: number | null) => {
      const wasActive = powerLineDbRef.current !== null;
      const isActive = nextPowerLineDb !== null;
      if (Object.is(powerLineDbRef.current, nextPowerLineDb)) return;

      powerLineDbRef.current = nextPowerLineDb;
      if (nextPowerLineDb === null) {
        isPowerLineHeldRef.current = false;
      }
      if (wasActive !== isActive) {
        overlayDirtyRef.current.grid = true;
        overlayDirtyRef.current.markers = true;
      }
      forceRenderRef.current?.();
    }, []);

    const {
      waterfallBufferRef,
      waterfallDataWidthRef,
      getBufferFromPool,
      returnBufferToPool,
    } = useWaterfallBuffers();

    const waterfallCappedBufferRef = useRef<Float32Array | null>(null);

    // Track canvas dimensions for cache management
    const spectrumWidthRef = useRef<number>(0);
    const spectrumHeightRef = useRef<number>(0);
    const context2DCacheRef = useRef<WeakMap<
      HTMLCanvasElement,
      CanvasRenderingContext2D | null
    > | null>(null);
    if (!context2DCacheRef.current) {
      context2DCacheRef.current = new WeakMap();
    }
    const getCached2DContext = useCallback((canvas: HTMLCanvasElement) => {
      const cache = context2DCacheRef.current!;
      if (cache.has(canvas)) return cache.get(canvas) ?? null;
      const context = canvas.getContext("2d");
      cache.set(canvas, context);
      return context;
    }, []);

    const clearOverlayCanvas = useCallback(
      (canvas: HTMLCanvasElement | null) => {
        if (!canvas) return;
        const ctx = getCached2DContext(canvas);
        if (!ctx) return;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      },
      [getCached2DContext],
    );

    const drawLoadingPlaceholder = useCallback(
      (canvas: HTMLCanvasElement | null, fontOverride?: string) => {
        if (!canvas) return;
        const ctx = getCached2DContext(canvas);
        if (!ctx) return;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const dpr = getCanvasPixelRatio(
          window.devicePixelRatio || 1,
          canvasResolutionScale,
        );
        const logicalWidth = canvas.width / dpr;
        const logicalHeight = canvas.height / dpr;
        ctx.save();
        ctx.font = fontOverride ?? LOADING_PLACEHOLDER_FONT;
        ctx.fillStyle = LOADING_PLACEHOLDER_COLOR;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(
          LOADING_PLACEHOLDER_TEXT,
          logicalWidth / 2,
          logicalHeight / 2,
        );
        ctx.restore();
      },
      [canvasResolutionScale, getCached2DContext],
    );

    const lastWaterfallRowRef = useRef<Float32Array | null>(null);
    const pausedWaterfallRowRef = useRef<Float32Array | null>(null);
    const waterfallTextureSnapshotRef = useRef<Uint8Array | null>(null);
    const waterfallRowBytesRef = useRef<Uint8Array | null>(null);
    const waterfallTextureMetaRef = useRef<{
      width: number;
      height: number;
      writeRow: number;
    } | null>(null);
    const pendingWaterfallRestoreRef = useRef<PendingWaterfallRestore | null>(
      null,
    );
    const restoredWaterfallRef = useRef(false);
    const activeVisualizerSessionKeyRef = useRef(visualizerSessionKey);
    const restoredVisualizerSessionKeyRef = useRef<string | null>(null);
    const latestVisualizerMachineRef = useRef(visualizerMachine);
    const latestVisualizerSessionKeyRef = useRef(visualizerSessionKey);
    const lastVisualizerAutoPersistAtRef = useRef(0);
    const lastWebGpuStreamResetEpochRef = useRef(
      getInitialHandledWebGpuResetEpoch(webGpuStreamResetEpoch),
    );

    latestVisualizerMachineRef.current = visualizerMachine;
    latestVisualizerSessionKeyRef.current = visualizerSessionKey;

    // Simplified frame management
    const frameBufferRef = useRef<Float32Array[]>([]);
    const _maxFrameBufferSize = 1;
    const lastProcessedDataRef = useRef<any>(null);
    const invertedSpectrumBufferRef = useRef<Float32Array | null>(null);
    const hasPresentedSpectrumFrameRef = useRef(false);
    const lastPresentedSourceIdRef = useRef<string | null>(null);
    // Retain the identity of the frame that was frozen before a source reset.
    // The mutable presentation identity is cleared at the boundary, but the
    // paused marker still needs to explain which frame was on screen.
    const lastPausedFrameSourceIdRef = useRef<string | null>(null);
    const hasPresentedStandbySpectrumRef = useRef(false);
    const lastProcessedFrameSignatureRef = useRef<
      LiveFrameData | string | null
    >(null);
    const frequencyRangeRef = useRef<FrequencyRange>(frequencyRange);
    const centerFreqRef = useRef(centerFrequencyHz);
    useLayoutEffect(() => {
      centerFreqRef.current = centerFrequencyHz;
    }, [centerFrequencyHz]);
    const renderableFrequencyRange = useMemo(
      () =>
        resolveRenderableFrequencyRange({
          requestedRange: frequencyRange,
          centerFrequencyHz,
          hardwareSampleRateHz,
          deviceKind: deviceProfile?.kind,
          backend: deviceBackend,
          deviceName,
          isRtlSdr: deviceProfile?.is_rtl_sdr,
        }),
      [
        frequencyRange,
        centerFrequencyHz,
        hardwareSampleRateHz,
        deviceProfile?.kind,
        deviceProfile?.is_rtl_sdr,
        deviceBackend,
        deviceName,
      ],
    );

    const effectivePowerScale = powerScale ?? "dB";
    const _isHackrfDevice = deviceProfile?.kind === "hackrf_one";
    const isRtlSdr = isRtlSdrDevice({
      deviceKind: deviceProfile?.kind,
      backend: deviceBackend,
      deviceName,
      isRtlSdr: deviceProfile?.is_rtl_sdr,
    });
    // This arrives from the source-aware resolver in SpectrumRoute; do not
    // substitute a rendered channel span or a duplicate device constant here.
    const displayHardwareSampleRateHz = hardwareSampleRateHz ?? 0;
    const effectiveDbmOffsetDb = resolveEffectiveDbmOffsetDb({
      powerScale: effectivePowerScale,
      deviceKind: deviceProfile?.kind,
      backend: deviceBackend,
      deviceName,
      isTransmitting: isTransmittingGlobal,
      tunerGainDb,
      powerCalibration: deviceProfile?.power_calibration,
    });
    const baseDbMin = Number.isFinite(fftMin) ? (fftMin as number) : FFT_MIN_DB;
    const baseDbMax = Number.isFinite(fftMax) ? (fftMax as number) : FFT_MAX_DB;
    const effectiveFftSize = fftSize ?? 32768;
    const frontendFftSize = getFrontendFftSize(effectiveFftSize);
    const effectiveCanvasStatusRow = useMemo<LiveCanvasStatusRow | null>(() => {
      const txModeLabel = canTransmit && txSliderAllowed
        ? txModeDeviceName
          ? `${txModeDeviceName} > ${resolveTxSignalDisplayLabel(reduxTxSignal)}`
          : resolveTxSignalDisplayLabel(reduxTxSignal)
        : null;

      if (canvasStatusRow) {
        return {
          ...canvasStatusRow,
          ...(txModeLabel ? { txModeLabel } : {}),
        };
      }

      if (typeof hardwareSampleRateHz !== "number") return null;
      return {
        ...formatLiveCanvasStatusRow({
          sampleRateHz: displayHardwareSampleRateHz,
          fftSize: effectiveFftSize,
          fftWindow: fftWindow ?? "Rectangular",
          temporalResolution: displayTemporalResolution,
        }),
        ...(txModeLabel
          ? {
              bandwidthLabel: `${formatFrequency(
                reduxTxSampleRateHz ?? displayHardwareSampleRateHz,
                {
                  trimTrailingZeros: true,
                  precisionMHz: 4,
                  precisionKHz: 2,
                  precisionGHz: 3,
                },
              )} Bandwidth`,
              ifftSizeLabel: `IFFT Size: ${formatTxIfftSizeLabel(
                reduxTxIfftSize,
                effectiveFftSize,
              )}`,
            }
          : {}),
        ...(txModeLabel ? { txModeLabel } : {}),
      };
    }, [
      canTransmit,
      txSliderAllowed,
      canvasStatusRow,
      displayTemporalResolution,
      effectiveFftSize,
      fftWindow,
      displayHardwareSampleRateHz,
      reduxTxIfftSize,
      reduxTxSampleRateHz,
      reduxTxSignal,
      txModeDeviceName,
    ]);
    const [statusCarouselPage, setStatusCarouselPage] = useState(0);
    const [statusCarouselStopped, setStatusCarouselStopped] = useState(false);
    const hasStatusCarousel =
      !compact && !nodePreview && effectiveCanvasStatusRow !== null;
    const isStatusCarouselActive =
      hasStatusCarousel &&
      (statusCanvasWidth === 0 || statusCanvasWidth <= 600);
    const statusCarouselPageCount = effectiveCanvasStatusRow?.txModeLabel
      ? 3
      : 2;
    const activeStatusCarouselPage =
      statusCarouselPage % statusCarouselPageCount;

    useEffect(() => {
      if (!isStatusCarouselActive || statusCarouselStopped) return;

      const timer = window.setInterval(() => {
        setStatusCarouselPage(
          (page) =>
            (page % statusCarouselPageCount + 1) % statusCarouselPageCount,
        );
      }, 3_000);
      return () => window.clearInterval(timer);
    }, [
      isStatusCarouselActive,
      statusCarouselPageCount,
      statusCarouselStopped,
    ]);

    const advanceStatusCarousel = useCallback(() => {
      setStatusCarouselStopped(true);
      setStatusCarouselPage(
        (page) =>
          (page % statusCarouselPageCount + 1) % statusCarouselPageCount,
      );
    }, [statusCarouselPageCount]);

    const canvasStatusRowForRender = useMemo(() => {
      if (!effectiveCanvasStatusRow || !isStatusCarouselActive) {
        return effectiveCanvasStatusRow;
      }
      return {
        ...effectiveCanvasStatusRow,
        carouselPage: activeStatusCarouselPage,
      };
    }, [
      effectiveCanvasStatusRow,
      isStatusCarouselActive,
      activeStatusCarouselPage,
    ]);

    const validatedDbRange = useMemo(
      () => ensureValidDbRange(baseDbMin, baseDbMax, effectivePowerScale),
      [baseDbMin, baseDbMax, effectivePowerScale],
    );
    const vizDbMin = validatedDbRange.min;
    const vizDbMax = validatedDbRange.max;

    const applyDbLimits = useCallback(
      (minValue: number, maxValue: number) => {
        if (!onFftDbLimitsChange) return;
        const next = ensureValidDbRange(
          minValue,
          maxValue,
          effectivePowerScale,
        );
        onFftDbLimitsChange(next.min, next.max);
      },
      [onFftDbLimitsChange, effectivePowerScale],
    );

    // Effect: Synchronizes validated dB range back to parent when it changes.
    // Prevents infinite loops by only emitting when values actually differ from last emitted.
    useEffect(() => {
      if (!onFftDbLimitsChange) return;
      const normalized = { min: vizDbMin, max: vizDbMax };
      const lastEmitted = lastEmittedDbLimitsRef.current;
      const shouldEmit =
        baseDbMin !== normalized.min || baseDbMax !== normalized.max;

      if (
        shouldEmit &&
        (!lastEmitted ||
          lastEmitted.min !== normalized.min ||
          lastEmitted.max !== normalized.max)
      ) {
        lastEmittedDbLimitsRef.current = normalized;
        onFftDbLimitsChange(vizDbMin, vizDbMax);
      }
    }, [baseDbMin, baseDbMax, vizDbMin, vizDbMax, onFftDbLimitsChange]);

    const currentVizZoom = vizZoom ?? 1;

    const currentVisualRange = useMemo(() => {
      // Pause changes frame delivery only. Grid geometry always reads the one
      // global requested range; there is no resident/paused center to restore
      // on resume.
      const minFreq = frequencyRange?.min ?? 0;
      const maxFreq = frequencyRange?.max ?? 0;
      const fullSpan = maxFreq - minFreq;
      if (fullSpan <= 0) return { min: minFreq, max: maxFreq };

      const halfSpan = fullSpan / (2 * currentVizZoom);
      const centerFreq = (minFreq + maxFreq) / 2;
      const visualCenter = centerFreq + vizPanOffset;
      return {
        min: visualCenter - halfSpan,
        max: visualCenter + halfSpan,
      };
    }, [frequencyRange, currentVizZoom, vizPanOffset]);

    const clampedVizRangeRef = useRef<FrequencyRange>(currentVisualRange);
    useLayoutEffect(() => {
      clampedVizRangeRef.current = currentVisualRange;
    }, [currentVisualRange]);

    const waterfallHistoryFill = useAppSelector(
      (reduxState) => reduxState.settings.waterfallHistoryFill,
    );
    const smootherWaterfall = useAppSelector(
      (reduxState) => reduxState.settings.smootherWaterfall,
    );
    const wfSmoothEnabled = useAppSelector(
      (reduxState) => reduxState.spectrum.wfSmoothEnabled,
    );
    const hardwareSpectrumBounds = useAppSelector(
      (reduxState) => reduxState.demod.hardwareRange,
    );
    const allowNegativeFrequencies = useAppSelector(
      (reduxState) => reduxState.settings.mirrorIqBasebandBelowZero,
    );

    const spectrumOutputBufferRef = useRef<Float32Array | null>(null);
    const displayBinSubsetBufferRef = useRef<Float32Array | null>(null);
    const displayBinSubsetRef = useRef(displayBinSubset);
    displayBinSubsetRef.current = displayBinSubset;
    const dcRemovedSpectrumBufferRef = useRef<Float32Array | null>(null);
    const pendingFftSizeChangeRef = useRef(false);

    const vizZoomRef = useRef(currentVizZoom);
    const setVizZoom = useCallback(
      (val: number | ((prev: number) => number)) => {
        const newZoom =
          typeof val === "function" ? val(vizZoomRef.current) : val;
        if (onVizZoomChange) {
          onVizZoomChange(newZoom);
        }
      },
      [onVizZoomChange],
    );

    const vizZoomFloorRef = useRef(vizZoomFloor);
    const vizDbMaxRef = useRef(vizDbMax);
    const vizDbMinRef = useRef(vizDbMin);
    const vizPanOffsetRef = useRef(vizPanOffset);
    const onVizPanChangeRef = useRef(onVizPanChange);
    useLayoutEffect(() => {
      onVizPanChangeRef.current = onVizPanChange;
    }, [onVizPanChange]);

    /** True while mirror-mode pan is held in the ref ahead of the Redux write. */
    const mirrorPanPendingPublishRef = useRef(false);
    const mirrorPanLastPublishedRef = useRef(vizPanOffset);
    /**
     * Hardware ranges the gesture published ahead of Redux. Wheel/drag ticks
     * advance `frequencyRangeRef` synchronously while Redux echoes lag a
     * burst; without this the range effect below adopts a stale echo over
     * the live ref and the next tick publishes a backward window.
     */
    const gestureRangeEchoTrackerRef = useRef<GestureRangeEchoTracker | null>(
      null,
    );
    if (!gestureRangeEchoTrackerRef.current) {
      gestureRangeEchoTrackerRef.current = createGestureRangeEchoTracker();
    }
    const lastPaintedMirrorPanRef = useRef(vizPanOffset);
    const lastPaintedZoomRef = useRef(currentVizZoom);
    const vizPanScheduler = useMemo<DeviceOptionScheduler<number>>(
      () =>
        createVizPanScheduler((pan) => {
          mirrorPanLastPublishedRef.current = pan;
          // Publish the coalesced value to the parent exactly once. Calling the
          // local interaction handler here would submit back into this same
          // scheduler and recurse on the first wheel event. Keep the local ref
          // authoritative until the published prop is acknowledged below;
          // clearing pending here creates a render-sized stale-prop rewind.
          onVizPanChangeRef.current?.(pan);
        }),
      // onVizPanChangeRef is stable (updated in layout effect above)
      [],
    );

    // Cancel timers on cleanup, but keep the memoized scheduler reusable
    // across React Strict Mode's mount probe and callback refreshes.
    useEffect(() => () => vizPanScheduler.cancel(), [vizPanScheduler]);
    const previousPowerScaleRef = useRef(effectivePowerScale);
    const previousRemoveDcSpikeRef = useRef(removeDcSpike);
    const previousFftSizeRef = useRef(effectiveFftSize);
    const previousFftWindowRef = useRef(fftWindow);
    const previousTemporalResolutionRef = useRef(displayTemporalResolution);
    const lastEmittedDbLimitsRef = useRef<{ min: number; max: number } | null>(
      null,
    );
    useLayoutEffect(() => {
      vizZoomRef.current = currentVizZoom;
      vizZoomFloorRef.current = vizZoomFloor;
      vizDbMaxRef.current = vizDbMax;
      vizDbMinRef.current = vizDbMin;
      if (!mirrorPanPendingPublishRef.current) {
        vizPanOffsetRef.current = vizPanOffset;
      }
    }, [currentVizZoom, vizZoomFloor, vizDbMax, vizDbMin, vizPanOffset]);

    const isLoadingPlaceholder =
      !placeholderErrorReason &&
      !isStandby &&
      (explicitPlaceholderState?.kind === "loading" ||
        !hasRenderedSpectrumFrame);

    const canvasPlaceholderState =
      useMemo<CanvasPlaceholderState | null>(() => {
        if (isStandby && !explicitPlaceholderState) {
          return null;
        }
        // Placeholder authority lives in liveSourceLifecycle (via route props).
        // This canvas only renders the supplied state / error reason.
        if (explicitPlaceholderState) {
          return explicitPlaceholderState;
        }

        if (placeholderErrorReason) {
          return {
            kind: "error",
            sourceLabel: placeholderSourceLabel,
            reason: placeholderErrorReason,
          };
        }

        if (isPaused) {
          return {
            kind: "top-bar",
            kicker: "Paused",
            title: "",
            sourceLabel: placeholderSourceLabel,
          };
        }

        if (!deferLoadingPlaceholder && (isLoadingPlaceholder || awaitingDeviceData)) {
          return {
            kind: "loading",
            sourceLabel: placeholderSourceLabel,
            paneLabel: placeholderPaneLabel,
            message:
              typeof awaitingDeviceData === "string"
                ? awaitingDeviceData
                : undefined,
          };
        }

        return null;
      }, [
        isLoadingPlaceholder,
        deferLoadingPlaceholder,
        placeholderErrorReason,
        placeholderSourceLabel,
        placeholderPaneLabel,
        awaitingDeviceData,
        explicitPlaceholderState,
        isStandby,
        isPaused,
      ]);

    const demodFocusOverlay = useMemo(() => {
      return resolveDemodFocusOverlay({
        selectionMode,
        selectionRange,
        demodulationCenterFreqHz,
        demodulationRangeHz,
        bandwidthAlignment,
      });
    }, [
      selectionMode,
      selectionRange,
      demodulationCenterFreqHz,
      demodulationRangeHz,
      bandwidthAlignment,
    ]);

    const selectionOverlay = useMemo(() => {
      if (
        !selectionRange ||
        !Number.isFinite(selectionRange.min) ||
        !Number.isFinite(selectionRange.max) ||
        selectionRange.max <= selectionRange.min
      ) {
        return null;
      }

      return {
        minFrequencyHz: selectionRange.min,
        maxFrequencyHz: selectionRange.max,
      };
    }, [selectionRange]);

    const selectionTooltipText = useMemo(() => {
      if (!selectionRange) return null;
      if (
        !Number.isFinite(selectionRange.min) ||
        !Number.isFinite(selectionRange.max) ||
        selectionRange.max <= selectionRange.min
      ) {
        return null;
      }

      const startHz = selectionRange.min.toLocaleString(undefined, {
        maximumFractionDigits: 0,
      });
      const endHz = selectionRange.max.toLocaleString(undefined, {
        maximumFractionDigits: 0,
      });
      const spanHz = (selectionRange.max - selectionRange.min).toLocaleString(
        undefined,
        { maximumFractionDigits: 0 },
      );

      return {
        startHz,
        endHz,
        spanHz,
      };
    }, [selectionRange]);

    const nodePreviewSelectionBarLabels = useMemo(
      () => getNodePreviewSelectionBarLabels(selectionRange),
      [selectionRange],
    );
    const nodePreviewMiniVfoMetrics = useMemo(
      () =>
        getNodePreviewMiniVfoMetrics({
          displayRange: frequencyRange,
          selectionRange,
        }),
      [frequencyRange, selectionRange],
    );
    const txSliderVisualMetrics = useMemo(() => {
      const slider = effectiveTxSlider;
      if (
        !slider?.visible ||
        !Number.isFinite(slider.visibleMinHz) ||
        !Number.isFinite(slider.visibleMaxHz) ||
        slider.visibleMaxHz <= slider.visibleMinHz ||
        !Number.isFinite(slider.txCenterHz) ||
        !Number.isFinite(slider.txSampleRateHz)
      ) {
        return null;
      }

      const visualMin = currentVisualRange.min;
      const visualMax = currentVisualRange.max;
      const span = visualMax - visualMin;
      if (span <= 0) return null;

      const bandwidth = Math.max(1, slider.txSampleRateHz);
      const rawBandStart = slider.txCenterHz - bandwidth / 2;
      const rawBandEnd = slider.txCenterHz + bandwidth / 2;
      const center = (rawBandStart + rawBandEnd) / 2;
      const left = ((rawBandStart - visualMin) / span) * 100;
      const width = ((rawBandEnd - rawBandStart) / span) * 100;
      const centerLeft = ((center - visualMin) / span) * 100;
      const powerLabel =
        typeof slider.powerDbm === "number" && Number.isFinite(slider.powerDbm)
          ? `${slider.powerDbm.toFixed(0)} dBm`
          : null;

      let offScreenDirection: "left" | "right" | null = null;
      if (center < visualMin) offScreenDirection = "left";
      else if (center > visualMax) offScreenDirection = "right";

      const formatHz = (hz: number) => {
        if (!Number.isFinite(hz)) return "Unknown";
        const abs = Math.abs(hz);
        if (abs >= 1_000_000) return `${(hz / 1_000_000).toFixed(3)} MHz`;
        if (abs >= 1_000) return `${(hz / 1_000).toFixed(0)} kHz`;
        return `${Math.round(hz)} Hz`;
      };

      return {
        left: Math.max(0, Math.min(100, left)),
        width: Math.max(0, Math.min(100, width)),
        centerLeft: Math.max(0, Math.min(100, centerLeft)),
        signalLabel: slider.signalLabel ?? "TX",
        powerLabel,
        isOffScreen: offScreenDirection !== null,
        offScreenDirection,
        centerHzFormatted: `○ ${formatHz(center)}`,
        bandwidthFormatted: `| ${formatHz(bandwidth)} |`,
      };
    }, [effectiveTxSlider, currentVisualRange, txSliderVisualRevision]);
    const txSliderDisplayLabel = useMemo(() => {
      if (!txSliderVisualMetrics) return null;
      return txModeDeviceName
        ? `${txModeDeviceName} > ${txSliderVisualMetrics.signalLabel || "Unknown"}`
        : txSliderVisualMetrics.signalLabel || "Unknown";
    }, [txModeDeviceName, txSliderVisualMetrics]);

    const handleOffscreenIndicatorClick = useCallback(
      (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        const slider = effectiveTxSlider;
        if (!slider || !frequencyRange) return;

        const span = frequencyRange.max - frequencyRange.min;
        const visualCenter =
          (currentVisualRange.min + currentVisualRange.max) / 2;
        onVizPanChange?.(slider.txCenterHz - visualCenter);
        if (onFrequencyRangeChange && Number.isFinite(span) && span > 0) {
          const center = Math.max(0, slider.txCenterHz);
          let nextMin = center - span / 2;
          let nextMax = center + span / 2;
          if (nextMin < 0) {
            nextMax -= nextMin;
            nextMin = 0;
          }
          onFrequencyRangeChange({ min: nextMin, max: nextMax });
          onVizPanChange?.(0);
          return;
        }
      },
      [
        effectiveTxSlider,
        frequencyRange,
        currentVisualRange,
        onFrequencyRangeChange,
        onVizPanChange,
      ],
    );

    const zoomProcessorRef = useRef<ReturnType<
      typeof createFFTZoomProcessor
    > | null>(null);
    if (!zoomProcessorRef.current) {
      zoomProcessorRef.current = createFFTZoomProcessor(FFT_MIN_DB);
    }
    const getZoomedData = zoomProcessorRef.current.process;

    // Ref to track snapshot grid preference (for 2D shadow renders)
    const snapshotGridPreferenceRef = useRef(true);

    // Effect: Sync snapshotGridPreference prop to ref for access in callbacks without dependency churn
    useEffect(() => {
      snapshotGridPreferenceRef.current = snapshotGridPreference;
    }, [snapshotGridPreference]);
    const waveformFloatRef = useRef<Float32Array | null>(null);
    const renderWaveformRef = useRef<Float32Array | null>(null);
    const pausedSnapshotRef = useRef<PausedFrameSnapshot | null>(null);
    // Hold the frozen frame across the pause/standby -> live edge until a live
    // frame paints. This is a latch, not a timer: it opens only when a frozen
    // waveform actually exists and closes on a source/epoch change or the first
    // new frame, so it cannot race the placeholder delay.
    const previousRetainsFramePresentationRef = useRef(
      retainsFramePresentation,
    );
    useLayoutEffect(() => {
      const wasRetaining = previousRetainsFramePresentationRef.current;
      previousRetainsFramePresentationRef.current = retainsFramePresentation;
      if (wasRetaining && !retainsFramePresentation) {
        resumeRetentionRef.current = !!(
          renderWaveformRef.current && renderWaveformRef.current.length > 0
        );
        return;
      }
      if (retainsFramePresentation) {
        resumeRetentionRef.current = false;
      }
    }, [retainsFramePresentation]);
    // True when the canvas holds a frozen frame it must keep across transient
    // device churn on the same source. Recomputed at call time so it always
    // reflects the current refs.
    const shouldPreserveRetainedPaused = useCallback(() => {
      const presentedSourceId = lastPresentedSourceIdRef.current;
      return shouldPreserveRetainedPausedPresentation({
        retainsFramePresentation,
        hasRetainedWaveform: !!(
          renderWaveformRef.current && renderWaveformRef.current.length > 0
        ),
        sameSource:
          presentedSourceId === null ||
          expectedSourceId === null ||
          presentedSourceId === expectedSourceId,
      });
    }, [expectedSourceId, retainsFramePresentation]);
    const fullChannelWaveformRef = useRef<Float32Array | null>(null);
    const fullChannelRangeRef = useRef<FrequencyRange | null>(null);
    const waterfallDimsRef = useRef<{ width: number; height: number } | null>(
      null,
    );
    const waterfallGpuDimsRef = useRef<{
      width: number;
      height: number;
    } | null>(null);

    // Simplified WebGPU references
    const resampleComputePipelineRef = useRef<GPUComputePipeline | null>(null);
    const resampleParamsBufferRef = useRef<GPUBuffer | null>(null);
    const gpuBufferPoolRef = useRef<GPUBuffer[]>([]);

    const {
      webgpuEnabled,
      isInitializingWebGPU,
      webgpuDeviceRef,
      webgpuFormatRef,
      gridOverlayRendererRef,
      markersOverlayRendererRef,
      spikesOverlayRendererRef,
      overlayDirtyRef,
    } = useWebGPULifecycle({
      spectrumGpuCanvasRef,
      waterfallGpuCanvasRef,
      resampleWgsl: RESAMPLE_WGSL,
      resampleComputePipelineRef,
      resampleParamsBufferRef,
      gpuBufferPoolRef,
    });

    // Trigger redraw once fonts are fully loaded to prevent serif font fallback glitch in Safari
    useEffect(() => {
      if (typeof document !== "undefined" && document.fonts) {
        document.fonts.ready.then(() => {
          if (overlayDirtyRef.current) {
            overlayDirtyRef.current.grid = true;
            overlayDirtyRef.current.markers = true;
          }
          setFontLoadedTrigger((prev) => prev + 1);
          forceRenderRef.current?.();
        });
      }
    }, [overlayDirtyRef]);

    // The spectrum trace uploads its resources on every draw, but the grid and
    // markers are composited from cached overlay textures whose source canvases
    // a browser may reclaim while the tab is hidden. The overlay signature cache
    // then sees no input change and never rewrites them, leaving the trace
    // painted over a missing graph. Re-arm the overlays on the way back.
    useEffect(() => {
      if (typeof document === "undefined") return;
      const repaintOverlays = () => {
        if (document.visibilityState !== "visible") return;
        if (overlayDirtyRef.current) {
          overlayDirtyRef.current.grid = true;
          overlayDirtyRef.current.markers = true;
        }
        forceRenderRef.current?.();
      };
      document.addEventListener("visibilitychange", repaintOverlays);
      // Window occlusion can keep visibilityState "visible" when focus moves to
      // another window, so cover that path too. One repaint per focus is cheap.
      window.addEventListener("focus", repaintOverlays);
      return () => {
        document.removeEventListener("visibilitychange", repaintOverlays);
        window.removeEventListener("focus", repaintOverlays);
      };
    }, [overlayDirtyRef]);

    const spectrumWebgpuEnabled = webgpuEnabled;
    const activeScaleDbMin = vizDbMin;
    const activeScaleDbMax = vizDbMax;

    const clearSpectrumBackbuffer = useCallback(() => {
      const device = webgpuDeviceRef?.current ?? null;
      const format = webgpuFormatRef?.current ?? null;

      if (device && format) {
        const canvases = [
          spectrumGpuCanvasRef.current,
          waterfallGpuCanvasRef.current,
        ];
        flushWebGpuPresentationMultiple({
          canvases,
          device,
          format,
        });
      } else {
        flushWebGpuPresentation({
          canvas: spectrumGpuCanvasRef.current,
          device,
          format,
        });
        flushWebGpuPresentation({
          canvas: waterfallGpuCanvasRef.current,
          device,
          format,
        });
      }
      clearOverlayCanvas(spectrumOverlayCanvasRef.current);
      clearOverlayCanvas(spectrumPatternCanvasRef.current);
      clearOverlayCanvas(waterfallOverlayCanvasRef.current);
    }, [
      spectrumGpuCanvasRef,
      spectrumOverlayCanvasRef,
      waterfallGpuCanvasRef,
      waterfallOverlayCanvasRef,
      webgpuDeviceRef,
      webgpuFormatRef,
    ]);

    // Temporal frames ring buffer refs
    const spectrumHistoryKeyRef = useRef<string | null>(null);
    const temporalFramePoolRef = useRef<Float32Array[]>([]);
    const temporalWriteIndexRef = useRef(0);
    const temporalActiveCountRef = useRef(0);
    const activeTemporalFramesRef = useRef<Float32Array[]>([]);
    const hasTxSpectrumRevisionRef = useRef(false);
    const lastTxCenterFrequencyHzRef = useRef<number | null>(null);
    const lastTxSampleRateHzRef = useRef<number | null>(null);
    const lastTxSignalRef = useRef<string | null>(null);
    const lastTxPowerMilliDbmRef = useRef<number | null>(null);

    const resetTemporalAveragingState = useCallback(() => {
      resetWebGpuStreamTemporalHistory(
        temporalFramePoolRef.current,
        activeTemporalFramesRef.current,
      );
      temporalWriteIndexRef.current = 0;
      temporalActiveCountRef.current = 0;
    }, []);

    const invalidateSpectrumProcessingCaches = useCallback(() => {
      lastProcessedDataRef.current = null;
      lastProcessedFrameSignatureRef.current = null;
      lastRenderedPowerScaleRef.current = null;
      pendingFftSizeChangeRef.current = true;
      spectrumOutputBufferRef.current = null;
      resetTemporalAveragingState();
    }, [resetTemporalAveragingState]);

    useEffect(() => {
      const centerFrequencyHz =
        typeof reduxTxCenterFrequencyHz === "number" &&
        Number.isFinite(reduxTxCenterFrequencyHz)
          ? Math.round(reduxTxCenterFrequencyHz)
          : null;
      const sampleRateHz =
        typeof reduxTxSampleRateHz === "number" &&
        Number.isFinite(reduxTxSampleRateHz)
          ? Math.round(reduxTxSampleRateHz)
          : null;
      const signal = reduxTxSignal ?? null;
      const powerMilliDbm =
        typeof reduxTxPowerDbm === "number" && Number.isFinite(reduxTxPowerDbm)
          ? Math.round(reduxTxPowerDbm * 1000)
          : null;

      if (!hasTxSpectrumRevisionRef.current) {
        hasTxSpectrumRevisionRef.current = true;
        lastTxCenterFrequencyHzRef.current = centerFrequencyHz;
        lastTxSampleRateHzRef.current = sampleRateHz;
        lastTxSignalRef.current = signal;
        lastTxPowerMilliDbmRef.current = powerMilliDbm;
        return;
      } else if (
        lastTxCenterFrequencyHzRef.current === centerFrequencyHz &&
        lastTxSampleRateHzRef.current === sampleRateHz &&
        lastTxSignalRef.current === signal &&
        lastTxPowerMilliDbmRef.current === powerMilliDbm
      ) {
        return;
      }
      lastTxCenterFrequencyHzRef.current = centerFrequencyHz;
      lastTxSampleRateHzRef.current = sampleRateHz;
      lastTxSignalRef.current = signal;
      lastTxPowerMilliDbmRef.current = powerMilliDbm;
      invalidateSpectrumProcessingCaches();
      fullChannelWaveformRef.current = null;
      fullChannelRangeRef.current = null;
      overlayDirtyRef.current.grid = true;
      overlayDirtyRef.current.markers = true;
      forceRenderRef.current?.();
    }, [
      invalidateSpectrumProcessingCaches,
      reduxTxCenterFrequencyHz,
      reduxTxSampleRateHz,
      reduxTxSignal,
      reduxTxPowerDbm,
    ]);

    // Refs for volatile rendering parameters to stabilize callbacks
    const fftColorRef = useRef(renderFftColor);
    const fillColorRef = useRef(fillColor);
    const colormapRef = useRef(colormap);
    const waterfallThemeRef = useRef(waterfallTheme);
    const waterfallBackgroundColorRef = useRef(waterfallBackgroundColor);
    const wfSmoothEnabledRef = useRef(wfSmoothEnabled);
    const effectivePowerScaleRef = useRef(effectivePowerScale);
    const activeScaleDbMinRef = useRef(activeScaleDbMin);
    const activeScaleDbMaxRef = useRef(activeScaleDbMax);
    const showSpikeOverlayRef = useRef(showSpikeOverlay);
    const stableSpikeFloorDbmRef = useRef<number | null>(null);
    const stableSpikeClassifierRef = useRef<{
      confidence: number;
      suspensionBridgeScore: number;
      unimodalBridgeScore: number;
      partialBridgeScore: number;
      apexProminenceScore: number;
      shoulderSymmetryScore: number;
      coalescingScore: number;
      uDipScore: number;
      floorRelativePowerScore: number;
      sincPenaltyScore: number;
      captureQualityScore: number;
      envelopeFitScore: number;
      envelopeResidualScore: number;
      tuningPersistence: number;
      tuningPersistenceArmed: boolean;
      tuningPersistenceMissingFrames: number;
      spacingScore: number;
      spacingHz: number | null;
      spacingToleranceHz: number | null;
      spacingSupport: number;
      spacingMissingFrames: number;
      spacingPendingHz: number | null;
      spacingPendingFrames: number;
      spacingStableFrames: number;
      spacingCenterFrequencyHz: number | null;
      floorStabilityScore: number | null;
      floorStabilityFrames: number;
      spikeValleyFillScore: number | null;
      interferenceScore: number | null;
      interferenceEvidenceFrames: number;
      interferenceMissingFrames: number;
      spikePresenceHistory: number[][];
      spikePresenceScore: number;
    } | null>(null);
    const stableSpikeDecisionRef = useRef(false);
    const floorLinePercent = useMemo(() => {
      if (!showSpikeOverlay || !gpuSpikeAnalysis) return null;
      const span = Math.max(
        1,
        activeScaleDbMaxRef.current - activeScaleDbMinRef.current,
      );
      const ratio =
        (gpuSpikeAnalysis.floorDbm - activeScaleDbMinRef.current) / span;
      if (!Number.isFinite(ratio)) return null;
      return Math.max(0, Math.min(100, 100 - ratio * 100));
    }, [gpuSpikeAnalysis, showSpikeOverlay]);
    const awaitingDeviceDataRef = useRef(awaitingDeviceData);
    const demodFocusOverlayRef = useRef(demodFocusOverlay);
    const selectionOverlayRef = useRef(selectionOverlay);
    const nodePreviewRef = useRef(nodePreview);

    const liveDragSelectionRef = useRef<FrequencyRange | null>(null);
    const tooltipSpanRef = useRef<HTMLSpanElement | null>(null);

    useEffect(() => {
      fftColorRef.current = renderFftColor;
      fillColorRef.current = fillColor;
      colormapRef.current = colormap;
      waterfallThemeRef.current = waterfallTheme;
      waterfallBackgroundColorRef.current = waterfallBackgroundColor;
      wfSmoothEnabledRef.current = wfSmoothEnabled;
      effectivePowerScaleRef.current = effectivePowerScale;
      activeScaleDbMinRef.current = activeScaleDbMin;
      activeScaleDbMaxRef.current = activeScaleDbMax;
      showSpikeOverlayRef.current = showSpikeOverlay;
      awaitingDeviceDataRef.current = awaitingDeviceData;
      demodFocusOverlayRef.current = demodFocusOverlay;
      selectionOverlayRef.current = selectionOverlay;
      nodePreviewRef.current = nodePreview;
    }, [
      renderFftColor,
      fillColor,
      colormap,
      waterfallTheme,
      waterfallBackgroundColor,
      wfSmoothEnabled,
      effectivePowerScale,
      activeScaleDbMin,
      activeScaleDbMax,
      showSpikeOverlay,
      awaitingDeviceData,
      demodFocusOverlay,
      selectionOverlay,
      nodePreview,
    ]);

    useEffect(() => {
      overlayDirtyRef.current.grid = true;
      overlayDirtyRef.current.markers = true;
      forceRenderRef.current?.();
    }, [resolvedThemeMode, renderFftColor, waterfallTheme]);

    const forceRenderRef = useRef<((reprocessFrame?: boolean) => void) | null>(
      null,
    );
    const interactionRenderRef = useRef<
      ((reprocessFrame?: boolean) => void) | null
    >(null);

    useEffect(() => {
      if (!isStatusCarouselActive) return;
      overlayDirtyRef.current.markers = true;
      forceRenderRef.current?.(false);
    }, [canvasStatusRowForRender, isStatusCarouselActive]);

    // Pointer/wheel updates repaint through the existing animation RAF. This
    // keeps paused interactions immediate without cancelling the live loop
    // and submitting a duplicate GPU frame during the same display tick.
    const scheduleInteractionRepaint = useCallback(() => {
      if (interactionRenderRef.current) {
        interactionRenderRef.current(false);
      } else {
        forceRenderRef.current?.(false);
      }
    }, []);

    useEffect(() => {
      overlayDirtyRef.current.markers = true;
      forceRenderRef.current?.();
    }, [
      effectiveTxSlider,
      spectrumOverlayCanvasNode,
      overlayDirtyRef,
      isInitializingWebGPU,
      webgpuEnabled,
    ]);

    const _handleSpikeCount = useCallback(
      (count: number) => {
        dispatch(setGpuSpikeCount(count));
      },
      [dispatch],
    );

    const flushMirrorPanToRedux = useCallback(() => {
      vizPanScheduler.flush();
    }, [vizPanScheduler]);

    const onHardwareRangeReanchor = useCallback(
      (range: FrequencyRange) => {
        frequencyRangeRef.current = range;
        // Record the gesture publish so the range effect can tell a lagging
        // echo of our own burst apart from a genuine external tune.
        gestureRangeEchoTrackerRef.current?.record(range);
        overlayDirtyRef.current.grid = true;
        overlayDirtyRef.current.markers = true;
      },
      [overlayDirtyRef],
    );

    const publishVizPanReanchor = useCallback(
      (pan: number) => {
        // A hardware re-anchor is an atomic range + pan operation. Flush any
        // queued gesture pan BEFORE re-anchoring: cancel() would drop the
        // in-flight motion, so the first publish after the retune would be the
        // re-anchor's hold-pan, briefly reversing the display ("initial scroll
        // goes opposite, stop + continue flips direction"). Flushing preserves
        // the accumulated gesture motion, then the re-anchor keeps the viewport
        // fixed while the acquisition moves.
        vizPanScheduler.flush();
        vizPanOffsetRef.current = pan;
        overlayDirtyRef.current.grid = true;
        overlayDirtyRef.current.markers = true;
        scheduleInteractionRepaint();
        mirrorPanPendingPublishRef.current = true;
        mirrorPanLastPublishedRef.current = pan;
        onVizPanChangeRef.current?.(pan);
      },
      [overlayDirtyRef, scheduleInteractionRepaint, vizPanScheduler],
    );

    const handleVizPanChange = useCallback(
      (pan: number) => {
        // Commit the ref immediately and schedule at most one render per
        // animation frame. Waiting for the next server frame makes mirrored
        // pan feel frozen; rendering once per native wheel event starves it.
        vizPanOffsetRef.current = pan;
        overlayDirtyRef.current.grid = true;
        overlayDirtyRef.current.markers = true;
        scheduleInteractionRepaint();
        // Keep the ref ahead of Redux so live FFT frames cannot rewind the
        // gesture. Publish the subscriber-local snapshot at the shared 20 Hz
        // cadence; the scheduler also flushes wheel inactivity and pointerup.
        mirrorPanPendingPublishRef.current = true;
        vizPanScheduler.submit(pan, "gesture");
        // The scheduler skips unchanged values; clear the pending guard here so
        // a stale Redux pan cannot fight the gesture on the next render.
        if (pan === mirrorPanLastPublishedRef.current) {
          mirrorPanPendingPublishRef.current = false;
        }
      },
      [scheduleInteractionRepaint, vizPanScheduler],
    );

    // Grab-pan ends on pointerup — clear the pending-ref guard so
    // sidebar / Redux consumers stay in lockstep with the gesture.
    useEffect(() => {
      const flush = () => flushMirrorPanToRedux();
      window.addEventListener("pointerup", flush);
      window.addEventListener("pointercancel", flush);
      return () => {
        window.removeEventListener("pointerup", flush);
        window.removeEventListener("pointercancel", flush);
      };
    }, [flushMirrorPanToRedux]);

    // Channel tunes / slider writes must win over an in-flight pan.
    // Echoes of our own publish match lastPublished and are ignored.
    useEffect(() => {
      const sync = resolveMirrorPanPropSync({
        pendingPublish: mirrorPanPendingPublishRef.current,
        incomingPan: vizPanOffset,
        lastPublishedPan: mirrorPanLastPublishedRef.current,
        livePan: vizPanOffsetRef.current,
      });
      if (sync.clearPendingPublish) {
        mirrorPanPendingPublishRef.current = false;
      }
      if (!sync.applyIncomingPan) return;
      mirrorPanLastPublishedRef.current = vizPanOffset;
      vizPanOffsetRef.current = vizPanOffset;
    }, [vizPanOffset]);

    // Effect: When center frequency changes, only mark markers overlay for redraw
    // (grid lines stay at same positions, but frequency labels shift)
    useEffect(() => {
      overlayDirtyRef.current.markers = true;
      centerFreqRef.current = centerFrequencyHz;
    }, [centerFrequencyHz, overlayDirtyRef]);

    // Effect: When device connection state changes, redraw markers overlay
    // to show/hide red limit lines indicating hardware boundaries
    useEffect(() => {
      overlayDirtyRef.current.markers = true;
      if (!isDeviceConnected) {
        // A paused/standby canvas holds the only copy of its frozen frame: the
        // backend publishes nothing while paused, so a transient disconnect
        // must not discard the presentation that the repaint depends on.
        const preserveRetainedPaused = shouldPreserveRetainedPaused();
        lastIncomingFrameRef.current = null;
        if (!preserveRetainedPaused) {
          lastProcessedDataRef.current = null;
          lastProcessedFrameSignatureRef.current = null;
          renderWaveformRef.current = null;
          waveformFloatRef.current = null;
          fullChannelWaveformRef.current = null;
          fullChannelRangeRef.current = null;
          frameBufferRef.current = [];
        }
        forceRenderRef.current?.();
      }
    }, [isDeviceConnected, shouldPreserveRetainedPaused]);

    useEffect(() => {
      overlayDirtyRef.current.markers = true;
    }, [demodFocusOverlay, overlayDirtyRef]);

    // Effect: When Tx center frequency or sample rate changes, mark markers overlay as dirty
    // and redraw the canvas (especially useful if the visualization is paused)
    useEffect(() => {
      overlayDirtyRef.current.markers = true;
      forceRenderRef.current?.();
    }, [reduxTxCenterFrequencyHz, reduxTxSampleRateHz, overlayDirtyRef]);

    // Effect: Recording state or sample rate changes trigger grid redraw
    // to update the recording indicator visual elements
    useEffect(() => {
      overlayDirtyRef.current.grid = true;
    }, [isIqRecordingActive, hardwareSampleRateHz]);

    const _hasRealWaveform = !!(
      waveformFloatRef.current && waveformFloatRef.current.length > 0
    );
    useEffect(() => {
      if (awaitingDeviceData || placeholderErrorReason) {
        // Never drop the retained paused presentation for transient device
        // churn: the paused repaint is the only thing that can restore it.
        if (!shouldPreserveRetainedPaused()) {
          setHasRenderedSpectrumFrame(false);
          notifyRenderableFrame(false);
        }
      }
    }, [
      awaitingDeviceData,
      notifyRenderableFrame,
      placeholderErrorReason,
      shouldPreserveRetainedPaused,
    ]);

    useLayoutEffect(() => {
      // Loading / standby chrome must cover the last painted graph — never wipe
      // WebGPU for those. Clearing on Loading flashed black between handoff
      // and the Mock Tx standby preview paint.
      if (
        !placeholderErrorReason &&
        !shouldClearWebGpuForPlaceholder(explicitPlaceholderState?.kind)
      ) {
        return;
      }

      // Error / disconnected chrome is transient device churn. A paused canvas
      // must keep its frozen frame so the paused repaint can restore it once the
      // device returns; only a real source boundary may clear the CPU copy.
      if (!shouldPreserveRetainedPaused()) {
        setHasRenderedSpectrumFrame(false);
        notifyRenderableFrame(false);
        lastProcessedDataRef.current = null;
        lastProcessedFrameSignatureRef.current = null;
        hasPresentedSpectrumFrameRef.current = false;
        lastPresentedSourceIdRef.current = null;
        hasPresentedStandbySpectrumRef.current = false;
        frameBufferRef.current = [];
        renderWaveformRef.current = null;
        waveformFloatRef.current = null;
        fullChannelWaveformRef.current = null;
        fullChannelRangeRef.current = null;
        resetTemporalAveragingState();
      }
      clearSpectrumBackbuffer();
    }, [
      clearSpectrumBackbuffer,
      explicitPlaceholderState,
      isInitializingWebGPU,
      notifyRenderableFrame,
      placeholderErrorReason,
      resetTemporalAveragingState,
      shouldPreserveRetainedPaused,
      webGpuStreamResetEpoch,
    ]);

    useEffect(() => {
      onCanvasLoadingChange?.(isLoadingPlaceholder);
    }, [isLoadingPlaceholder, onCanvasLoadingChange]);

    useSpectrumInteraction({
      disabled:
        selectionDisabled || interactionDisabled || isLoadingPlaceholder,
      selectionMode,
      spectrumGpuCanvasRef,
      spectrumGpuCanvasNode,
      spectrumContainerRef,
      zoomboxStateRef,
      frequencyRangeRef,
      spectrumWebgpuEnabled,
      activeSignalArea: _activeSignalArea,
      signalAreaBounds,
      hardwareSpectrumBounds,
      allowNegativeFrequencies,
      isPaused,
      onFrequencyRangeChange,
      selectionRange,
      onSelectionChange,
      fullPlotSelection: nodePreview,
      selectionEdgePanMode,
      rangeSelectionInteraction,
      vizZoomRef,
      vizZoomFloorRef,
      maxVizZoom,
      vizPanOffsetRef,
      clampedVizRangeRef,
      onVizPanChange: handleVizPanChange,
      onVizZoomPanChange,
      onVizPanReanchor: publishVizPanReanchor,
      onHardwareRangeReanchor,
      vizDbMinRef,
      vizDbMaxRef,
      onFftDbLimitsChange: applyDbLimits,
      onVizZoomChange: setVizZoom,
      onVizZoomFloorChange,
      onVizZoomFloorPanChange,
      autoZoomStabilityRef,
      renderWaveformRef,
      maxBandwidthHz,
      liveDragSelectionRef,
      onDragRepaint: useCallback(() => {
        overlayDirtyRef.current.grid = true;
        overlayDirtyRef.current.markers = true;
        scheduleInteractionRepaint();
      }, [overlayDirtyRef, scheduleInteractionRepaint]),
      onTxSliderRepaint: useCallback(() => {
        setTxSliderVisualRevision((revision) => revision + 1);
      }, []),
      tooltipSpanRef,
      powerLineDbRef,
      onPowerLineDbChange: setPowerLineDb,
      onPowerLineHoldChange: useCallback((held: boolean) => {
        if (isPowerLineHeldRef.current === held) return;
        isPowerLineHeldRef.current = held;
        overlayDirtyRef.current.markers = true;
        forceRenderRef.current?.();
      }, []),
      powerScale: effectivePowerScale,
      txSliderRef,
      txSliderEnabled: !!effectiveTxSlider?.visible,
      txSliderLocked: isTxSliderLocked,
    });

    // Initialize WASM SIMD for optimized data processing
    const { processIqToDbmSpectrum } = useSpectrumMath({
      fftSize: 4096,
      enableSimd: true,
      fallbackToScalar: true,
    });
    const spectrumWorkerConfig = useMemo(
      () => ({
        fftSize: frontendFftSize,
        offsetDb: effectiveDbmOffsetDb,
        windowType: fftWindow,
        ppm: reduxPpm,
        applyPpmCorrection:
          shouldApplyFrontendSpectrumPpmCorrection(
            isRtlSdr,
            reduxUseAppPpmCorrection,
          ),
      }),
      [
        effectiveDbmOffsetDb,
        fftWindow,
        frontendFftSize,
        isRtlSdr,
        reduxPpm,
        reduxUseAppPpmCorrection,
      ],
    );
    const {
      readSpectrum: readWorkerSpectrum,
      fallbackRequired: spectrumWorkerFallbackRequired,
      backend: spectrumWorkerBackend,
    } = useSpectrumWorker({
      frameRef: dataRef,
      config: spectrumWorkerConfig,
      onSpectrumReady: () => forceRenderRef.current?.(true),
    });

    // Use the unified spectrum renderer (WebGPU + Canvas2D fallback)
    const { drawSpectrum, cleanup: cleanupSpectrum } = useSpectrumRenderer();
    const { drawWebGPUFIFOWaterfall, cleanup: cleanupWebGPUFIFOWaterfall } =
      useDrawWebGPUFIFOWaterfall();

    useEffect(() => {
      // Error placeholders may tear down GPU state. Loading must not — the
      // overlay sits on top of the retained presentation until replacement.
      if (
        !placeholderErrorReason &&
        !shouldClearWebGpuForPlaceholder(explicitPlaceholderState?.kind)
      ) {
        return;
      }
      cleanupWebGPUFIFOWaterfall();
      clearSpectrumBackbuffer();
    }, [
      cleanupWebGPUFIFOWaterfall,
      clearSpectrumBackbuffer,
      explicitPlaceholderState,
      isInitializingWebGPU,
      placeholderErrorReason,
      webgpuEnabled,
    ]);

    // Effect: Clears all waterfall state when isWaterfallCleared becomes true.
    // This resets the persisted snapshot, CPU history, and WebGPU circular texture.
    useEffect(() => {
      if (isWaterfallCleared) {
        visualizerMachine?.clear(visualizerSessionKey);
        cleanupWebGPUFIFOWaterfall();
        waterfallBufferRef.current = null;
        waterfallCappedBufferRef.current = null;
        waterfallTextureSnapshotRef.current = null;
        waterfallTextureMetaRef.current = null;
        lastWaterfallRowRef.current = null;
        pausedWaterfallRowRef.current = null;
        pendingWaterfallRestoreRef.current = null;
        restoredWaterfallRef.current = false;
        clearOverlayCanvas(waterfallOverlayCanvasNode);
        onResetWaterfallCleared?.();
      }
    }, [
      cleanupWebGPUFIFOWaterfall,
      clearOverlayCanvas,
      isWaterfallCleared,
      onResetWaterfallCleared,
      visualizerMachine,
      visualizerSessionKey,
      waterfallOverlayCanvasNode,
    ]);

    const commitPendingSourcePresentationReset = useCallback(() => {
      pendingSourcePresentationResetRef.current = false;
      // A target session may already have queued its own history for upload.
      // Discard old GPU resources without discarding that target history.
      if (!pendingWaterfallRestoreRef.current) {
        cleanupWebGPUFIFOWaterfall();
        waterfallBufferRef.current = null;
        waterfallTextureSnapshotRef.current = null;
        waterfallTextureMetaRef.current = null;
      }
      waterfallCappedBufferRef.current = null;
      lastWaterfallRowRef.current = null;
      pausedWaterfallRowRef.current = null;
      renderWaveformRef.current = null;
      waveformFloatRef.current = null;
      fullChannelWaveformRef.current = null;
      fullChannelRangeRef.current = null;
      frameBufferRef.current = [];
      lastRenderableFrameRef.current = null;
      lastIncomingFrameRef.current = null;
      hasPresentedSpectrumFrameRef.current = false;
      hasPresentedStandbySpectrumRef.current = false;
      resetTemporalAveragingState();
      // Keep the presented textures until the replacement draw completes.
      lastPresentedSourceIdRef.current = null;
    }, [
      cleanupWebGPUFIFOWaterfall,
      resetTemporalAveragingState,
      waterfallBufferRef,
    ]);

    // Redundant overlay logic removed (now handled by useSpectrumRenderer)

    const recoverPausedWaveformRef = useRef<() => boolean>(() => false);
    const hydratePausedSnapshotRef = useRef<() => unknown>(() => null);
    const previousIsStandbyRef = useRef(isStandby);

    // The standby bar commits with React, but the frame loop may not run
    // before the browser paints that commit. Preserve a same-source TX
    // waterfall across rapid standby/transmit toggles; reset only when the
    // retained frame belongs to a different presentation owner.
    useLayoutEffect(() => {
      if (previousIsStandbyRef.current === isStandby) return;
      const previousIsStandby = previousIsStandbyRef.current;
      previousIsStandbyRef.current = isStandby;
      const presentedSourceId =
        dataRef.current?.source_id ??
        lastRenderableFrameRef.current?.source_id ??
        lastPausedFrameSourceIdRef.current;
      const preserveTxWaterfall = shouldPreserveWaterfallOnTxStandby({
        previousIsStandby,
        nextIsStandby: isStandby,
        expectedSourceId,
        presentedSourceId,
      });
      if (!preserveTxWaterfall) {
        // Defer the wipe until a replacement frame commits. Immediate clear
        // here flashed black under STANDBY while the one-shot preview was
        // still in flight (WebGPU clear → paint latency).
        pendingSourcePresentationResetRef.current = true;
      }
      forceRenderRef.current?.();
    }, [dataRef, expectedSourceId, isStandby]);

    /**
     * Animation loop for continuous spectrum and waterfall updates
     * While paused: keep rendering the last cached waveform without ingesting new data.
     *
     * NOTE: React's dev profiling creates PerformanceMeasure objects that leak memory.
     * WebGPU state changes also trigger performance measurements. Clear them each frame
     * to prevent memory ballooning (was reaching 40GB+ without this).
     */
    const onRenderFrame = useCallback(
      (_runId: number, force = false) => {
        if (!isVisualizerSessionReadyForFrame(
          activeVisualizerSessionKeyRef.current,
          latestVisualizerSessionKeyRef.current,
        )) return;
        // React dev profiling and WebGPU commits accumulate PerformanceMeasure
        // entries without bound; clear each frame to prevent multi-GB growth.
        if (typeof performance !== "undefined") {
          performance.clearMeasures?.();
          performance.clearMarks?.();
        }

        // Standby toggles are handled by the layout effect above. Never wipe
        // WebGPU from the animation loop — that raced the preserve path and
        // cleared the canvas a frame before the standby preview painted.
        if (previousIsStandbyRef.current !== isStandby) {
          previousIsStandbyRef.current = isStandby;
        }

        const spectrumGpuCanvas = spectrumGpuCanvasRef.current;
        const waterfallGpuCanvas = waterfallGpuCanvasRef.current;
        const spectrumOverlayCanvas = spectrumOverlayCanvasRef.current;
        const spectrumPatternCanvas = spectrumPatternCanvasRef.current;
        const waterfallOverlayCanvas = waterfallOverlayCanvasRef.current;

        const currentData = dataRef.current;
        const incomingFrame = getLatestLiveFrame(currentData);
        if (
          retainsFramePresentation &&
          (!renderWaveformRef.current || renderWaveformRef.current.length === 0)
        ) {
          hydratePausedSnapshotRef.current();
          if (spectrumWorkerFallbackRequired) {
            recoverPausedWaveformRef.current();
          }
        }
        const hasRetainedPausedPresentation = !!(
          (retainsFramePresentation || resumeRetentionRef.current) &&
          renderWaveformRef.current &&
          renderWaveformRef.current.length > 0
        );
        let currentFrame = selectFrameForPresentation({
          incomingFrame,
          isPaused,
          isStandby,
          pauseSnapshotEnabled,
          cachedFrame: lastRenderableFrameRef.current,
        });
        // Raw IQ is transformed by the dedicated spectrum worker. On WebGPU
        // capable browsers the worker runs fft_compute.wgsl; its response
        // identifies WASM/scalar only when the GPU path is unavailable.
        let workerResult = currentFrame?.iq_data
          ? readWorkerSpectrum(currentFrame, spectrumWorkerConfig)
          : null;
        if (workerResult) currentFrame = workerResult.frame;
        const isTxPreviewFrame =
          (currentFrame as any)?.frame_status === "standby" ||
          (currentFrame as any)?.is_tx_preview === true ||
          (currentFrame as any)?.is_mock_tx_preview === true;
        const currentFrameMatchesRequestedRange =
          !currentFrame?.iq_data ||
          shouldAdoptLiveFrameRange({
            frameCenterHz: currentFrame.center_frequency_hz,
            frameSampleRateHz: currentFrame.sample_rate,
            requestedRange: frequencyRangeRef.current,
            isTxPreviewFrame,
          });
        const framePresentation = resolveFramePresentation({
          currentFrame,
          expectedSourceId,
          frameSourceIdFallback,
          lastPresentedSourceId: lastPresentedSourceIdRef.current,
          lastRenderableFrame: lastRenderableFrameRef.current,
          isStandby,
          presentationPolicy,
          awaitingDeviceData,
          isLoadingPlaceholder: isLoadingPlaceholder && !deferLoadingPlaceholder,
          isDeviceConnected,
          placeholderErrorReason,
          explicitPlaceholderState: explicitPlaceholderStateRef.current,
          hasPresentedSpectrumFrame: hasPresentedSpectrumFrameRef.current,
          hasRetainedPausedPresentation,
        });
        const {
          isCurrentSourceFrame,
          hasStalePresentedSource,
          hasCurrentSourceFrame: _hasCurrentSourceFrame,
          hasRenderableFrame,
          preservesMatchingStandbyPresentation,
          shouldBlockForSourceHandoff: _shouldBlockForSourceHandoff,
          showLoadingPlaceholder,
          showErrorPlaceholder,
          currentExplicitPlaceholderState: _currentExplicitPlaceholderState,
          hasExplicitPlaceholder: _hasExplicitPlaceholder,
          preservePresentationDuringGap,
          isExplicitStandbyPlaceholder,
          explicitPlaceholderBlocksFrame,
          hasBlockingVisualPlaceholder,
          blockingPlaceholderKind,
        } = framePresentation;
        if (
          presentationPolicy?.clearStalePresentation &&
          shouldScheduleSourcePresentationReset({
            stalePresentation: hasStalePresentedSource ||
              (currentFrame != null && !isCurrentSourceFrame),
            targetSessionRestored: restoredVisualizerSessionKeyRef.current === visualizerSessionKey,
          })
        ) {
          // Mark a deferred reset only. Committing here wiped the FFT to
          // black before Mock Tx standby / Start Tx replacement frames arrived.
          pendingSourcePresentationResetRef.current = true;
        }
        if (currentFrame && !isCurrentSourceFrame) {
          lastIncomingFrameRef.current = null;
          const blockingState = explicitPlaceholderStateRef.current;
          const hasAuthoritativeBlockingState = !!(
            placeholderErrorReason ||
            isLoadingPlaceholder ||
            awaitingDeviceData ||
            (blockingState &&
              blockingState.kind !== "top-bar" &&
              blockingState.kind !== "overlay-only")
          );
          if (
            shouldCommitSourcePresentationReset(
              pendingSourcePresentationResetRef.current,
              false,
            )
          ) {
            commitPendingSourcePresentationReset();
          }
          // The mutable transport ref can still contain the previous source
          // while a handoff is in flight. Reject that frame without erasing
          // the last presentation; the target frame or delayed placeholder
          // will replace it.
          //
          // When paused, a reset (source switch / epoch bump) may have already
          // wiped the GPU buffers and the paused-frame cache. Returning here
          // would strand the canvas blank under the paused top-bar: the paused
          // recovery path below is the only thing that repaints a waveform.
          // Drop the stale frame (so it is never ingested) and fall through so
          // that recovery can run.
          if (!hasAuthoritativeBlockingState) {
            if (isPaused) {
              currentFrame = null;
            } else {
              return;
            }
          }
        }
        if (
          shouldCommitSourcePresentationReset(
            pendingSourcePresentationResetRef.current,
            hasRenderableFrame,
            undefined,
            preservesMatchingStandbyPresentation,
          )
        ) {
          commitPendingSourcePresentationReset();
        }
        if (hasRenderableFrame) {
          lastPresentedSourceIdRef.current =
            expectedSourceId ??
            currentFrame?.source_id ??
            frameSourceIdFallback ??
            null;
          lastPausedFrameSourceIdRef.current = currentFrame?.source_id ?? null;
        }

        // Notify the parent as soon as the first frame is present in the
        // mutable WebSocket ref. The parent uses this signal to remove its
        // loading placeholder; waiting until after the placeholder gate below
        // can deadlock the first live frame until Pause/Resume forces a new
        // render pass.
        if (hasRenderableFrame) {
          notifyRenderableFrame(true);
        }

        if (hasRenderableFrame && currentFrame) {
          lastRenderableFrameRef.current = currentFrame;
        }

        lastIncomingFrameRef.current = currentFrame;

        if (isExplicitStandbyPlaceholder) {
          if (
            !shouldClearBlockingPlaceholder(
              blockingPlaceholderClearKindRef.current,
              blockingPlaceholderKind,
            )
          ) {
            return;
          }
          blockingPlaceholderClearKindRef.current = blockingPlaceholderKind;
          lastProcessedDataRef.current = null;
          lastProcessedFrameSignatureRef.current = null;
          frameBufferRef.current = [];
          renderWaveformRef.current = null;
          waveformFloatRef.current = null;
          fullChannelWaveformRef.current = null;
          fullChannelRangeRef.current = null;
          frequencyRangeRef.current = frequencyRange;
          centerFreqRef.current = centerFrequencyHz;
          clearSpectrumBackbuffer();
          clearOverlayCanvas(spectrumOverlayCanvas);
          clearOverlayCanvas(spectrumPatternCanvas);
          clearOverlayCanvas(waterfallOverlayCanvas);
          return;
        }

        if (
          showLoadingPlaceholder ||
          showErrorPlaceholder ||
          explicitPlaceholderBlocksFrame
        ) {
          if (preservePresentationDuringGap) {
            return;
          }
          if (
            !shouldClearBlockingPlaceholder(
              blockingPlaceholderClearKindRef.current,
              blockingPlaceholderKind,
            )
          ) {
            return;
          }
          blockingPlaceholderClearKindRef.current = blockingPlaceholderKind;
          clearSpectrumBackbuffer();
          clearOverlayCanvas(spectrumOverlayCanvas);
          clearOverlayCanvas(spectrumPatternCanvas);
          clearOverlayCanvas(waterfallOverlayCanvas);

          if (spectrumOverlayCanvas) {
            const ctx = getCached2DContext(spectrumOverlayCanvas);
            if (ctx) {
              const dpr = getCanvasPixelRatio(
                window.devicePixelRatio || 1,
                canvasResolutionScale,
              );
              const logicalW = spectrumOverlayCanvas.width / dpr;
              const logicalH = spectrumOverlayCanvas.height / dpr;
              ctx.clearRect(0, 0, logicalW, logicalH);
            }
          }

          if (waterfallOverlayCanvas) {
            const ctx = getCached2DContext(waterfallOverlayCanvas);
            if (ctx) {
              const dpr = getCanvasPixelRatio(
                window.devicePixelRatio || 1,
                canvasResolutionScale,
              );
              const logicalW = waterfallOverlayCanvas.width / dpr;
              const logicalH = waterfallOverlayCanvas.height / dpr;
              ctx.clearRect(0, 0, logicalW, logicalH);
            }
          }
          return;
        }

        blockingPlaceholderClearKindRef.current = 0;

        clearOverlayCanvas(waterfallOverlayCanvas);
        if (shouldPatternNonHardwareSource && waterfallOverlayCanvas) {
          const ctx = getCached2DContext(waterfallOverlayCanvas);
          if (ctx) {
            const dpr = getCanvasPixelRatio(
              window.devicePixelRatio || 1,
              canvasResolutionScale,
            );
            const logicalW = waterfallOverlayCanvas.width / dpr;
            const logicalH = waterfallOverlayCanvas.height / dpr;
            drawDiagonalStripePatternOnCanvas(ctx, {
              x: 40,
              y: 8,
              width: Math.max(0, logicalW - 80),
              height: Math.max(0, logicalH - 16),
            });
          }
        }

        if (currentFrame) {
          const historyKey = getSpectrumHistoryKey(currentFrame);
          if (spectrumHistoryKeyRef.current !== historyKey) {
            resetTemporalAveragingState();
            fullChannelWaveformRef.current = null;
            fullChannelRangeRef.current = null;
            spectrumHistoryKeyRef.current = historyKey;
          }
        }

        const powerScale = effectivePowerScaleRef.current;
        const powerScaleChanged =
          lastRenderedPowerScaleRef.current !== powerScale;
        const fftWindowChanged =
          previousFftWindowRef.current !== (fftWindow ?? "Rectangular");
        const removeDcSpikeChanged =
          previousRemoveDcSpikeRef.current !== removeDcSpike;
        if (removeDcSpikeChanged) {
          // Do not let temporal averaging or a stitched snapshot retain bins
          // rendered with the previous DC-spike policy.
          resetTemporalAveragingState();
          fullChannelWaveformRef.current = null;
          fullChannelRangeRef.current = null;
        }
        const hasNewData =
          !isExplicitStandbyPlaceholder &&
          currentFrame &&
          getLiveFrameSignature(currentFrame) !==
            lastProcessedFrameSignatureRef.current &&
          (!!currentFrame.iq_data ||
            !!(currentFrame as any).waveform ||
            !!(currentFrame as any).data);
        // The resume latch has served its purpose once a real live frame is in
        // hand: release it so the placeholder / loading contract resumes.
        if (hasNewData) {
          resumeRetentionRef.current = false;
        }
        const shouldReprocessCurrentFrame = !!(
          !isExplicitStandbyPlaceholder &&
          currentFrame &&
          (getLiveFrameSignature(currentFrame) ===
            lastProcessedFrameSignatureRef.current ||
            isPaused) &&
          (powerScaleChanged || fftWindowChanged || removeDcSpikeChanged) &&
          (!!currentFrame.iq_data ||
            !!(currentFrame as any).waveform ||
            !!(currentFrame as any).data)
        );
        const shouldReprocessForPaint = shouldReprocessSpectrumFrame({
          force,
          currentFrame,
          hasNewData: !!hasNewData,
          shouldReprocessCurrentFrame,
        });
        let processedCurrentFrame = false;
        const frameAcquisitionRange =
          currentFrame &&
          Number.isFinite(currentFrame.center_frequency_hz) &&
          Number.isFinite(currentFrame.sample_rate) &&
          currentFrame.sample_rate > 0
            ? {
                min:
                  currentFrame.center_frequency_hz -
                  currentFrame.sample_rate / 2,
                max:
                  currentFrame.center_frequency_hz +
                  currentFrame.sample_rate / 2,
              }
            : null;
        // Process every incoming IQ frame immediately. The frame owns its
        // acquisition axis; an outrun mirror viewport is painted directly and
        // the resampler handles any uncovered bins at the noise floor.

        if (shouldReprocessForPaint && currentFrame?.iq_data) {
          // Unified IQ→spectrum path: all live data is iq_data (Uint8Array).
          // The only variable is the dB offset for the power scale.
          const iqBytes = currentFrame?.iq_data;
          if (!iqBytes || iqBytes.length < 2) return;

          const requestedFrameRange = frequencyRangeRef.current;
          const frameRenderableRange = resolveLiveFrameRenderableFrequencyRange(
            {
              currentFrame,
              requestedRange: requestedFrameRange,
              propsCenterFrequencyHz: centerFreqRef.current,
              propsHardwareSampleRateHz: hardwareSampleRateHz,
              preferRequestedRange: isIqRecordingActive,
              deviceKind: deviceProfile?.kind,
              backend: deviceBackend,
              deviceName,
              isRtlSdr: deviceProfile?.is_rtl_sdr,
            },
          );
          // A frame from the previous hardware window is still useful for
          // demodulation, but it must not take ownership of the displayed
          // frequency axis. Leave the requested range intact until the
          // retuned frame reports its own axis.
          if (currentFrameMatchesRequestedRange) {
            frequencyRangeRef.current = frameRenderableRange;
          }

          let waveform: Float32Array;

          const preparedSpectrumInput = prepareSpectrumIqWindow(
            currentFrame,
            frontendFftSize,
          );
          const nativeIqWindow = preparedSpectrumInput.iq;
          const scalarSpectrumOptions = withSpectrumPpmCorrection(
            {
              ...spectrumWorkerConfig,
              centerFrequencyHz: currentFrame.center_frequency_hz ?? 0,
              sampleRateHz: currentFrame.sample_rate ?? 0,
            },
            preparedSpectrumInput.correction,
          );
          const rawSpectrum = workerResult?.spectrum ??
            (spectrumWorkerFallbackRequired
              ? scalarSpectrumOptions.applyPpmCorrection
                ? computeIqToDbSpectrumScalar(nativeIqWindow, {
                    ...scalarSpectrumOptions,
                  })
                : resolveSpectrumWaveform({
                    source: { iq_data: nativeIqWindow },
                    processIq: (iqData) =>
                      processIqToDbmSpectrum(
                        iqData,
                        effectiveDbmOffsetDb,
                        frontendFftSize,
                        fftWindow,
                        spectrumOutputBufferRef.current ?? undefined,
                      ),
                  })
              : undefined);
          if (!rawSpectrum) return;
          spectrumOutputBufferRef.current = rawSpectrum;
          const nativeTimestamp = currentFrame.timestamp;
          const nativeRate = currentFrame.sample_rate;
          const nativeCenter = currentFrame.center_frequency_hz;
          const nativeFrameIsFresh = currentFrame.is_fresh !== false;
          const nativeFrameMustMatchLiveStream =
            nativeCaptureActiveMode === "live" &&
            nativeCaptureSourceMode === "live";
          let nativeFrameMatchesLiveStream =
            nativeFrameIsFresh && !nativeFrameMustMatchLiveStream;
          if (
            currentFrame.source_id &&
            typeof currentFrame.stream_epoch === "number" &&
            typeof currentFrame.sequence === "number" &&
            Number.isFinite(nativeTimestamp) &&
            typeof nativeRate === "number" &&
            typeof nativeCenter === "number" &&
            typeof currentFrame.options_revision === "number" &&
            nativeAppliedStream?.streamEpoch === currentFrame.stream_epoch &&
            nativeAppliedStream!.optionsRevision ===
              currentFrame.options_revision &&
            nativeAppliedStream!.options.mode === "rx"
          ) {
            const previousLatest = nativeCaptureLatestFrameRef.current;
            const nextLatest = {
              sourceId: currentFrame.source_id,
              streamEpoch: currentFrame.stream_epoch,
              optionsRevision: currentFrame.options_revision,
              appliedOptions: { ...nativeAppliedStream!.options },
              sequence: currentFrame.sequence,
              timestampMs: nativeTimestamp!,
              status: nativeFrameIsFresh
                ? (currentFrame.frame_status ?? "unknown")
                : "held",
              sampleRateHz: nativeRate!,
              centerFrequencyHz: nativeCenter!,
              configuredFftSize: nativeAppliedStream!.options.fftSize,
              fftSize: rawSpectrum.length,
              validSamples: Math.floor(currentFrame.iq_data.length / 2),
              rawIqByteCount: currentFrame.iq_data.length,
              window: NativeClassifier.normalizeNativeWindowKind(
                nativeAppliedStream!.options.fftWindow,
              ),
            };
            nativeCaptureLatestFrameRef.current = nextLatest;
            if (nativeFrameMustMatchLiveStream) {
              nativeFrameMatchesLiveStream =
                nativeFrameIsFresh &&
                NativeClassifier.nativeTrainingFrameMismatchReasons(
                  nextLatest,
                  {
                    ...nativeCaptureReadinessExpectation,
                    nowTimestampMs: Date.now(),
                  },
                ).length === 0;
            }
            const frameMetadataChanged =
              !previousLatest ||
              previousLatest.sourceId !== nextLatest.sourceId ||
              previousLatest.streamEpoch !== nextLatest.streamEpoch ||
              previousLatest.sampleRateHz !== nextLatest.sampleRateHz ||
              previousLatest.optionsRevision !== nextLatest.optionsRevision ||
              previousLatest.centerFrequencyHz !==
                nextLatest.centerFrequencyHz ||
              previousLatest.configuredFftSize !==
                nextLatest.configuredFftSize ||
              previousLatest.fftSize !== nextLatest.fftSize ||
              previousLatest.window !== nextLatest.window;
            if (!nativeFrameIsFresh) {
              setNativeLatestFrameFresh(false);
              if (nativeLatestFrameFresh || frameMetadataChanged)
                setNativeLatestFrameRevision((revision) => revision + 1);
            } else if (!nativeLatestFrameFresh || frameMetadataChanged) {
              setNativeLatestFrameFresh(true);
              setNativeLatestFrameRevision((revision) => revision + 1);
            }
          }
          const nativeDevice = webgpuDeviceRef.current;
          const sourceId = `${currentFrame.source_id ?? ""}:${currentFrame.stream_epoch ?? ""}`;
          const frameId = String(currentFrame.sequence ?? nativeTimestamp);
          if (
            !nativeFrameIsFresh ||
            (nativeFrameMustMatchLiveStream && !nativeFrameMatchesLiveStream)
          ) {
            // Invalidate any outstanding result from the previous acquisition
            // before exposing a frame whose source/options/frequency metadata
            // do not agree with the selected live stream.
            nativeRequestRef.current = `blocked:${sourceId}:${frameId}`;
          } else if (
            showNativeClassifier &&
            nativeDevice &&
            currentFrame.source_id &&
            Number.isFinite(nativeTimestamp) &&
            Number.isFinite(nativeRate) &&
            nativeRate! > 0 &&
            Number.isFinite(nativeCenter) &&
            performance.now() - nativeLastStartMsRef.current >=
              NativeClassifier.NATIVE_CLASSIFIER_UPDATE_INTERVAL_MS
          ) {
            const analysisSize = rawSpectrum.length;
            const binHz = nativeRate! / analysisSize;
            const acquisitionMin = nativeCenter! - nativeRate! / 2;
            const requested = frequencyRangeRef.current;
            const cropStart = Math.max(
              0,
              Math.min(
                analysisSize,
                Math.floor((requested.min - acquisitionMin) / binHz),
              ),
            );
            const cropEnd = Math.max(
              cropStart,
              Math.min(
                analysisSize,
                Math.ceil((requested.max - acquisitionMin) / binHz),
              ),
            );
            const nativeWindow = NativeClassifier.normalizeNativeWindowKind(
              fftWindow ?? "Rectangular",
            );
            const windowName = nativeWindow;
            const supportedWindow = [
              "rectangular",
              "hann",
              "hamming",
              "blackman",
              "nuttall",
            ].includes(nativeWindow);
            if (supportedWindow && cropEnd === cropStart) {
              // There is no valid FFT slice to send to the extractor. Clear the
              // previous score instead of presenting it as current for an
              // interval with no visible acquisition bins.
              nativeRequestRef.current = `empty-crop:${sourceId}:${frameId}:${cropStart}`;
              nativeLastStartMsRef.current = performance.now();
              nativeTemporalRef.current.reset();
              setNativeShadowResult(null);
              setNativeShadowError(
                "Insufficient evidence: no acquired FFT bins overlap the selected frequency interval.",
              );
            } else if (supportedWindow && cropEnd > cropStart) {
              try {
                const cropSize = cropEnd - cropStart;
                // The GPU path uses a small fixed minimum. Tiny crops still
                // produce an explicit insufficient-evidence result via the
                // shared CPU reference, so they clear a previously shown score.
                if (
                  cropSize >= 8 &&
                  nativeExtractorRef.current?.device !== nativeDevice
                ) {
                  nativeExtractorRef.current?.extractor.dispose();
                  nativeExtractorRef.current = {
                    device: nativeDevice,
                    extractor: new NativeClassifier.NativeGpuExtractor(
                      nativeDevice,
                    ),
                  };
                  nativeTemporalRef.current.reset();
                }
                const token = `${sourceId}:${frameId}:${analysisSize}:${cropStart}:${cropEnd}:${windowName}`;
                nativeRequestRef.current = token;
                nativeLastStartMsRef.current = performance.now();
                const nativeFrame = {
                  spectrum: new Float32Array(
                    rawSpectrum.subarray(cropStart, cropEnd),
                  ),
                  metadata: {
                    sourceId,
                    frameId,
                    timestampMs: nativeTimestamp!,
                    streamEpoch: currentFrame.stream_epoch,
                    optionsRevision: currentFrame.options_revision,
                    sequence: currentFrame.sequence,
                    acquisitionSampleRateHz: nativeRate!,
                    analysisSampleRateHz: nativeRate!,
                    fftSize: analysisSize,
                    validSamples: Math.min(
                      analysisSize,
                      Math.floor(nativeIqWindow.length / 2),
                    ),
                    window:
                      nativeWindow as NativeClassifier.FrameMetadata["window"],
                    centerFrequencyHz: nativeCenter!,
                    retainedStartBin: cropStart,
                    retainedEndBin: cropEnd,
                  } satisfies NativeClassifier.FrameMetadata,
                };
                const extraction =
                  cropSize >= 8
                    ? nativeExtractorRef.current!.extractor.extract(nativeFrame)
                    : Promise.resolve(
                        NativeClassifier.extractReference(nativeFrame),
                      );
                void extraction
                  .then(async (bins) => {
                    const summary = NativeClassifier.summarizeFeatures(
                      nativeFrame,
                      bins,
                    );
                    const temporal = nativeTemporalRef.current.update(
                      nativeFrame.metadata,
                      summary,
                    );
                    if (!temporal || nativeRequestRef.current !== token) return;
                    const model = nativeModelRef.current;
                    const score =
                      model && temporal.status === "ready"
                        ? ((await nativeExtractorRef.current?.extractor.infer(
                            model,
                            temporal.values,
                          )) ?? null)
                        : null;
                    if (nativeRequestRef.current !== token) return;
                    setNativeShadowError("");
                    setNativeShadowResult({
                      summary: temporal,
                      frameMetadata: nativeFrame.metadata,
                      score,
                      modelId: model?.id ?? null,
                      sampleRateValidated:
                        !!model?.validatedSampleRatesHz.includes(nativeRate!),
                      latencyMs:
                        performance.now() - nativeLastStartMsRef.current,
                      ruleScore: temporal.ruleScore,
                    });
                  })
                  .catch((error) => {
                    if (nativeRequestRef.current === token)
                      setNativeShadowError(
                        error instanceof Error ? error.message : String(error),
                      );
                  });
              } catch (error) {
                setNativeShadowError(
                  error instanceof Error ? error.message : String(error),
                );
              }
            }
          }
          waveform = removeDcSpike
            ? removeDcSpikeFromSpectrum(
                rawSpectrum,
                dcRemovedSpectrumBufferRef.current ?? undefined,
              )
            : rawSpectrum;
          if (removeDcSpike) {
            dcRemovedSpectrumBufferRef.current = waveform;
          }
          pendingFftSizeChangeRef.current = false;

          // Validate waveform before processing
          if (waveform && waveform.length > 0) {
            processedCurrentFrame = true;
            waveformFloatRef.current = waveform;
            lastProcessedDataRef.current = currentFrame;
            lastProcessedFrameSignatureRef.current =
              getLiveFrameSignature(currentFrame);
            lastRenderedPowerScaleRef.current = effectivePowerScale;
            previousFftWindowRef.current = fftWindow ?? "Rectangular";

            // Accumulate frequency-hop data into full-channel composite buffer.
            // This builds a 4096-bin representation of the entire channel span
            // from individual hop-sized I/Q chunks for intentional wide snapshots.
            // RTL-SDR must never synthesize a whole-channel buffer because its
            // hardware window is limited to the current 3.2MHz sample rate.
            const shouldAccumulate = shouldAccumulateFullChannelWaveform({
              isRtlSdr,
              deviceKind: deviceProfile?.kind,
              backend: deviceBackend,
              deviceName,
            });
            if (!shouldAccumulate) {
              fullChannelWaveformRef.current = null;
              fullChannelRangeRef.current = null;
            } else {
              const channelRange = frequencyRangeRef.current;
              if (!channelRange) return;
              const accumulated = accumulateFullChannelWaveform({
                state: {
                  waveform: fullChannelWaveformRef.current,
                  range: fullChannelRangeRef.current,
                },
                channelRange,
                hopCenterHz: currentFrame.center_frequency_hz,
                hopSampleRate: currentFrame.sample_rate,
                waveform,
              });
              fullChannelWaveformRef.current = accumulated.waveform;
              fullChannelRangeRef.current = accumulated.range;
            }

            // Architecture note: Only one active spectrum pipeline here.
            // The direct drawSpectrum path is the authoritative visible renderer.
            // Launching unifiedFFT.processUnified in parallel causes a second
            // GPU processing path that races the visible renderer, causing
            // flashing and color shifts during dBm/dB-range transitions.

            const temporalWindow = resolveFrameTemporalWindow({
              configuredWindow: getTemporalResolutionWindow(
                displayTemporalResolution,
                fftFrameRate,
              ),
              isRequestedNextFrame: isStandby || isPaused,
            });
            if (!currentFrameMatchesRequestedRange) {
              resetTemporalAveragingState();
            }
            const temporalUpdate = updateTemporalWaveform(
              waveform,
              temporalWindow,
              {
                framePool: temporalFramePoolRef.current,
                activeFrames: activeTemporalFramesRef.current,
                writeIndex: temporalWriteIndexRef.current,
                activeCount: temporalActiveCountRef.current,
                renderWaveform: renderWaveformRef.current,
              },
            );
            temporalWriteIndexRef.current = temporalUpdate.writeIndex;
            temporalActiveCountRef.current = temporalUpdate.activeCount;
            renderWaveformRef.current = temporalUpdate.renderWaveform;
          }
        } else if (
          currentFrame &&
          (currentFrame.iq_data ? isPaused : true) &&
          (currentFrame.iq_data ||
            (currentFrame as any).waveform ||
            (currentFrame as any).data) &&
          (currentFrame !== lastProcessedDataRef.current ||
            powerScaleChanged ||
            fftWindowChanged ||
            removeDcSpikeChanged)
        ) {
          let processedWaveform: Float32Array | undefined;

          if (currentFrame.iq_data) {
            // Paused: ingest once to avoid blank frames (file mode or first paused frame)
            const preparedSpectrumInput = prepareSpectrumIqWindow(
              currentFrame,
              frontendFftSize,
            );
            const scalarSpectrumOptions = withSpectrumPpmCorrection(
              {
                ...spectrumWorkerConfig,
                centerFrequencyHz: currentFrame.center_frequency_hz ?? 0,
                sampleRateHz: currentFrame.sample_rate ?? 0,
              },
              preparedSpectrumInput.correction,
            );
            processedWaveform = workerResult?.spectrum ??
              (spectrumWorkerFallbackRequired
                ? scalarSpectrumOptions.applyPpmCorrection
                  ? computeIqToDbSpectrumScalar(
                      preparedSpectrumInput.iq,
                      scalarSpectrumOptions,
                    )
                  : resolveSpectrumWaveform({
                      source: currentFrame,
                      processIq: (iqData) =>
                        processIqToDbmSpectrum(
                          iqData,
                          effectiveDbmOffsetDb,
                          frontendFftSize,
                          fftWindow,
                          spectrumOutputBufferRef.current ?? undefined,
                        ),
                    })
                : undefined);
            if (processedWaveform) {
              spectrumOutputBufferRef.current = processedWaveform;
            }
            previousFftWindowRef.current = fftWindow ?? "Rectangular";
          } else {
            // Handle pre-processed FFT data (playback mode)
            processedWaveform = resolveSpectrumWaveform({
              source: currentFrame,
            });
          }

          // Validate waveform before processing
          if (!processedWaveform || processedWaveform.length === 0) {
            return;
          }

          if (removeDcSpike) {
            processedWaveform = removeDcSpikeFromSpectrum(
              processedWaveform,
              dcRemovedSpectrumBufferRef.current ?? undefined,
            );
            dcRemovedSpectrumBufferRef.current = processedWaveform;
          }

          waveformFloatRef.current = processedWaveform;
          processedCurrentFrame = true;
          lastProcessedDataRef.current = currentFrame;
          lastProcessedFrameSignatureRef.current =
            getLiveFrameSignature(currentFrame);
          lastRenderedPowerScaleRef.current = powerScale;

          const temporalWindow = resolveFrameTemporalWindow({
            configuredWindow: getTemporalResolutionWindow(
              displayTemporalResolution,
              fftFrameRate,
            ),
            isRequestedNextFrame: isStandby || isPaused,
          });
          const temporalUpdate = updateTemporalWaveform(
            processedWaveform,
            temporalWindow,
            {
              framePool: temporalFramePoolRef.current,
              activeFrames: activeTemporalFramesRef.current,
              writeIndex: temporalWriteIndexRef.current,
              activeCount: temporalActiveCountRef.current,
              renderWaveform: renderWaveformRef.current,
            },
          );
          temporalWriteIndexRef.current = temporalUpdate.writeIndex;
          temporalActiveCountRef.current = temporalUpdate.activeCount;
          renderWaveformRef.current = temporalUpdate.renderWaveform;
          pendingFftSizeChangeRef.current = false;
        }

        previousRemoveDcSpikeRef.current = removeDcSpike;

        // Paused views can redraw their retained FFT. A live view can also
        // redraw immediately while the cached acquisition covers the complete
        // viewport; otherwise keep the full resident plot until a new frame
        // arrives so a retune never flashes a floor-filled edge.
        const hasCachedWaveform = Boolean(
          renderWaveformRef.current && renderWaveformRef.current.length > 0,
        );
        const hasFullAcquisitionCoverage = Boolean(
          hasCachedWaveform &&
            frameAcquisitionRange &&
            isSpectrumViewportCoveredByAcquisition({
              displayRange: resolveLiveSpectrumCoordinateModel({
                viewportBaseRange: frequencyRangeRef.current,
                sourceRange: frameAcquisitionRange,
                zoom: vizZoomRef.current || 1,
                panOffsetHz: vizPanOffsetRef.current,
                mirrorEnabled: allowNegativeFrequencies,
              }).displayRange,
              sourceFrequencyRange: frameAcquisitionRange,
              mirrorEnabled: allowNegativeFrequencies,
            }),
        );
        const mirrorPanOnlyRedraw = shouldMirrorPanOnlyRedraw({
          allowNegativeFrequencies,
          hasNewData: Boolean(hasNewData),
          shouldReprocessCurrentFrame,
          hasCachedWaveform,
          lastPaintedMirrorPan: lastPaintedMirrorPanRef.current,
          currentMirrorPan: vizPanOffsetRef.current,
          isPaused,
        });
        const viewportOnlyRedraw = shouldRepaintCachedSpectrumForViewportChange({
          hasNewData: Boolean(hasNewData),
          shouldReprocessCurrentFrame,
          hasCachedWaveform,
          hasFullAcquisitionCoverage,
          zoomChanged:
            lastPaintedZoomRef.current !== (vizZoomRef.current || 1),
          panChanged:
            lastPaintedMirrorPanRef.current !== vizPanOffsetRef.current,
          rangeChanged: !currentFrameMatchesRequestedRange,
          isPaused,
        });

        if (!hasNewData && !shouldReprocessCurrentFrame && !isStandby) {
          if (isPaused || resumeRetentionRef.current) {
            // A retained paused frame must keep painting. Overlay chrome that
            // is invalidated after the last pass — the grid, axes and labels
            // live in an overlay texture that is only re-uploaded from a draw
            // — would otherwise never come back and the canvas would stay
            // stranded with a stale presentation. Snapshot recovery only
            // supplies a waveform when the retained frame has none, and file
            // playback disables it, so a cached waveform is paintable on its
            // own. The resume latch reuses this path so the frozen frame holds
            // until the first live frame replaces it.
            const hasCachedWaveform =
              !!renderWaveformRef.current &&
              renderWaveformRef.current.length > 0;
            if (
              !hasCachedWaveform &&
              (!spectrumWorkerFallbackRequired ||
                !recoverPausedWaveformRef.current())
            ) {
              return;
            }
          } else if (!mirrorPanOnlyRedraw && !viewportOnlyRedraw) {
            return;
          }
        }

        if (isStandby) {
          if (
            !hasRenderableFrame &&
            !hasRenderedSpectrumFrame &&
            (!renderWaveformRef.current ||
              renderWaveformRef.current.length !== effectiveFftSize ||
              !hasPresentedStandbySpectrumRef.current)
          ) {
            const previewWaveform = new Float32Array(effectiveFftSize).fill(
              FFT_MIN_DB,
            );
            const prev = renderWaveformRef.current;
            if (!prev || prev.length !== previewWaveform.length) {
              renderWaveformRef.current = new Float32Array(previewWaveform);
            } else {
              prev.set(previewWaveform);
            }
            waveformFloatRef.current = renderWaveformRef.current;
            hasPresentedStandbySpectrumRef.current = true;
          }

          if (frequencyRange) {
            frequencyRangeRef.current = frequencyRange;
          }
          centerFreqRef.current = centerFrequencyHz;

          // Explicit standby placeholders must not preserve the previous source's waterfall.
          const waterfallDevice = webgpuDeviceRef.current;
          const waterfallFormat = webgpuFormatRef.current;
          if (waterfallGpuCanvas && waterfallDevice && waterfallFormat) {
            const standbyWaterfallData = isExplicitStandbyPlaceholder
              ? new Float32Array(effectiveFftSize).fill(FFT_MIN_DB)
              : new Float32Array(0);
            drawWebGPUFIFOWaterfall({
              canvas: waterfallGpuCanvas,
              device: waterfallDevice,
              format: waterfallFormat,
              fftData: standbyWaterfallData,
              fftMin: activeScaleDbMinRef.current,
              fftMax: activeScaleDbMaxRef.current,
              driftAmount: 0,
              freeze: !isExplicitStandbyPlaceholder,
              colormap: colormapRef.current,
              colormapName: waterfallThemeRef.current,
              backgroundColor: waterfallBackgroundColorRef.current,
            });
          }
        } else {
          hasPresentedStandbySpectrumRef.current = false;
        }

        // Update waveform reference after potential restoration
        const currentWaveform = renderWaveformRef.current;

        if (
          currentFrame &&
          currentWaveform &&
          currentWaveform.length > 0 &&
          shouldPublishProcessedSpectrumFrame({
            hasNewData: Boolean(hasNewData),
            shouldReprocessCurrentFrame,
            processedCurrentFrame,
          })
        ) {
          onSpectrumFrame?.(currentWaveform, currentFrame);
        }

        if (
          currentWaveform &&
          currentWaveform.length > 0 &&
          frequencyRangeRef.current
        ) {
          // IQ bins cover the frame's CF ± fs/2. Redux pan is still measured
          // against frequencyRangeRef (often start-anchored). Painting the
          // GPU |f| fold with those two axes mixed is the channel-island
          // regression: only a narrow band maps, the rest floors. Keep the
          // absolute Hz the gesture asked for, but re-base pan/zoom onto the
          // waveform axis so view + source + bins agree.
          const requestedViewRange = frequencyRangeRef.current;
          const sourceFrequencyRange =
            frameAcquisitionRange ??
            (Number.isFinite(centerFreqRef.current) &&
            typeof hardwareSampleRateHz === "number" &&
            Number.isFinite(hardwareSampleRateHz) &&
            hardwareSampleRateHz > 0
              ? {
                  min: centerFreqRef.current - hardwareSampleRateHz / 2,
                  max: centerFreqRef.current + hardwareSampleRateHz / 2,
                }
              : requestedViewRange);
          const paintContract = resolveLiveSpectrumPaintContract({
            requestedViewRange,
            sourceFrequencyRange,
            activeSampleRateHz: hardwareSampleRateHz,
            isTxMonitorFrame:
              frameAcquisitionRange !== null &&
              (isTxPreviewFrame ||
                currentFrame?.frame_status === "transmitting"),
            allowCoveredLiveViewport: viewportOnlyRedraw && !isPaused,
            zoom: vizZoomRef.current || 1,
            panOffsetHz: vizPanOffsetRef.current,
            mirrorEnabled: allowNegativeFrequencies,
            isPaused,
          });
          // Setting on → free pan + optional GPU fold. Fold arms inside
          // prepareSpectrumRenderData only when visual.min < 0.
          const mirrorOnGpu = Boolean(
            allowNegativeFrequencies &&
            spectrumWebgpuEnabled &&
            webgpuDeviceRef.current,
          );
          const resampleOnGpu = Boolean(
            spectrumWebgpuEnabled && webgpuDeviceRef.current,
          );
          const preparedSpectrum = prepareSpectrumRenderData({
            waveform: currentWaveform,
            frequencyRange: paintContract.paintViewportRange,
            sourceFrequencyRange: paintContract.sourceFrequencyRange,
            zoom: paintContract.zoom,
            panOffset: paintContract.panOffsetHz,
            invert: invertSpectrum,
            dbMin: activeScaleDbMinRef.current,
            dbMax: activeScaleDbMaxRef.current,
            inversionBuffer: invertedSpectrumBufferRef.current,
            // Always the setting, never "is viewport below 0". Passing the
            // viewport gate here re-enabled the positive pan clamp and froze
            // the spectrum while EditableCenterFrequency still updated Redux.
            // Live spectrum rendering is WebGPU-only. Do not run the CPU
            // snapshot resampler while the GPU is still initializing.
            allowNegativeFrequencies: allowNegativeFrequencies && mirrorOnGpu,
            mirrorOnGpu,
            resampleOnGpu,
            preparePatternWaveform: shouldPatternNonHardwareSource,
            patternOutputWidth: shouldPatternNonHardwareSource
              ? Math.max(
                  1,
                  Math.floor(
                    (spectrumGpuCanvas?.parentElement?.offsetWidth ??
                      spectrumGpuCanvas?.offsetWidth ??
                      1) - (nodePreview ? 0 : 40),
                  ),
                )
              : undefined,
            getZoomedData,
          });

          // Paint the current frame immediately. The shader floors only bins
          // that are truly outside the current acquisition window.
          const { visualRange } = preparedSpectrum;
          // Keep the pan the gesture/tune requested. Writing clampedPan back
          // into the ref on the mirror-off path froze the spectrum: every
          // paint rewrote vizPan into the acquisition while the VFO moved.
          lastPaintedMirrorPanRef.current = vizPanOffsetRef.current;
          lastPaintedZoomRef.current = vizZoomRef.current || 1;

          const currentTxSlider = txSliderRef.current as
            | (CanvasTxSliderState & {
                signalLabel?: string;
                powerDbm?: number;
              })
            | null;
          const spectrumWaveform = preparedSpectrum.spectrumWaveform;
          if (invertSpectrum) {
            invertedSpectrumBufferRef.current = spectrumWaveform;
          }
          let displayWaveform = spectrumWaveform;
          const selectedBinSubset = displayBinSubsetRef.current;
          if (selectedBinSubset?.mode === "interleaved") {
            const parity = selectedBinSubset.parity === "odd" ? 1 : 0;
            const selectedLength = Math.max(
              0,
              Math.ceil((spectrumWaveform.length - parity) / 2),
            );
            let selected = displayBinSubsetBufferRef.current;
            if (!selected || selected.length !== selectedLength) {
              selected = new Float32Array(selectedLength);
              displayBinSubsetBufferRef.current = selected;
            }
            for (let index = 0; index < selectedLength; index += 1) {
              selected[index] = spectrumWaveform[index * 2 + parity];
            }
            displayWaveform = selected;
          }
          const displayVisualRange = visualRange;
          // Mirror fold follows the setting, not this frame's sign. Arming it
          // only after display.min crosses 0 Hz floors the new negative sliver
          // and then fills it in — a snap and a wipe around DC.
          const gpuMirrorActive = shouldEnableGpuMirrorFold({
            mirrorOnGpu,
            allowNegativeFrequencies,
            displayMinHz: displayVisualRange.min,
          });
          const displayFullCaptureRange = requestedViewRange;
          const displayCenterFrequencyHz =
            (displayVisualRange.min + displayVisualRange.max) / 2;
          const displayTxSlider = currentTxSlider
            ? {
                ...currentTxSlider,
                visibleMinHz: currentTxSlider.visibleMinHz,
                visibleMaxHz: currentTxSlider.visibleMaxHz,
                txCenterHz: currentTxSlider.txCenterHz,
              }
            : null;
          const displayLimitMarkers = limitMarkers;
          const displayDemodFocus = demodFocusOverlayRef.current
            ? {
                ...demodFocusOverlayRef.current,
                centerFrequencyHz:
                  demodFocusOverlayRef.current.centerFrequencyHz,
              }
            : null;
          const displaySelection = selectionOverlayRef.current
            ? { ...selectionOverlayRef.current }
            : null;
          const bottomReservedPx = nodePreview
            ? 0
            : compact
              ? 0
              : TX_SLIDER_ROW_HEIGHT;
          const markerOverlayOpacity =
            powerLineDbRef.current !== null ? 0.1 : 1;
          const skipSpikeAnalysis =
            (mirrorPanOnlyRedraw || viewportOnlyRedraw) &&
            !hasNewData &&
            !shouldReprocessCurrentFrame;
          // Spectrum render (using unified hook)
          if (spectrumGpuCanvas) {
            drawSpectrum({
              canvas: spectrumGpuCanvas,
              webgpuEnabled: spectrumWebgpuEnabled,
              isInitializingWebGPU,
              device: webgpuDeviceRef.current,
              format: webgpuFormatRef.current,
              waveform: displayWaveform,
              waveformDirty: processedCurrentFrame,
              frequencyRange: displayVisualRange,
              sourceFrequencyRange: resampleOnGpu
                ? // The paint contract may intentionally rebase a retained
                  // paused frame onto the new universal range. Passing the raw
                  // frame acquisition range here makes the GPU floor the
                  // uncovered tail until request_next_frame arrives, which is
                  // the visible gap during VFO scrolling. The renderer must
                  // receive the same source axis that the contract used to
                  // derive displayVisualRange so the resident frame fills the
                  // canvas continuously while the replacement frame is fetched.
                  paintContract.sourceFrequencyRange
                : undefined,
              mirrorEnabled: gpuMirrorActive,
              reuseWaveformUpload: resampleOnGpu,
              fftMin: activeScaleDbMinRef.current,
              fftMax: activeScaleDbMaxRef.current,
              powerScale: effectivePowerScaleRef.current,
              nodePreview: nodePreviewRef.current,
              gridOverlayRenderer:
                compact || hasBlockingVisualPlaceholder
                  ? undefined
                  : gridOverlayRendererRef.current,
              markersOverlayRenderer:
                compact || hasBlockingVisualPlaceholder
                  ? undefined
                  : markersOverlayRendererRef.current,
              spikesOverlayRenderer: spikesOverlayRendererRef.current,
              overlayDirty: overlayDirtyRef.current,
              centerFrequencyHz: displayCenterFrequencyHz,
              isDeviceConnected,
              hardwareSampleRateHz: displayHardwareSampleRateHz,
              fftSize: effectiveFftSize,
              fftWindow,
              temporalResolution: displayTemporalResolution,
              reservedBottomPx: bottomReservedPx,
              fullCaptureRange: displayFullCaptureRange,
              isIqRecordingActive: compact ? false : isIqRecordingActive,
              limitMarkers: compact ? [] : displayLimitMarkers,
              showSpikeOverlay: showSpikeOverlayRef.current,
              // Node previews use the transparent 2D overlay canvas as the
              // single selection renderer. Painting the same band into the
              // spectrum backbuffer makes it flicker as frames swap.
              demodFocusOverlay: nodePreview
                ? null
                : liveDragSelectionRef.current
                  ? {
                      centerFrequencyHz:
                        (liveDragSelectionRef.current.min +
                          liveDragSelectionRef.current.max) /
                        2,
                      halfBandwidthHz:
                        (liveDragSelectionRef.current.max -
                          liveDragSelectionRef.current.min) /
                        2,
                      alignment: bandwidthAlignment,
                    }
                  : displayDemodFocus,
              selectionOverlay: nodePreview
                ? null
                : liveDragSelectionRef.current
                  ? {
                      minFrequencyHz: liveDragSelectionRef.current.min,
                      maxFrequencyHz: liveDragSelectionRef.current.max,
                    }
                  : displaySelection,
              txSlider: compact ? null : displayTxSlider,
              overlayOpacity: markerOverlayOpacity,
              canvasStatusRow: compact ? null : canvasStatusRowForRender,
              onSpikeCount: skipSpikeAnalysis
                ? undefined
                : (count) => {
                    dispatch(setGpuSpikeCount(count));
                  },
              onSpikeAnalysis: skipSpikeAnalysis
                ? undefined
                : (analysis) => {
                    const presented = presentSpikeAnalysis(
                      analysis as SpikeAnalysis,
                      stableSpikeClassifierRef.current,
                      stableSpikeDecisionRef.current,
                      stableSpikeFloorDbmRef.current,
                      currentFrame?.center_frequency_hz ?? null,
                      {
                        samples: displayWaveform,
                        minFrequencyHz: displayVisualRange.min,
                        maxFrequencyHz: displayVisualRange.max,
                      },
                    );
                    if (!presented) return;
                    stableSpikeFloorDbmRef.current = presented.floorDbm;
                    stableSpikeClassifierRef.current = presented.classifier;
                    stableSpikeDecisionRef.current = presented.isNapt;
                    dispatch(setGpuSpikeAnalysis(presented.analysis));
                  },
              lineColor: fftColorRef.current,
              fillColor: fillColorRef.current,
              isStandby: isStandby,
              removeDcSpike,
            });

            if (!hasRenderedSpectrumFrame) {
              hasPresentedSpectrumFrameRef.current = true;
              setHasRenderedSpectrumFrame(true);
              notifyRenderableFrame(true);
            }
          }

          // Render overlays to 2D HTML canvas instead of WebGPU texture
          if (hasBlockingVisualPlaceholder) {
            clearOverlayCanvas(spectrumOverlayCanvas);
          }

          if (spectrumPatternCanvas) {
            const ctx = getCached2DContext(spectrumPatternCanvas);
            if (ctx) {
              const dpr = getCanvasPixelRatio(
                window.devicePixelRatio || 1,
                canvasResolutionScale,
              );
              const logicalW = spectrumPatternCanvas.width / dpr;
              const logicalH = spectrumPatternCanvas.height / dpr;
              ctx.clearRect(0, 0, logicalW, logicalH);

              if (
                shouldPatternNonHardwareSource &&
                !hasBlockingVisualPlaceholder
              ) {
                const plotLeft = nodePreview ? 0 : FFT_AREA_MIN.x;
                const plotTop = nodePreview ? 0 : FFT_AREA_MIN.y;
                const patternBounds = {
                  x: plotLeft,
                  y: plotTop,
                  width: Math.max(
                    0,
                    logicalW - (nodePreview ? 0 : 40) - plotLeft,
                  ),
                  height: Math.max(
                    0,
                    logicalH -
                      (nodePreview ? 0 : 40 + bottomReservedPx) -
                      plotTop,
                  ),
                };
                drawDiagonalStripePatternOnCanvas(
                  ctx,
                  patternBounds,
                  getSpectrumFillPolygon({
                    bounds: patternBounds,
                    waveform:
                      preparedSpectrum.patternWaveform ?? displayWaveform,
                    dbMin: activeScaleDbMinRef.current,
                    dbMax: activeScaleDbMaxRef.current,
                  }),
                );
              }
            }
          }

          if (spectrumOverlayCanvas && !hasBlockingVisualPlaceholder) {
            const ctx = getCached2DContext(spectrumOverlayCanvas);
            if (ctx) {
              const dpr = getCanvasPixelRatio(
                window.devicePixelRatio || 1,
                canvasResolutionScale,
              );
              const logicalW = spectrumOverlayCanvas.width / dpr;
              const logicalH = spectrumOverlayCanvas.height / dpr;
              ctx.clearRect(0, 0, logicalW, logicalH);

              if (showSpikeOverlay && gpuSpikeAnalysis) {
                const hoveredSpike =
                  hoveredSpikeIndex === null
                    ? null
                    : gpuSpikeAnalysis.spikes.find(
                        (spike) => spike.index === hoveredSpikeIndex,
                      );
                if (hoveredSpike) {
                  const plotLeft = nodePreview ? 0 : FFT_AREA_MIN.x;
                  const plotRight = logicalW - (nodePreview ? 0 : 40);
                  const plotTop = nodePreview ? 0 : FFT_AREA_MIN.y;
                  const plotBottom =
                    logicalH - (nodePreview ? 0 : 40 + bottomReservedPx);
                  const x =
                    plotLeft +
                    ((hoveredSpike.frequencyHz - visualRange.min) /
                      Math.max(1, visualRange.max - visualRange.min)) *
                      (plotRight - plotLeft);
                  const y =
                    plotBottom -
                    ((hoveredSpike.powerDbm - activeScaleDbMinRef.current) /
                      Math.max(
                        1,
                        activeScaleDbMaxRef.current -
                          activeScaleDbMinRef.current,
                      )) *
                      (plotBottom - plotTop);
                  const bandWidth = Math.max(5, logicalW / 180);
                  ctx.save();
                  ctx.fillStyle = "rgba(220, 40, 255, 0.18)";
                  ctx.fillRect(
                    x - bandWidth / 2,
                    plotTop,
                    bandWidth,
                    plotBottom - plotTop,
                  );
                  ctx.fillStyle = "#d800ff";
                  ctx.beginPath();
                  ctx.moveTo(x, Math.max(plotTop, y - 22));
                  ctx.lineTo(x - 7, Math.max(plotTop, y - 8));
                  ctx.lineTo(x + 7, Math.max(plotTop, y - 8));
                  ctx.closePath();
                  ctx.fill();
                  ctx.restore();
                }
              }

              const activeSelection = liveDragSelectionRef.current
                ? {
                    minFrequencyHz: liveDragSelectionRef.current.min,
                    maxFrequencyHz: liveDragSelectionRef.current.max,
                  }
                : selectionOverlayRef.current;
              const activeDemodFocus =
                selectionMode === "range" && activeSelection
                  ? null
                  : liveDragSelectionRef.current
                    ? {
                        centerFrequencyHz:
                          (liveDragSelectionRef.current.min +
                            liveDragSelectionRef.current.max) /
                          2,
                        halfBandwidthHz:
                          (liveDragSelectionRef.current.max -
                            liveDragSelectionRef.current.min) /
                          2,
                        alignment: bandwidthAlignment,
                      }
                    : demodFocusOverlayRef.current;
              const rendersMarkersInWebGpuOverlay =
                !compact && !!markersOverlayRendererRef.current;

              if (
                !rendersMarkersInWebGpuOverlay &&
                !nodePreview &&
                centerFreqRef.current !== undefined
              ) {
                drawMarkersOnContext(
                  ctx,
                  logicalW,
                  logicalH,
                  visualRange,
                  centerFreqRef.current,
                  isDeviceConnected,
                  hardwareSampleRateHz,
                  frequencyRangeRef.current,
                  isIqRecordingActive,
                  compact ? [] : limitMarkers,
                  frontendFftSize,
                  fftWindow,
                  displayTemporalResolution,
                  !currentTxSlider?.visible,
                  bottomReservedPx,
                  compact ? undefined : (canvasStatusRowForRender ?? undefined),
                  1.0,
                  isStandby,
                );
              }

              if (!rendersMarkersInWebGpuOverlay && activeDemodFocus) {
                drawDemodFocusOnContext(
                  ctx,
                  logicalW,
                  logicalH,
                  visualRange,
                  activeDemodFocus,
                  nodePreview,
                  bottomReservedPx,
                  markerOverlayOpacity,
                );
              }

              if (!rendersMarkersInWebGpuOverlay && activeSelection) {
                drawSelectionOverlayOnContext(
                  ctx,
                  logicalW,
                  logicalH,
                  visualRange,
                  activeSelection,
                  nodePreview,
                  bottomReservedPx,
                );
              }

              if (
                shouldDrawZoomMarkersForCanvas(
                  nodePreview,
                  hasBlockingVisualPlaceholder,
                )
              ) {
                drawZoomMarkersOnContext(
                  ctx,
                  logicalW,
                  logicalH,
                  visualRange,
                  frequencyRangeRef.current,
                  bottomReservedPx,
                  markerOverlayOpacity,
                );
              }

              // Draw draggable horizontal power line
              if (powerLineDbRef.current !== null) {
                drawPowerLineOnContext(
                  ctx,
                  logicalW,
                  logicalH,
                  powerLineDbRef.current,
                  activeScaleDbMinRef.current,
                  activeScaleDbMaxRef.current,
                  effectivePowerScaleRef.current,
                  bottomReservedPx,
                  currentTxSlider?.powerDbm ?? null,
                  isPowerLineHeldRef.current,
                );
              }

              // Draw Zoombox if active
              if (zoomboxStateRef.current) {
                drawZoomboxOnContext(
                  ctx,
                  logicalW,
                  logicalH,
                  zoomboxStateRef.current,
                  nodePreview,
                  bottomReservedPx,
                  visualRange,
                );
              }
            }
          }

          // Waterfall render (only push new lines when not paused AND new data is available)
          // Note: Unified FFT system provides its own waterfall texture for instant synchronization
          // This fallback waterfall rendering is kept for compatibility when unified FFT is not available
          if (
            webgpuEnabled &&
            webgpuDeviceRef.current &&
            webgpuFormatRef.current &&
            waterfallGpuCanvas
          ) {
            const dims = waterfallGpuDimsRef.current;
            if (
              shouldRenderWaterfallWithFrameOrRestore(
                !!dims,
                !!currentFrame,
                !!pendingWaterfallRestoreRef.current,
              )
            ) {
              const waterfallDims = dims!;
              const isTxPreviewFrame =
                (currentFrame as any)?.is_tx_preview === true ||
                (currentFrame as any)?.is_mock_tx_preview === true;
              const shouldUpdateWaterfallRow = shouldAppendWaterfallFrame({
                hasNewData,
                isStandby,
                isTxPreviewFrame,
                coversDisplay: preparedSpectrum.coversDisplay,
              });

              // Accretive stores the current viewport in each row. Immutable
              // stores the complete acquisition axis, leaving zoom and pan to
              // the shader so previously captured rows remain navigable.
              // Ensure we have a persistent buffer for the fixed-width data
              if (
                !waterfallCappedBufferRef.current ||
                waterfallCappedBufferRef.current.length !== WATERFALL_BIN_COUNT
              ) {
                waterfallCappedBufferRef.current = new Float32Array(
                  WATERFALL_BIN_COUNT,
                );
              }
              const processed = waterfallCappedBufferRef.current;
              let waterfallBins: Float32Array = processed;

              const immutableHistory = waterfallHistoryFill === "immutable";
              const historyRange = immutableHistory
                ? sourceFrequencyRange
                : displayVisualRange;
              const historySpan = historyRange.max - historyRange.min;
              const visibleSpan = displayVisualRange.max - displayVisualRange.min;
              const historyZoom = immutableHistory && visibleSpan > 0
                ? Math.max(1, historySpan / visibleSpan)
                : 1;
              const historyPan = immutableHistory && historySpan > 0
                ? ((displayVisualRange.min + displayVisualRange.max) -
                    (historyRange.min + historyRange.max)) / (2 * historySpan)
                : 0;
              // Bake only the selected history axis into new rows.
              if (hasNewData) {
                waterfallBins = resolveWaterfallDisplayRow({
                  sourceWaveform: currentWaveform,
                  sourceRange: sourceFrequencyRange,
                  displayRange: historyRange,
                  target: processed,
                  floorDb: activeScaleDbMinRef.current,
                });
              } else if (
                lastWaterfallRowRef.current &&
                lastWaterfallRowRef.current.length === WATERFALL_BIN_COUNT
              ) {
                waterfallBins = lastWaterfallRowRef.current;
              } else {
                waterfallBins = resolveWaterfallDisplayRow({
                  sourceWaveform: currentWaveform,
                  sourceRange: sourceFrequencyRange,
                  displayRange: historyRange,
                  target: processed,
                  floorDb: activeScaleDbMinRef.current,
                });
              }

              if (shouldUpdateWaterfallRow) {
                // Cache the last row for pause state and snapshots
                if (
                  !lastWaterfallRowRef.current ||
                  lastWaterfallRowRef.current.length !== waterfallBins.length
                ) {
                  lastWaterfallRowRef.current = new Float32Array(
                    waterfallBins.length,
                  );
                  copyValidWaterfallRow(
                    waterfallBins,
                    lastWaterfallRowRef.current,
                    null,
                  );
                } else {
                  copyValidWaterfallRow(
                    waterfallBins,
                    lastWaterfallRowRef.current,
                    lastWaterfallRowRef.current,
                  );
                }
              } else {
                // Paused or no new data: keep the last complete row.
                waterfallBins = resolvePausedWaterfallRow({
                  rebuiltRow: waterfallBins,
                  cachedRow: lastWaterfallRowRef.current,
                });
              }

              // Snapshot tracking: maintain a CPU-side copy of the waterfall texture
              // for session persistence. Always 4096 bins wide × RGBA.
              const textureBytesPerRow = WATERFALL_BIN_COUNT * 4;
              const textureByteSize = textureBytesPerRow * waterfallDims.height;
              if (
                !waterfallTextureSnapshotRef.current ||
                waterfallTextureSnapshotRef.current.length !== textureByteSize
              ) {
                const oldSnapshot = waterfallTextureSnapshotRef.current;
                const oldMeta = waterfallTextureMetaRef.current;

                const newSnapshot = createEmptyWaterfallSnapshot(textureByteSize);
                let newWriteRow = 0;

                if (oldSnapshot && oldMeta) {
                  // Repack the circular buffer by display age so the visible history
                  // stays in the same order after a height change. Matches WebGPU logic.
                  repackWaterfallBytes(
                    oldSnapshot,
                    newSnapshot,
                    textureBytesPerRow,
                    oldMeta.height,
                    waterfallDims.height,
                    oldMeta.writeRow,
                  );
                  newWriteRow = Math.min(
                    oldMeta.writeRow,
                    waterfallDims.height - 1,
                  );
                }

                waterfallTextureSnapshotRef.current = newSnapshot;
                waterfallTextureMetaRef.current = {
                  width: WATERFALL_BIN_COUNT,
                  height: waterfallDims.height,
                  writeRow: newWriteRow,
                };
              }
              const meta = waterfallTextureMetaRef.current;
              const snapshot = waterfallTextureSnapshotRef.current;
              const restoreTexture = resolvePendingWaterfallRestore({
                pendingRestore: pendingWaterfallRestoreRef.current,
                shouldUpdateWaterfallRow,
                hasRenderedRestore: restoredWaterfallRef.current,
              });

              // Sync restore data into CPU snapshot so auto-persist
              // doesn't overwrite restored history with an empty buffer.
              if (restoreTexture && meta && snapshot) {
                const restoreBytes = restoreTexture.data;
                const restoreW = restoreTexture.width;
                const restoreH = restoreTexture.height;
                if (
                  restoreW === WATERFALL_BIN_COUNT &&
                  restoreH === waterfallDims.height &&
                  restoreBytes.length === textureByteSize
                ) {
                  // Exact match — bulk copy
                  snapshot.set(restoreBytes);
                } else if (
                  restoreW === WATERFALL_BIN_COUNT &&
                  restoreBytes.length >= restoreW * restoreH * 4
                ) {
                  // Height may differ; repack chronologically to match WebGPU logic.
                  repackWaterfallBytes(
                    restoreBytes,
                    snapshot,
                    textureBytesPerRow,
                    restoreH,
                    waterfallDims.height,
                    restoreTexture.writeRow,
                  );
                }
                meta.writeRow = Math.max(
                  0,
                  Math.min(restoreTexture.writeRow, waterfallDims.height - 1),
                );
              }

              if (
                shouldUpdateWaterfallRow &&
                meta &&
                snapshot &&
                meta.width === WATERFALL_BIN_COUNT
              ) {
                let rowBytes = waterfallRowBytesRef.current;
                if (
                  !rowBytes ||
                  rowBytes.buffer !== waterfallBins.buffer ||
                  rowBytes.byteOffset !== waterfallBins.byteOffset ||
                  rowBytes.byteLength !== waterfallBins.byteLength
                ) {
                  rowBytes = new Uint8Array(
                    waterfallBins.buffer,
                    waterfallBins.byteOffset,
                    waterfallBins.byteLength,
                  );
                  waterfallRowBytesRef.current = rowBytes;
                }
                const row = meta.writeRow;
                const offset = row * textureBytesPerRow;
                snapshot.set(rowBytes, offset);
                const nextWriteRow = row + 1;
                meta.writeRow =
                  nextWriteRow === waterfallDims.height ? 0 : nextWriteRow;
                const now = performance.now();
                if (
                  visualizerMachine &&
                  now - lastVisualizerAutoPersistAtRef.current > 250
                ) {
                  lastVisualizerAutoPersistAtRef.current = now;
                  visualizerMachine.persist(visualizerSessionKey, {
                    waveform: renderWaveformRef.current,
                    waterfallTextureSnapshot: snapshot,
                    waterfallTextureMeta: meta,
                    waterfallBuffer: waterfallBufferRef.current,
                    waterfallDims: waterfallDimsRef.current,
                  });
                }
              }

              const waterfallDevice = webgpuDeviceRef.current;
              const waterfallFormat = webgpuFormatRef.current;
              if (!waterfallDevice || !waterfallFormat) return;

              // Pass only the validated 4096-bin row; no retune interpolation
              // or shifted placeholder row is synthesized here.
              drawWebGPUFIFOWaterfall({
                canvas: waterfallGpuCanvas,
                device: waterfallDevice,
                format: waterfallFormat,
                fftData: waterfallBins,
                fftDataBuffer: undefined,
                fftSize: effectiveFftSize,
                sampleRate: hardwareSampleRateHz,
                centerFrequencyHz: centerFreqRef.current,
                fftMin: activeScaleDbMinRef.current,
                fftMax: activeScaleDbMaxRef.current,
                driftAmount: 0,
                freeze: !shouldUpdateWaterfallRow,
                restoreTexture,
                onReady: () => forceRenderRef.current?.(),
                onRendered: restoreTexture
                  ? () => {
                      if (
                        pendingWaterfallRestoreRef.current === restoreTexture
                      ) {
                        pendingWaterfallRestoreRef.current = null;
                        restoredWaterfallRef.current = false;
                      }
                    }
                  : undefined,
                wfSmooth: wfSmoothEnabledRef.current,
                historyZoom,
                historyPan,
                colormap: colormapRef.current,
                colormapName: waterfallThemeRef.current,
                backgroundColor: waterfallBackgroundColorRef.current,
              });
            } else if (isPaused) {
              const restore = pendingWaterfallRestoreRef.current ?? undefined;
              const FIXED_WATERFALL_BINS = 4096;
              const targetWidth = restore?.width ?? FIXED_WATERFALL_BINS;

              let rowBuffer: Float32Array | null = null;
              if (targetWidth > 0) {
                rowBuffer = lastWaterfallRowRef.current;
                if (!rowBuffer || rowBuffer.length !== targetWidth) {
                  if (
                    !pausedWaterfallRowRef.current ||
                    pausedWaterfallRowRef.current.length !== targetWidth
                  ) {
                    pausedWaterfallRowRef.current = new Float32Array(
                      targetWidth,
                    );
                    pausedWaterfallRowRef.current.fill(-120);
                  } else {
                    pausedWaterfallRowRef.current.fill(-120);
                  }
                  restoredWaterfallRef.current = true;
                }
                rowBuffer = pausedWaterfallRowRef.current;
              }

              if (rowBuffer) {
                drawWebGPUFIFOWaterfall({
                  canvas: waterfallGpuCanvas,
                  device: webgpuDeviceRef.current!,
                  format: webgpuFormatRef.current!,
                  fftData: rowBuffer,
                  fftMin: activeScaleDbMinRef.current,
                  fftMax: activeScaleDbMaxRef.current,
                  driftAmount: 0,
                  freeze: true,
                  restoreTexture: restore,
                  onReady: () => forceRenderRef.current?.(),
                  onRendered: restore
                    ? () => {
                        if (pendingWaterfallRestoreRef.current === restore) {
                          restoredWaterfallRef.current = true;
                        }
                      }
                    : undefined,
                  colormap: colormapRef.current,
                  colormapName: waterfallThemeRef.current,
                  backgroundColor: waterfallBackgroundColorRef.current,
                });
              }
            }
          }
        }
      },
      [
        drawSpectrum,
        drawWebGPUFIFOWaterfall,
        waterfallHistoryFill,
        isPaused,
        retainsFramePresentation,
        invertSpectrum,
        pauseSnapshotEnabled,
        displayTemporalResolution,
        spectrumWebgpuEnabled,
        webgpuEnabled,
        webgpuDeviceRef,
        webgpuFormatRef,
        gridOverlayRendererRef,
        markersOverlayRendererRef,
        isDeviceConnected,
        spectrumGpuCanvasNode,
        waterfallGpuCanvasNode,
        drawLoadingPlaceholder,
        clearOverlayCanvas,
        shouldPatternNonHardwareSource,
        clearSpectrumBackbuffer,
        commitPendingSourcePresentationReset,
        presentationPolicy,
        awaitingDeviceData,
        expectedSourceId,
        frameSourceIdFallback,
        placeholderErrorReason,
        isLoadingPlaceholder,
        deferLoadingPlaceholder,
        hasRenderedSpectrumFrame,
        frontendFftSize,
        readWorkerSpectrum,
        spectrumWorkerConfig,
        spectrumWorkerFallbackRequired,
        notifyRenderableFrame,
        dispatch,
        WATERFALL_PLACEHOLDER_FONT,
        fftFrameRate,
        fftWindow,
        removeDcSpike,
        resetTemporalAveragingState,
        frequencyRange,
        allowNegativeFrequencies,
        deviceProfile?.kind,
        deviceProfile?.is_rtl_sdr,
        deviceBackend,
        deviceName,
        drawMarkersOnContext,
        drawDemodFocusOnContext,
        drawSelectionOverlayOnContext,
        drawZoomMarkersOnContext,
        hardwareSampleRateHz,
        isIqRecordingActive,
        limitMarkers,
        compact,
        nodePreview,
        canvasResolutionScale,
        onSpectrumFrame,
        selectionMode,
        bandwidthAlignment,
        visualizerMachine,
        visualizerSessionKey,
        canvasStatusRowForRender,
        isStandby,
        gpuSpikeAnalysis,
        hoveredSpikeIndex,
      ],
    );

    const onBecomeVisible = useCallback(() => {
      overlayDirtyRef.current.grid = true;
      overlayDirtyRef.current.markers = true;
    }, []);

    const { forceRender } = useFftRenderCoordinator({
      isPaused,
      onRenderFrame,
      onBecomeVisible,
      targetFPS: fftFrameRate,
      forceRenderRef,
      interactionRenderRef,
    });

    useFftCanvasInvalidation({
      displayTemporalResolution,
      previousTemporalResolutionRef,
      pendingWaterfallRestoreRef,
      pausedWaterfallRowRef,
      restoredWaterfallRef,
      waveformFloatRef,
      renderWaveformRef,
      dataRef,
      lastProcessedDataRef,
      lastProcessedFrameSignatureRef,
      fftWindow,
      previousFftWindowRef,
      invalidateSpectrumProcessingCaches,
      isPaused,
      forceRender,
      awaitingDeviceData,
      showSpikeOverlay,
      stableSpikeFloorDbmRef,
      stableSpikeClassifierRef,
      stableSpikeDecisionRef,
      selectionRange,
      overlayDirtyRef,
      deviceBackend,
      deviceName,
      deviceProfileKind: deviceProfile?.kind,
      deviceIsRtlSdr: deviceProfile?.is_rtl_sdr,
      hardwareSampleRateHz,
      limitMarkers,
      markersOverlayRendererRef,
      clearOverlayCanvas,
      spectrumOverlayCanvas: spectrumOverlayCanvasNode,
    });

    const { ensurePausedFrame, hydratePauseSnapshot } = usePauseLogic({
      isPaused: retainsFramePresentation,
      waterfallBufferRef,
      waterfallDimsRef,
      waterfallTextureSnapshotRef,
      waterfallTextureMetaRef,
      pendingWaterfallRestoreRef,
      restoredWaterfallRef,
      dataRef,
      forceRender,
      snapshotScope: visualizerSessionKey,
      enabled: pauseSnapshotEnabled,
      pausedSnapshotRef,
    });
    useLayoutEffect(() => {
      hydratePausedSnapshotRef.current = hydratePauseSnapshot;
    }, [hydratePauseSnapshot]);

    const { recoverPausedWaveform } = usePausedSpectrumRecovery({
      enabled: pauseSnapshotEnabled,
      isPaused: retainsFramePresentation,
      renderWaveformRef,
      spectrumOutputBufferRef,
      lastProcessedFrameRef: lastProcessedDataRef,
      pausedSnapshotRef,
      processIqToDbmSpectrum,
      dbmOffset: effectiveDbmOffsetDb,
      fftSize: frontendFftSize,
      fftWindow,
    });
    useLayoutEffect(() => {
      recoverPausedWaveformRef.current = recoverPausedWaveform;
    }, [recoverPausedWaveform]);

    // Build a serializable snapshot of current visualizer state for session persistence.
    // Includes waveform data, waterfall texture, and dimensional metadata.
    const buildVisualizerSessionSnapshot =
      useCallback((): FFTVisualizerSnapshot | null => {
        const waveform = renderWaveformRef.current ?? waveformFloatRef.current;
        const waterfallTextureSnapshot = waterfallTextureSnapshotRef.current;
        const waterfallTextureMeta = waterfallTextureMetaRef.current;
        const waterfallBuffer = waterfallBufferRef.current;

        if (
          !waveform &&
          !waterfallTextureSnapshot &&
          !waterfallTextureMeta &&
          !waterfallBuffer &&
          !waterfallDimsRef.current
        ) {
          return null;
        }

        return {
          waveform: waveform ? new Float32Array(waveform) : null,
          waterfallTextureSnapshot: waterfallTextureSnapshot
            ? new Uint8Array(waterfallTextureSnapshot)
            : null,
          waterfallTextureMeta: waterfallTextureMeta
            ? { ...waterfallTextureMeta }
            : null,
          waterfallBuffer: waterfallBuffer
            ? new Uint8ClampedArray(waterfallBuffer)
            : null,
          waterfallDims: waterfallDimsRef.current
            ? { ...waterfallDimsRef.current }
            : null,
        };
      }, []);

    // Restore visualizer state from a previously saved snapshot.
    // Handles three data formats: waveform, legacy waterfall buffer, and WebGPU texture snapshot.
    const restoreVisualizerSessionSnapshot = useCallback(
      (snapshot: FFTVisualizerSnapshot | null) => {
        if (!snapshot) {
          return false;
        }

        let restored = false;

        if (snapshot.waveform && snapshot.waveform.length > 0) {
          const waveform = new Float32Array(snapshot.waveform);
          renderWaveformRef.current = waveform;
          waveformFloatRef.current = new Float32Array(snapshot.waveform);
          restored = true;
        }

        // Legacy waterfall buffer path (2D canvas mode)
        if (snapshot.waterfallBuffer && snapshot.waterfallDims) {
          waterfallBufferRef.current = new Uint8ClampedArray(
            snapshot.waterfallBuffer,
          );
          waterfallDimsRef.current = { ...snapshot.waterfallDims };
          restored = true;
        }

        // WebGPU texture snapshot path (modern mode)
        if (
          snapshot.waterfallTextureSnapshot &&
          snapshot.waterfallTextureMeta
        ) {
          waterfallTextureSnapshotRef.current = new Uint8Array(
            snapshot.waterfallTextureSnapshot,
          );
          waterfallTextureMetaRef.current = {
            ...snapshot.waterfallTextureMeta,
          };
          pendingWaterfallRestoreRef.current = {
            data: new Uint8Array(snapshot.waterfallTextureSnapshot),
            width: snapshot.waterfallTextureMeta.width,
            height: snapshot.waterfallTextureMeta.height,
            writeRow: snapshot.waterfallTextureMeta.writeRow,
          };
          restoredWaterfallRef.current = false;
          restored = true;
        }

        return restored;
      },
      [],
    );

    const _persistVisualizerSession = useCallback(() => {
      if (!visualizerMachine) {
        return;
      }

      visualizerMachine.persist(
        visualizerSessionKey,
        buildVisualizerSessionSnapshot(),
      );
    }, [
      buildVisualizerSessionSnapshot,
      visualizerMachine,
      visualizerSessionKey,
    ]);

    const clearLocalVisualizerSession = useCallback(() => {
      cleanupWebGPUFIFOWaterfall();
      waterfallBufferRef.current = null;
      waterfallCappedBufferRef.current = null;
      waterfallTextureSnapshotRef.current = null;
      waterfallTextureMetaRef.current = null;
      lastWaterfallRowRef.current = null;
      pausedWaterfallRowRef.current = null;
      pendingWaterfallRestoreRef.current = null;
      restoredWaterfallRef.current = false;
      lastProcessedDataRef.current = null;
      lastProcessedFrameSignatureRef.current = null;
      renderWaveformRef.current = null;
      waveformFloatRef.current = null;
      fullChannelWaveformRef.current = null;
      fullChannelRangeRef.current = null;
      frameBufferRef.current = [];
      resetTemporalAveragingState();
      clearOverlayCanvas(spectrumPatternCanvasRef.current);
      clearOverlayCanvas(waterfallOverlayCanvasNode);
    }, [
      cleanupWebGPUFIFOWaterfall,
      clearOverlayCanvas,
      resetTemporalAveragingState,
      waterfallOverlayCanvasNode,
    ]);

    useLayoutEffect(() => {
      const previousSessionKey = activeVisualizerSessionKeyRef.current;
      if (previousSessionKey === visualizerSessionKey) {
        return;
      }

      visualizerMachine?.persist(
        previousSessionKey,
        buildVisualizerSessionSnapshot(),
      );
      activeVisualizerSessionKeyRef.current = visualizerSessionKey;

      // Switching sources is a presentation handoff, not a disconnect. Reset
      // processing state so samples cannot blend across devices, while leaving
      // the current GPU surfaces painted until a saved target presentation or
      // its first live frame is ready to replace them.
      lastProcessedDataRef.current = null;
      lastProcessedFrameSignatureRef.current = null;
      lastWaterfallRowRef.current = null;
      pausedWaterfallRowRef.current = null;
      frameBufferRef.current = [];
      resetTemporalAveragingState();

      const targetSnapshot = visualizerMachine?.restore(visualizerSessionKey) ?? null;
      const restoredFromMachine = restoreVisualizerSessionSnapshot(targetSnapshot);
      restoredVisualizerSessionKeyRef.current =
        targetSnapshot?.waterfallTextureSnapshot || targetSnapshot?.waterfallBuffer
          ? visualizerSessionKey
          : null;
      // Defer GPU wipe until a replacement frame commits — including standby
      // handoffs. Immediate clearLocalVisualizerSession flashed black under
      // STANDBY while the one-shot preview was still in flight.
      if (!restoredFromMachine) {
        // Any pending upload still belongs to the source we just left.
        pendingWaterfallRestoreRef.current = null;
        restoredWaterfallRef.current = false;
      }
      pendingSourcePresentationResetRef.current = !restoredFromMachine;
      if (restoredFromMachine) {
        forceRenderRef.current?.();
      }
    }, [
      buildVisualizerSessionSnapshot,
      clearLocalVisualizerSession,
      isStandby,
      resetTemporalAveragingState,
      restoreVisualizerSessionSnapshot,
      visualizerMachine,
      visualizerSessionKey,
    ]);

    // Hotplug can reconnect to the same source id, so a session-key change is
    // not enough to protect against presenting old I/Q. This explicit epoch
    // clears CPU history, the circular waterfall texture, and both WebGPU
    // presentation surfaces before the replacement stream's first frame.
    useEffect(() => {
      if (lastWebGpuStreamResetEpochRef.current === webGpuStreamResetEpoch) {
        return;
      }
      lastWebGpuStreamResetEpochRef.current = webGpuStreamResetEpoch;
      // An epoch advance is a stream boundary; the resume latch must not outlive
      // it (a same-source paused frame is preserved separately below).
      resumeRetentionRef.current = false;
      // A same-source reconnect advances the epoch but is not an ownership
      // boundary. A paused canvas holds the only copy of its frozen frame, so
      // the epoch clear must not discard it — otherwise the paused repaint has
      // nothing to restore and the canvas flatlines.
      const preserveRetainedPaused = shouldPreserveRetainedPaused();
      const retainedWaveform = preserveRetainedPaused
        ? renderWaveformRef.current
        : null;
      const retainedWaveformFloat = preserveRetainedPaused
        ? waveformFloatRef.current
        : null;
      const retainedProcessedFrame = preserveRetainedPaused
        ? lastProcessedDataRef.current
        : null;
      const retainedProcessedSignature = preserveRetainedPaused
        ? lastProcessedFrameSignatureRef.current
        : null;

      visualizerMachine?.clear(visualizerSessionKey);
      restoredVisualizerSessionKeyRef.current = null;
      clearLocalVisualizerSession();

      if (preserveRetainedPaused) {
        renderWaveformRef.current = retainedWaveform;
        waveformFloatRef.current = retainedWaveformFloat;
        lastProcessedDataRef.current = retainedProcessedFrame;
        lastProcessedFrameSignatureRef.current = retainedProcessedSignature;
      }

      lastIncomingFrameRef.current = null;
      // A paused canvas is still renderable: the paused recovery path repaints
      // a waveform from the snapshot / retained frame. Flipping this to false
      // while paused strands the canvas under a loading placeholder (or blank)
      // because no live frame will arrive to flip it back until resume.
      if (!isPaused) {
        setHasRenderedSpectrumFrame(false);
        hasPresentedSpectrumFrameRef.current = false;
        notifyRenderableFrame(false);
      }
      clearSpectrumBackbuffer();
      forceRenderRef.current?.();
    }, [
      clearLocalVisualizerSession,
      clearSpectrumBackbuffer,
      notifyRenderableFrame,
      shouldPreserveRetainedPaused,
      visualizerMachine,
      visualizerSessionKey,
      webGpuStreamResetEpoch,
      isPaused,
    ]);

    // Effect: On mount: restore visualizer state from machine if available.
    // On unmount: persist current state to machine and cleanup resources.
    useEffect(() => {
      const restoredFromMachine = canRestoreVisualizerSession
        ? restoreVisualizerSessionSnapshot(
            latestVisualizerMachineRef.current?.restore(
              latestVisualizerSessionKeyRef.current,
            ) ?? null,
          )
        : false;
      if (restoredFromMachine) {
        forceRenderRef.current?.();
      }

      return () => {
        latestVisualizerMachineRef.current?.persist(
          latestVisualizerSessionKeyRef.current,
          buildVisualizerSessionSnapshot(),
        );
        cleanupSpectrum();
        cleanupWebGPUFIFOWaterfall();
      };
    }, [
      buildVisualizerSessionSnapshot,
      canRestoreVisualizerSession,
      cleanupWebGPUFIFOWaterfall,
      cleanupSpectrum,
      restoreVisualizerSessionSnapshot,
    ]);

    // Effect: When hardware frequency range changes, update the one universal
    // presentation range. Pause affects delivery only; it never owns another
    // center frequency or delays the graph axis until a replacement frame.
    useEffect(() => {
      const prevRange = frequencyRangeRef.current;
      const rangesMatch =
        renderableFrequencyRange &&
        prevRange &&
        renderableFrequencyRange.min === prevRange.min &&
        renderableFrequencyRange.max === prevRange.max;
      if (rangesMatch) {
        gestureRangeEchoTrackerRef.current?.consume(renderableFrequencyRange);
      } else if (
        renderableFrequencyRange &&
        gestureRangeEchoTrackerRef.current?.consume(renderableFrequencyRange)
      ) {
        // Stale echo of our own scroll/drag burst behind the live ref: the
        // gesture already advanced past this window, so adopting it would
        // rewind the gesture base and the next tick would publish a backward
        // window (viewport jumps back, then re-advances). Keep the live ref;
        // the converged echo is a no-op when it lands.
        return;
      }
      frequencyRangeRef.current = renderableFrequencyRange;

      if (
        renderableFrequencyRange &&
        prevRange &&
        (prevRange.min !== renderableFrequencyRange.min ||
          prevRange.max !== renderableFrequencyRange.max) &&
        shouldClearSpectrumWaveformForRangeChange({ isPaused })
      ) {
        lastProcessedDataRef.current = null;
        lastProcessedFrameSignatureRef.current = null;
        frameBufferRef.current = [];
        renderWaveformRef.current = null;
        waveformFloatRef.current = null;
        fullChannelWaveformRef.current = null;
        fullChannelRangeRef.current = null;
      }

      if (isPaused) {
        forceRender();
      }
    }, [renderableFrequencyRange, isPaused, forceRender]);

    // Effect: Tracks when new data frames arrive while paused.
    // Frame arrival is an imperative notification; the live (non-paused) case
    // is already handled by useFFTAnimation's rAF loop. This avoids a polling
    // timer and keeps the update outside React state.
    useEffect(() => {
      if (!isPaused) return;

      return subscribeFrameArrivals(() => {
        const currentData = dataRef.current;
        const currentFrame = getLatestLiveFrame(currentData);
        const hasData = !!(
          currentFrame &&
          (currentFrame.iq_data ||
            (currentFrame as any).waveform ||
            (currentFrame as any).data)
        );

        if (hasData && currentFrame !== lastIncomingFrameRef.current) {
          lastIncomingFrameRef.current = currentFrame;
          forceRender();
        }
      });
    }, [dataRef, isPaused, forceRender]);

    // Effect: Manages canvas dimensions, DPR scaling, and overlay dirty flags on resize.
    // Uses both window resize event and ResizeObserver for container changes.
    useEffect(() => {
      // Use the state value directly as a fallback — the ref may not be
      // synced yet when this effect first runs after a canvas mount.
      const gpuCanvas = spectrumGpuCanvasRef.current ?? spectrumGpuCanvasNode;

      const handleResize = () => {
        const dpr = getCanvasPixelRatio(
          window.devicePixelRatio || 1,
          canvasResolutionScale,
        );

        // Use offsetWidth/offsetHeight instead of getBoundingClientRect() —
        // getBoundingClientRect() returns post-CSS-transform visual dimensions,
        // but React Flow applies transform: scale(zoom) to the viewport. Using
        // offset* gives us the actual CSS layout dimensions the canvas needs.
        const getLayoutSize = (el: HTMLElement | null | undefined) => {
          if (!el) return null;
          const w = el.offsetWidth;
          const h = el.offsetHeight;
          if (w > 0 && h > 0) return { width: w, height: h };
          return null;
        };

        const spectrumRect =
          getLayoutSize(gpuCanvas?.parentElement) ??
          getLayoutSize(spectrumContainerRef.current);
        const waterfallRect = getLayoutSize(
          waterfallGpuCanvasRef.current?.parentElement,
        );

        if (spectrumRect && spectrumOverlayCanvasRef.current) {
          const canvas = spectrumOverlayCanvasRef.current;
          const targetW = spectrumRect.width * dpr;
          const targetH = spectrumRect.height * dpr;
          if (resizeCanvasBackingStore(canvas, targetW, targetH)) {
            canvas.style.width = `${spectrumRect.width}px`;
            canvas.style.height = `${spectrumRect.height}px`;
            getCached2DContext(canvas)?.setTransform(dpr, 0, 0, dpr, 0, 0);
          }
        }

        if (spectrumRect && spectrumPatternCanvasRef.current) {
          const canvas = spectrumPatternCanvasRef.current;
          const targetW = spectrumRect.width * dpr;
          const targetH = spectrumRect.height * dpr;
          if (resizeCanvasBackingStore(canvas, targetW, targetH)) {
            canvas.style.width = `${spectrumRect.width}px`;
            canvas.style.height = `${spectrumRect.height}px`;
            getCached2DContext(canvas)?.setTransform(dpr, 0, 0, dpr, 0, 0);
          }
        }

        if (spectrumRect && spectrumWebgpuEnabled && gpuCanvas) {
          const targetW = Math.max(1, Math.round(spectrumRect.width * dpr));
          const targetH = Math.max(1, Math.round(spectrumRect.height * dpr));
          if (resizeCanvasBackingStore(gpuCanvas, targetW, targetH)) {
            gpuCanvas.style.width = `${spectrumRect.width}px`;
            gpuCanvas.style.height = `${spectrumRect.height}px`;
          }

          spectrumWidthRef.current = spectrumRect.width;
          spectrumHeightRef.current = spectrumRect.height;
          overlayDirtyRef.current.grid = true;
          overlayDirtyRef.current.markers = true;
        }

        if (waterfallRect && waterfallOverlayCanvasRef.current) {
          const canvas = waterfallOverlayCanvasRef.current;
          const targetW = waterfallRect.width * dpr;
          const targetH = waterfallRect.height * dpr;
          if (resizeCanvasBackingStore(canvas, targetW, targetH)) {
            canvas.style.width = `${waterfallRect.width}px`;
            canvas.style.height = `${waterfallRect.height}px`;
            getCached2DContext(canvas)?.setTransform(dpr, 0, 0, dpr, 0, 0);
          }
        }

        if (waterfallRect && waterfallGpuCanvasRef.current) {
          const canvas = waterfallGpuCanvasRef.current;
          const waterfallDpr = smootherWaterfall
            ? Math.min(dpr, 2048 / waterfallRect.width)
            : dpr;
          const targetW = Math.max(1, Math.round(waterfallRect.width * waterfallDpr));
          const targetH = Math.max(1, Math.round(waterfallRect.height * waterfallDpr));
          if (resizeCanvasBackingStore(canvas, targetW, targetH)) {
            canvas.style.width = `${waterfallRect.width}px`;
            canvas.style.height = `${waterfallRect.height}px`;
          }

          const marginX = Math.round(40 * waterfallDpr);
          const marginY = Math.round(8 * waterfallDpr);
          const displayWidth = Math.max(
            1,
            Math.round(waterfallRect.width * waterfallDpr - marginX * 2),
          );
          const displayHeight = Math.max(
            1,
            Math.round(waterfallRect.height * waterfallDpr - marginY * 2),
          );
          if (waterfallDataWidthRef.current !== displayWidth) {
            waterfallDataWidthRef.current = displayWidth;
          }
          const dataWidth = waterfallDataWidthRef.current;
          waterfallGpuDimsRef.current = {
            width: dataWidth,
            height: displayHeight,
          };
        }

        if (isPaused) {
          ensurePausedFrame();
        }

        forceRenderRef.current?.();
      };

      handleResize();
      window.addEventListener("resize", handleResize);

      const resizeObserver = new ResizeObserver(() => handleResize());
      const spectrumParent = gpuCanvas?.parentElement;
      const waterfallParent = waterfallGpuCanvasRef.current?.parentElement;
      if (spectrumParent) resizeObserver.observe(spectrumParent);
      if (waterfallParent) resizeObserver.observe(waterfallParent);
      // Also observe the spectrumContainerRef itself — in nodePreview mode
      // the canvas parent may not be available when the effect first runs
      // (React Flow defers node layout), so we watch the container directly.
      const containerEl = spectrumContainerRef.current;
      if (containerEl && containerEl !== spectrumParent) {
        resizeObserver.observe(containerEl);
      }

      return () => {
        window.removeEventListener("resize", handleResize);
        resizeObserver.disconnect();
      };
    }, [
      spectrumWebgpuEnabled,
      isPaused,
      ensurePausedFrame,
      spectrumGpuCanvasNode,
      spectrumOverlayCanvasNode,
      spectrumPatternCanvasRef,
      waterfallGpuCanvasNode,
      waterfallOverlayCanvasNode,
      canvasResolutionScale,
      smootherWaterfall,
    ]);

    // Effect: Periodic memory cleanup (every 30s). Returns oversized buffers to pool
    // and clears stale waveform data. Skips cleanup when paused to preserve snapshot state.
    useEffect(() => {
      const cleanupInterval = setInterval(() => {
        if (isPaused) return;

        if (waterfallBufferRef.current && waterfallDimsRef.current) {
          const { width, height } = waterfallDimsRef.current;
          const expectedSize = width * height * 4;
          if (waterfallBufferRef.current.length > expectedSize * 1.5) {
            returnBufferToPool(waterfallBufferRef.current);
            waterfallBufferRef.current = getBufferFromPool(expectedSize);
          }
        }

        const currentFrameForCleanup = getLatestLiveFrame(dataRef.current);
        if (
          waveformFloatRef.current &&
          !currentFrameForCleanup?.iq_data &&
          !(currentFrameForCleanup as any)?.waveform &&
          !(currentFrameForCleanup as any)?.data
        ) {
          waveformFloatRef.current = null;
        }
      }, 30000);

      return () => clearInterval(cleanupInterval);
    }, [
      dataRef,
      waterfallDimsRef,
      returnBufferToPool,
      getBufferFromPool,
      isPaused,
    ]);

    // Effect: When paused with WebGPU becoming ready, trigger a render to show
    // the restored/snapshot state on the newly initialized canvas.
    useEffect(() => {
      if (!isPaused) return;
      if (!webgpuEnabled) return;
      if (!webgpuDeviceRef.current || !webgpuFormatRef.current) return;
      forceRender();
    }, [isPaused, webgpuEnabled, forceRender]);

    // Effect: When visualization parameters change (dB limits, zoom),
    // mark overlays dirty and trigger paused re-render to update immediately.
    // Pan is ref-driven during gestures; syncing Redux pan here re-marked
    // overlays on every coalesced publish and duplicated rAF overlay work.
    useEffect(() => {
      overlayDirtyRef.current.grid = true;
      overlayDirtyRef.current.markers = true;
      if (isPaused) {
        forceRender();
      }
    }, [vizDbMin, vizDbMax, currentVizZoom, isPaused, forceRender]);

    // Effect: Handles power scale (dB vs dBm) switches separately for immediate updates.
    // Preserves render buffers to redraw from existing IQ frame rather than showing blank.
    useEffect(() => {
      if (previousPowerScaleRef.current === effectivePowerScale) {
        return;
      }
      previousPowerScaleRef.current = effectivePowerScale;
      lastProcessedDataRef.current = null;
      lastProcessedFrameSignatureRef.current = null;
      lastRenderedPowerScaleRef.current = null;
      // Keep render buffers intact so the new power scale can redraw immediately
      // from the existing live IQ frame instead of flashing a blank placeholder.
      overlayDirtyRef.current.grid = true;
      overlayDirtyRef.current.markers = true;
      if (isPaused) {
        forceRender();
      }
    }, [effectivePowerScale, isPaused, forceRender]);

    const lastExpectedSourceIdRef = useRef<string | null | undefined>(
      expectedSourceId,
    );

    // Reject cached processing state as soon as the expected source changes,
    // but retain the already-painted presentation until the target source
    // supplies its first frame. The delayed loading placeholder remains the
    // fallback for a slow handoff instead of becoming a mandatory middle step.
    useEffect(() => {
      if (expectedSourceId !== lastExpectedSourceIdRef.current) {
        lastExpectedSourceIdRef.current = expectedSourceId;
        // A source change is an ownership boundary: never carry a resume-held
        // frame from the previous source into the new one.
        resumeRetentionRef.current = false;
        lastProcessedDataRef.current = null;
        lastProcessedFrameSignatureRef.current = null;
        lastRenderableFrameRef.current = null;
        lastPausedFrameSourceIdRef.current = null;
        frameBufferRef.current = [];
        fullChannelWaveformRef.current = null;
        fullChannelRangeRef.current = null;
        overlayDirtyRef.current.grid = true;
        overlayDirtyRef.current.markers = true;
        forceRender();
      }
    }, [expectedSourceId, forceRender]);

    // Effect: When FFT size changes, drop the cached processed frame so the
    // next render recomputes at the newly selected resolution.
    useEffect(() => {
      if (previousFftSizeRef.current === effectiveFftSize) {
        return;
      }

      previousFftSizeRef.current = effectiveFftSize;
      lastProcessedDataRef.current = null;
      lastProcessedFrameSignatureRef.current = null;
      pendingFftSizeChangeRef.current = true;
      if (isPaused) {
        forceRender();
      }
    }, [effectiveFftSize, isPaused, forceRender]);

    const buildSnapshotData = useCallback(
      (options?: SnapshotDataOptions): SnapshotData | null => {
        const waveform = renderWaveformRef.current;
        const frequencyRangeCurrent = frequencyRangeRef.current;
        if (!waveform || waveform.length === 0 || !frequencyRangeCurrent) {
          return null;
        }

        const includeWaterfall = options?.includeWaterfall ?? true;
        const copyWaveforms = options?.copyWaveforms ?? true;

        return {
          waveform: copyWaveforms ? new Float32Array(waveform) : waveform,
          fullChannelWaveform:
            shouldAccumulateFullChannelWaveform({
              isRtlSdr,
              deviceKind: deviceProfile?.kind,
              backend: deviceBackend,
              deviceName,
            }) && fullChannelWaveformRef.current
              ? copyWaveforms
                ? new Float32Array(fullChannelWaveformRef.current)
                : fullChannelWaveformRef.current
              : null,
          frequencyRange: { ...frequencyRangeCurrent },
          dbMin: roundDbValue(vizDbMinRef.current),
          dbMax: roundDbValue(vizDbMaxRef.current),
          powerScale: effectivePowerScaleRef.current,
          fftSize: effectiveFftSize,
          fftWindow: fftWindow ?? "Rectangular",
          centerFrequencyHz: centerFreqRef.current,
          isDeviceConnected,
          vizZoom: vizZoomRef.current,
          vizPanOffset: vizPanOffsetRef.current,
          waterfallTextureSnapshot:
            includeWaterfall && waterfallTextureSnapshotRef.current
              ? new Uint8Array(waterfallTextureSnapshotRef.current)
              : null,
          waterfallTextureMeta:
            includeWaterfall && waterfallTextureMetaRef.current
              ? { ...waterfallTextureMetaRef.current }
              : null,
          waterfallBuffer:
            includeWaterfall && waterfallBufferRef.current
              ? new Uint8ClampedArray(waterfallBufferRef.current)
              : null,
          waterfallDims:
            includeWaterfall && waterfallDimsRef.current
              ? { ...waterfallDimsRef.current }
              : null,
          webgpuEnabled,
          hardwareSampleRateHz,
          isIqRecordingActive,
          colormap: colormap || [],
          demodFocusOverlay: demodFocusOverlayRef.current,
          activeSignalArea: _activeSignalArea,
          nonHardwarePattern: shouldPatternNonHardwareSource,
        };
      },
      [
        colormap,
        effectiveFftSize,
        fftWindow,
        hardwareSampleRateHz,
        isDeviceConnected,
        isIqRecordingActive,
        isRtlSdr,
        webgpuEnabled,
        deviceBackend,
        deviceName,
        deviceProfile?.kind,
        deviceProfile?.is_rtl_sdr,
        shouldPatternNonHardwareSource,
        _activeSignalArea,
      ],
    );

    const getCompositeSnapshot = useCallback(() => {
      const spectrumCanvas = spectrumGpuCanvasRef.current;
      const waterfallCanvas = waterfallGpuCanvasRef.current;

      if (!spectrumCanvas) {
        return null;
      }

      const width = spectrumCanvas.width;
      const waterfallHeight = waterfallCanvas?.height ?? 0;
      const height = spectrumCanvas.height + waterfallHeight;
      const compositeCanvas = document.createElement("canvas");
      compositeCanvas.width = width;
      compositeCanvas.height = height;
      const ctx = getCached2DContext(compositeCanvas);
      if (!ctx) {
        return null;
      }

      const srcSpectrum =
        (spectrumCanvas as any)._lastFrameCanvas || spectrumCanvas;
      ctx.drawImage(srcSpectrum, 0, 0);
      if (spectrumPatternCanvasRef.current) {
        ctx.save();
        ctx.globalCompositeOperation = "difference";
        ctx.drawImage(spectrumPatternCanvasRef.current, 0, 0);
        ctx.restore();
      }
      if (waterfallCanvas) {
        const srcWaterfall =
          (waterfallCanvas as any)._lastFrameCanvas || waterfallCanvas;
        ctx.drawImage(srcWaterfall, 0, spectrumCanvas.height);
        if (waterfallOverlayCanvasRef.current) {
          ctx.save();
          ctx.globalCompositeOperation = "difference";
          ctx.drawImage(
            waterfallOverlayCanvasRef.current,
            0,
            spectrumCanvas.height,
          );
          ctx.restore();
        }
      }

      return {
        dataUrl: compositeCanvas.toDataURL("image/png"),
        width,
        height,
      };
    }, [spectrumWebgpuEnabled, webgpuEnabled]);

    const getFastSnapshotCanvas = useCallback(
      (target: "spectrum" | "waterfall") => {
        const sourceCanvas =
          target === "spectrum"
            ? spectrumGpuCanvasRef.current
            : waterfallGpuCanvasRef.current;
        if (!sourceCanvas) return null;

        const source = (sourceCanvas as any)._lastFrameCanvas || sourceCanvas;
        const overlayCanvas =
          target === "spectrum"
            ? spectrumPatternCanvasRef.current
            : waterfallOverlayCanvasRef.current;
        if (!overlayCanvas) return source;

        const compositeCanvas = document.createElement("canvas");
        compositeCanvas.width = source.width;
        compositeCanvas.height = source.height;
        const context = getCached2DContext(compositeCanvas);
        if (!context) return source;

        context.drawImage(source, 0, 0);
        context.save();
        context.globalCompositeOperation = "difference";
        context.drawImage(overlayCanvas, 0, 0);
        context.restore();
        return compositeCanvas;
      },
      [getCached2DContext],
    );

    useImperativeHandle(
      ref,
      () => ({
        getSpectrumCanvas: () => spectrumGpuCanvasRef.current,
        getWaterfallCanvas: () => waterfallGpuCanvasRef.current,
        getFastSnapshotCanvas,
        getSpectrumOverlayCanvas: () => spectrumOverlayCanvasRef.current,
        getWaterfallOverlayCanvas: () => waterfallOverlayCanvasRef.current,
        triggerSnapshotRender: () => {
          forceRender();
        },
        getSnapshotData: buildSnapshotData,
        getCompositeSnapshot,
      }),
      [
        spectrumWebgpuEnabled,
        webgpuEnabled,
        buildSnapshotData,
        getCompositeSnapshot,
        getFastSnapshotCanvas,
      ],
    );

    return (
      <Suspense fallback={<div>Loading FFT visualization…</div>}>
        {nodePreview ? (
          <NodePreviewLayout
            $rightRailWidth={nodePreviewRightRailWidth}
            $rightRailGap={nodePreviewRightRailGap}
          >
            <NodePreviewCanvasWrapper
              ref={spectrumContainerRef}
              style={NODE_PREVIEW_BACKGROUND_STYLE}
            >
              {canvasPlaceholderState && (
                <CanvasPlaceholder state={canvasPlaceholderState} />
              )}
              {!isInitializingWebGPU && (
                <CanvasLayer
                  ref={setSpectrumGpuCanvasNode}
                  id="fft-spectrum-canvas-webgpu"
                  data-spectrum-compute-backend={
                    spectrumWorkerBackend ??
                    (spectrumWorkerFallbackRequired ? "cpu-fallback" : "pending")
                  }
                  data-testid="fft-spectrum-gpu-canvas"
                />
              )}
              <SpectrumPatternCanvasLayer
                ref={spectrumPatternCanvasRef}
                id="fft-spectrum-canvas-pattern"
                data-testid="fft-spectrum-pattern-overlay"
              />
              <CanvasLayer
                ref={_setSpectrumOverlayCanvasNode}
                id="fft-spectrum-canvas-overlay"
                data-testid="fft-spectrum-marker-overlay"
                style={{ zIndex: 3 }}
              />
              {floorLinePercent !== null && (
                <FloorLineOverlay
                  style={
                    {
                      "--floor-line-top": `${floorLinePercent}%`,
                    } as React.CSSProperties
                  }
                />
              )}
            </NodePreviewCanvasWrapper>
            {!hideNodePreviewVfo && (
              <Vfo
                visualState="compact"
                drawingType="dom"
                orientation="bottom"
                frequencyRange={frequencyRange}
                centerFrequencyHz={(frequencyRange.min + frequencyRange.max) / 2}
                data-testid="fft-node-mini-vfo"
                data-center={nodePreviewMiniVfoMetrics?.center}
                style={{ height: 42, flex: "0 0 42px" }}
              />
            )}
            <NodePreviewInfoRail
              $paired={Boolean(nodePreviewRightRailWidth)}
              data-testid="fft-node-info-rail"
            >
            <NodePreviewSelectionBar
              $paired={Boolean(nodePreviewRightRailWidth)}
              data-testid="fft-node-selection-bar"
              data-has-selection={
                nodePreviewSelectionBarLabels ? "true" : "false"
              }
            >
              {nodePreviewSelectionBarLabels ? (
                <>
                  <span data-testid="fft-node-stats-selection">
                    Center: {nodePreviewSelectionBarLabels.center}
                  </span>
                  <span>
                    Bandwidth: {nodePreviewSelectionBarLabels.bandwidth}
                  </span>
                </>
              ) : (
                <span data-testid="fft-node-stats-selection">
                  No current bandwidth selection
                </span>
              )}
            </NodePreviewSelectionBar>
            <NodePreviewStatsMeta
              $paired={Boolean(nodePreviewRightRailWidth)}
              data-testid="fft-node-stats-meta"
            >
              <span>FFT Size: {effectiveFftSize.toLocaleString()}</span>
              <span>
                Sample Rate:{" "}
                {formatFrequency(
                  hardwareSampleRateHz ??
                    frequencyRange.max - frequencyRange.min,
                  {
                    showUnits: true,
                    precisionMHz: 3,
                    precisionGHz: 3,
                    precisionKHz: 3,
                  },
                ).replace(/(\d)(?=[A-Za-z])/g, "$1 ")}
              </span>
              <span>{deviceName || placeholderSourceLabel || "Unknown"}</span>
            </NodePreviewStatsMeta>
            </NodePreviewInfoRail>
          </NodePreviewLayout>
        ) : (
          <VisualizerContainer
            style={compact ? COMPACT_VISUALIZER_STYLE : EMPTY_STYLE}
          >
            <VisualizerContent
              style={compact ? COMPACT_VISUALIZER_CONTENT_STYLE : EMPTY_STYLE}
            >
              <SpectrumSection>
                {!compact && (
                  <SectionTitleRow>
                    <SectionTitle>FFT Signal Display</SectionTitle>
                    {headerActionContent && (
                      <SectionTitleActions
                        data-disabled={
                          !!canvasPlaceholderState &&
                          canvasPlaceholderState.kind !== "top-bar"
                        }
                      >
                        {headerActionContent}
                      </SectionTitleActions>
                    )}
                  </SectionTitleRow>
                )}
                {!nodePreview &&
                  showNativeClassifier &&
                  nativeClassifierSidebarTarget &&
                  createPortal(
                    <>
                      <RetryableMlFeature
                        label="Native classifier"
                        loader={loadNativeClassifierPanel}
                        componentProps={{
                          result: nativeShadowResult,
                          resultState: nativeShadowResultState,
                          legacy: gpuSpikeAnalysis
                            ? {
                                isNapt: gpuSpikeAnalysis.isNapt,
                                confidence: gpuSpikeAnalysis.confidence,
                              }
                            : null,
                          captureAvailable:
                            nativeCaptureAvailable &&
                            nativeCaptureConfig !== null,
                          captureActive: nativeCaptureUi.active,
                          captureFrameCount: nativeCaptureUi.frameCount,
                          captureStatus:
                            nativeCaptureUi.status ||
                            (!nativeCaptureAvailable
                              ? nativeCaptureBlockReason
                              : ""),
                          captureTimestampDiagnostic:
                            nativeCaptureTimestampDiagnostic,
                          captureDownloads: nativeCaptureDownloads,
                          captureDownloadsPersisted:
                            latestPersistedNativeClassifierDownload !== null,
                          sessionToken: nativeClassifierSessionToken,
                          onToggleCapture: toggleNativeCapture,
                          onExportCapture: exportNativeCapture,
                          onClearCapture: clearNativeCaptureExport,
                          onAnnotationsChange: updateNativeCaptureAnnotations,
                          canonicalChannels: nativeClassifierCanonicalChannels,
                          activeStreamId: nativeClassifierActiveStreamId,
                          onModel: (
                            model: NativeClassifier.NativeModel | null,
                          ) => {
                            nativeModelRef.current = model;
                            setNativeModel(model);
                            setNativeShadowResult(null);
                          },
                        }}
                      />
                      {nativeShadowError &&
                        !compact &&
                        showNativeClassifier && (
                          <div
                            role="status"
                            style={{
                              padding: "4px 10px",
                              color: nativeShadowError.startsWith(
                                "Insufficient evidence:",
                              )
                                ? "var(--color-warning, #b7791f)"
                                : "#ff9988",
                              fontFamily: "monospace",
                              fontSize: 11,
                            }}
                          >
                            {nativeShadowError.startsWith(
                              "Insufficient evidence:",
                            )
                              ? nativeShadowError
                              : `Native shadow classifier unavailable: ${nativeShadowError}`}
                          </div>
                        )}
                    </>,
                    nativeClassifierSidebarTarget,
                  )}
                <SpectrumRow>
                  <CanvasWrapper
                    ref={spectrumContainerRef}
                    onDoubleClick={onCenterFrequencyDoubleClick}
                  >
                    {canvasPlaceholderState && (
                      <CanvasPlaceholder state={canvasPlaceholderState} />
                    )}
                    {!isInitializingWebGPU && (
                      <CanvasLayer
                        ref={setSpectrumGpuCanvasNode}
                        id="fft-spectrum-canvas-webgpu"
                        data-spectrum-compute-backend={
                          spectrumWorkerBackend ??
                          (spectrumWorkerFallbackRequired ? "cpu-fallback" : "pending")
                        }
                        data-testid="fft-spectrum-gpu-canvas"
                      />
                    )}
                    <SpectrumPatternCanvasLayer
                      ref={spectrumPatternCanvasRef}
                      id="fft-spectrum-canvas-pattern"
                      data-testid="fft-spectrum-pattern-overlay"
                    />
                    <CanvasLayer
                      ref={_setSpectrumOverlayCanvasNode}
                      id="fft-spectrum-canvas-overlay"
                      data-testid="fft-spectrum-marker-overlay"
                      style={{ zIndex: 3 }}
                    />
                    {floorLinePercent !== null && (
                      <FloorLineOverlay
                        style={
                          {
                            "--floor-line-top": `${floorLinePercent}%`,
                          } as React.CSSProperties
                        }
                      />
                    )}
                    {isStatusCarouselActive ? (
                      <StatusCarouselButton
                        type="button"
                        aria-label={
                          `Show next FFT details after page ${activeStatusCarouselPage + 1} of ${statusCarouselPageCount}. Stop automatic rotation.`
                        }
                        title="Show the next detail page and stop automatic rotation"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          advanceStatusCarousel();
                        }}
                        onDoubleClick={(event) => event.stopPropagation()}
                      >
                        <ChevronRight size={22} strokeWidth={2} aria-hidden="true" />
                      </StatusCarouselButton>
                    ) : null}

                    {selectionTooltipText &&
                      selectionMode === "range" &&
                      !nodePreview && (
                        <SelectionTooltip>
                          <strong>Selection</strong>
                          <span ref={tooltipSpanRef}>
                            Span: {selectionTooltipText.spanHz} Hz
                          </span>
                        </SelectionTooltip>
                      )}
                    {txSliderVisualMetrics && !compact ? (
                      <TxSliderVisualRow data-testid="tx-slider-visual-row">
                        <TxSliderVisualLabel>
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: "6px",
                              height: "18px",
                            }}
                          >
                            <TxSliderLockButton
                              type="button"
                              onClick={() =>
                                setIsTxSliderLocked((value) => !value)
                              }
                              aria-pressed={isTxSliderLocked}
                              aria-label={
                                isTxSliderLocked
                                  ? "Unlock Tx slider"
                                  : "Lock Tx slider"
                              }
                              title={
                                isTxSliderLocked
                                  ? "Unlock Tx slider"
                                  : "Lock Tx slider"
                              }
                            >
                              {isTxSliderLocked ? (
                                <Lock size={10} strokeWidth={2.5} />
                              ) : (
                                <Unlock size={10} strokeWidth={2.5} />
                              )}
                            </TxSliderLockButton>
                            <TxSliderMetaText>
                              {txSliderDisplayLabel}
                            </TxSliderMetaText>
                          </div>
                        </TxSliderVisualLabel>
                        <TxSliderVisualTrack>
                          <TxSliderVisualBase />
                          <TxSliderVisualBand
                            $width={txSliderVisualMetrics.width}
                            $centerLeft={txSliderVisualMetrics.centerLeft}
                            $isTransmitting={isTransmittingGlobal}
                          />
                          {!txSliderVisualMetrics.isOffScreen && (
                            <>
                              <TxSliderVisualCenterFrequencyText
                                $isTransmitting={isTransmittingGlobal}
                                $isLocked={isTxSliderLocked}
                                style={
                                  {
                                    "--tx-center-label-left": `${txSliderVisualMetrics.centerLeft}%`,
                                  } as React.CSSProperties
                                }
                              >
                                {isTxSliderLocked ? (
                                  <TxSliderCenterLockIcon aria-hidden="true">
                                    <Lock size={10} strokeWidth={2.5} />
                                  </TxSliderCenterLockIcon>
                                ) : null}
                                {txSliderVisualMetrics.centerHzFormatted}
                              </TxSliderVisualCenterFrequencyText>
                              <TxSliderVisualText
                                $isTransmitting={isTransmittingGlobal}
                                style={
                                  {
                                    "--tx-label-left": `${txSliderVisualMetrics.centerLeft}%`,
                                  } as React.CSSProperties
                                }
                              >
                                <span>
                                  {txSliderVisualMetrics.bandwidthFormatted}
                                </span>
                                {txSliderVisualMetrics.powerLabel ? (
                                  <TxSliderVisualPower
                                    $isTransmitting={isTransmittingGlobal}
                                  >
                                    <Zap
                                      size={9}
                                      strokeWidth={2.2}
                                      style={{
                                        display: "inline-block",
                                        verticalAlign: "-1px",
                                        marginRight: "3px",
                                        marginLeft: "4px",
                                      }}
                                    />
                                    {txSliderVisualMetrics.powerLabel}
                                  </TxSliderVisualPower>
                                ) : null}
                              </TxSliderVisualText>
                            </>
                          )}
                          {txSliderVisualMetrics.isOffScreen &&
                            txSliderVisualMetrics.offScreenDirection && (
                              <TxSliderVisualOffScreenIndicator
                                type="button"
                                $direction={
                                  txSliderVisualMetrics.offScreenDirection
                                }
                                $isTransmitting={isTransmittingGlobal}
                                onClick={handleOffscreenIndicatorClick}
                              >
                                {txSliderVisualMetrics.offScreenDirection ===
                                "left"
                                  ? "←"
                                  : ""}{" "}
                                {txSliderVisualMetrics.centerHzFormatted} ·{" "}
                                {txSliderVisualMetrics.powerLabel ?? "Unknown"}{" "}
                                · {txSliderVisualMetrics.bandwidthFormatted}{" "}
                                {txSliderVisualMetrics.offScreenDirection ===
                                "right"
                                  ? "→"
                                  : ""}
                              </TxSliderVisualOffScreenIndicator>
                            )}
                        </TxSliderVisualTrack>
                        <span aria-hidden="true" />
                      </TxSliderVisualRow>
                    ) : null}
                  </CanvasWrapper>
                </SpectrumRow>
              </SpectrumSection>
            </VisualizerContent>
          </VisualizerContainer>
        )}
      </Suspense>
    );
  }),
);

FFTCanvas.displayName = "FFTCanvas";

export default FFTCanvas;
