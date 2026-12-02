import React, { useEffect, useRef, useState } from "react";
import styled, { useTheme } from "styled-components";
import { Lock, Unlock } from "lucide-react";
import { useAppSelector } from "@n-apt/redux";
import { selectActiveSourceDerivedState } from "@n-apt/redux/selectors/performanceSelectors";
import { selectActiveSource } from "@n-apt/redux/selectors/performanceSelectors";
import { fileFrameRuntime } from "@n-apt/app/infrastructure/visualization/frameRuntime";
import { useActivePresentationFrameRef } from "@n-apt/app/infrastructure/visualization/useActivePresentationFrame";
import { Vfo } from "@n-apt/layout/vfo/Vfo";
import { EditableCenterFrequency } from "@n-apt/ui/EditableCenterFrequency";
import { VisualizerSliders } from "@n-apt/spectrum/public/FIFOWaterfall";
import CanvasPlaceholder from "@n-apt/ui/CanvasPlaceholder";
import { useLiveSourceLifecycle } from "@n-apt/spectrum/public/liveSourceLifecycle";
import {
  useVfoTuner,
  type VfoTunerPersistedView,
} from "@n-apt/demodulation/react-flow/nodes/useVfoTuner";
import { usePersistDemodNodeData } from "@n-apt/demodulation/react-flow/nodes/usePersistDemodNodeData";
import { useNodeFastSnapshot } from "@n-apt/demodulation/react-flow/nodes/useNodeFastSnapshot";
import type { AppStyledTheme } from "@n-apt/ui/Theme";
import { getWaterfallSourceFrequencyRange } from "@n-apt/demodulation/react-flow/nodes/waterfallView";
import {
  WATERFALL_CONTROL_RAIL_WIDTH,
  WATERFALL_NODE_HEIGHT,
  WATERFALL_NODE_WIDTH,
} from "@n-apt/demodulation/react-flow/nodes/waterfallLayout";
import {
  adjustIqPlaneZoom,
  composeIqPlaneSnapshotCanvas,
  configureCanvasForDpr,
  formatSampleRate,
  MAX_IQ_PLANE_ZOOM,
  MIN_IQ_PLANE_ZOOM,
  projectIqSamples,
  resolveIqPlaneMetadata,
  type IqPlaneMetadata,
  type IqPlaneZoomAction,
} from "./iqPlanePlot";

type IQFrame = {
  source_id?: string | null;
  iq_data?: Uint8Array | null;
  sample_rate?: number | null;
  center_frequency_hz?: number | null;
};

interface IQPlaneNodeProps {
  id?: string;
  data?: {
    label?: React.ReactNode;
    vfoZoom?: number;
    vfoPanHz?: number;
    vfoFrequencyHz?: number;
    vfoIsLocked?: boolean;
    fastSnapshotShowStats?: boolean;
  };
  frequencyRange?: { min: number; max: number } | null;
}

const NODE_TOTAL_WIDTH = WATERFALL_NODE_WIDTH;
const NODE_HEIGHT = WATERFALL_NODE_HEIGHT;
const MAX_PLOTTED_SAMPLES = 1200;
const NOOP = () => {};

const OuterContainer = styled.div`
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: ${NODE_TOTAL_WIDTH}px;
  min-width: ${NODE_TOTAL_WIDTH}px;
  height: ${NODE_HEIGHT}px;
  min-height: ${NODE_HEIGHT}px;
  background: ${({ theme }) => theme.colors.background};
  border: 1px solid ${({ theme }) => theme.colors.border};
  border-radius: 8px;
  overflow: hidden;
  font-family: ${({ theme }) => theme.typography.mono};
`;

const Header = styled.div`
  box-sizing: border-box;
  flex: 0 0 72px;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  justify-content: center;
  gap: 6px;
  min-width: 0;
  background: ${({ theme }) => theme.colors.surface};
  padding: 5px 12px;
  border-bottom: 0;
`;

const HeaderTop = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: 1;
  gap: 12px;
  min-width: 0;
`;

const SnapshotActions = styled.div`
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 22px;
  padding: 0 2px;
`;

const Title = styled.div`
  color: ${({ theme }) => theme.colors.primary};
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  white-space: nowrap;
`;

const HeaderLeft = styled.div`
  display: flex;
  flex: 1;
  align-items: center;
  gap: 10px;
  min-width: 0;
  overflow: hidden;
`;

const DeviceTitle = styled.div`
  color: ${({ theme }) => theme.colors.textPrimary};
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`;

const HeaderMeta = styled.div`
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  min-width: 0;
`;

const MetaText = styled.div`
  color: ${({ theme }) => theme.colors.textSecondary};
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  white-space: nowrap;
`;

const MetaInfoLabel = styled.span`
  margin-right: 5px;
  color: ${({ theme }) => theme.colors.primary};
`;

const ZoomReadout = styled.div`
  flex: 0 0 auto;
  padding: 3px 6px;
  border: 1px solid ${({ theme }) => theme.colors.primary}55;
  border-radius: 4px;
  background: ${({ theme }) => theme.colors.activeBackground};
  color: ${({ theme }) => theme.colors.primary};
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  white-space: nowrap;
`;

const Badge = styled.div`
  flex: 0 0 auto;
  background: ${({ theme }) => theme.colors.activeBackground};
  border: 1px solid ${({ theme }) => theme.colors.primary}33;
  color: ${({ theme }) => theme.colors.primary};
  font-size: 8px;
  padding: 2px 6px;
  border-radius: 4px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  font-weight: 700;
`;

const RangeLegend = styled.div`
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  color: ${({ theme }) => theme.colors.textSecondary};
  font-size: 8px;
  line-height: 1;
  white-space: nowrap;
`;

const RangeBar = styled.span`
  display: inline-block;
  width: 48px;
  height: 8px;
  border-radius: 2px;
  background: ${({ theme }) => theme.colors.border};
`;

const ZoomResetButton = styled.button`
  box-sizing: border-box;
  width: 100%;
  min-height: 48px;
  margin: 0;
  padding: 10px 8px;
  border: 1px solid ${({ theme }) => theme.colors.border};
  border-radius: 9px;
  background: transparent;
  color: ${({ theme }) => theme.colors.textPrimary};
  font-family: ${({ theme }) => theme.typography.sans};
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;

  &:hover {
    background: ${({ theme }) => theme.colors.surfaceHover};
    border-color: ${({ theme }) => theme.colors.border};
  }

  &:active {
    transform: scale(0.97);
  }
`;

const CanvasRow = styled.div`
  display: flex;
  flex: 1;
  min-height: 0;
`;

const Viewport = styled.div`
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
`;

const VfoRow = styled.div`
  display: flex;
  flex: 0 0 56px;
  min-width: 0;
  background: ${({ theme }) => theme.colors.surface};
`;

const VfoPlot = styled.div`
  box-sizing: border-box;
  display: flex;
  flex: 1;
  min-width: 0;

  > [data-testid="iq-plane-vfo"] {
    flex: 1;
    min-width: 0;
    height: 56px;
  }
`;

const VfoControlSpacer = styled.div`
  flex: 0 0 ${WATERFALL_CONTROL_RAIL_WIDTH}px;
  width: ${WATERFALL_CONTROL_RAIL_WIDTH}px;
`;

const Plot = styled.div<{ $zoomed: boolean; $panning: boolean }>`
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  background: ${({ theme }) => theme.colors.background};
  cursor: ${({ $panning, $zoomed }) =>
    $panning ? "grabbing" : $zoomed ? "grab" : "default"};
  touch-action: none;
`;

const ControlRail = styled.aside`
  box-sizing: border-box;
  position: relative;
  z-index: 2;
  width: ${WATERFALL_CONTROL_RAIL_WIDTH}px;
  flex: 0 0 ${WATERFALL_CONTROL_RAIL_WIDTH}px;
  height: calc(100% + 56px);
  margin-top: -56px;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 12px 8px;
  border-left: 1px solid ${({ theme }) => theme.colors.border};
  background: ${({ theme }) => theme.colors.surface};
`;

const ZoomControlGroup = styled.div`
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
  min-height: 0;

  > div:first-child {
    flex: 1 1 0;
    width: 100%;
    min-height: 0;
  }
`;

const HeaderIconButton = styled.button<{ $active?: boolean }>`
  display: flex;
  align-items: center;
  padding: 2px;
  border: none;
  background: transparent;
  color: ${({ theme }) => theme.colors.primary};
  cursor: pointer;
  opacity: ${({ $active }) => ($active ? 1 : 0.6)};

  &:hover {
    opacity: 1;
  }
`;

const PlaneCanvas = styled.canvas`
  display: block;
  width: 100%;
  height: 100%;
  background: ${({ theme }) => theme.colors.background};
`;

const EmptyState = styled.div`
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: ${({ theme }) => theme.colors.textSecondary};
  font-size: 12px;
  pointer-events: none;
`;

const latestFrame = (value: unknown): IQFrame | null => {
  const frame = Array.isArray(value) ? value[value.length - 1] : value;
  return frame && typeof frame === "object" ? (frame as IQFrame) : null;
};

export const IQPlaneNode: React.FC<IQPlaneNodeProps> = ({
  id,
  data,
  frequencyRange,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const snapshotCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const theme = useTheme() as AppStyledTheme;
  const hasIqRef = useRef(false);
  const lastMetadataKeyRef = useRef("");
  const sampleCountRef = useRef<number | null>(null);
  const zoomRef = useRef(1);
  const panRef = useRef({ x: 0, y: 0 });
  const viewRevisionRef = useRef(0);
  const panDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    panX: number;
    panY: number;
  } | null>(null);
  const planePointersRef = useRef(new Map<number, { x: number; y: number }>());
  const planePinchStartRef = useRef<{ distance: number; zoom: number } | null>(
    null,
  );
  const [hasIq, setHasIq] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [isPanning, setIsPanning] = useState(false);
  const [sampleCount, setSampleCount] = useState<number | null>(null);
  const [frameMetadata, setFrameMetadata] = useState<IqPlaneMetadata>({
    sampleRateHz: null,
    centerFrequencyHz: null,
  });
  const sourceMode = useAppSelector((state) => state.waterfall.sourceMode);
  const selectedSource = useAppSelector(selectActiveSource);
  const sourceDerived = useAppSelector(selectActiveSourceDerivedState);
  const activeSourceId = useAppSelector(
    (state) => state.websocket.activeSourceId,
  );
  const sourceStatus = useAppSelector((state) =>
    activeSourceId
      ? (state.websocket.sourceStatuses[activeSourceId] ??
        selectedSource?.status ??
        null)
      : null,
  );
  const isConnected = useAppSelector((state) => state.websocket.isConnected);
  const connectionStatus = useAppSelector(
    (state) => state.websocket.connectionStatus,
  );
  const hasConnectedOnce = useAppSelector(
    (state) => state.websocket.hasConnectedOnce,
  );
  const reconnectAttempts = useAppSelector(
    (state) => state.websocket.reconnectAttempts,
  );
  const maxReconnectAttempts = useAppSelector(
    (state) => state.websocket.maxReconnectAttempts,
  );
  const backendRuntimePhase = useAppSelector(
    (state) => state.websocket.backendRuntimePhase,
  );
  const backendRuntimeMessage = useAppSelector(
    (state) => state.websocket.backendRuntimeMessage,
  );
  const allowNegativeFrequencies = useAppSelector(
    (state) => state.settings.mirrorIqBasebandBelowZero,
  );
  const spectrumFrequencyRange = useAppSelector(
    (state) => state.spectrum.frequencyRange,
  );
  const activeLiveFrameRef = useActivePresentationFrameRef();
  const { persistedNodeData, persistNodeDataDebounced } =
    usePersistDemodNodeData(id, "iq-plane", {
      vfoZoom: data?.vfoZoom,
      vfoPanHz: data?.vfoPanHz,
      vfoFrequencyHz: data?.vfoFrequencyHz,
      vfoIsLocked: data?.vfoIsLocked,
      fastSnapshotShowStats: data?.fastSnapshotShowStats,
    });
  const deviceName = sourceDerived.deviceName || "I/Q source";
  const sourceMetadata = {
    sampleRateHz: sourceDerived.sampleRateHz,
    centerFrequencyHz: sourceDerived.sdrSettings?.center_frequency ?? null,
  };
  const displayedMetadata = {
    sampleRateHz:
      (sourceMode === "live"
        ? sourceMetadata.sampleRateHz
        : frameMetadata.sampleRateHz) ??
      frameMetadata.sampleRateHz ??
      sourceMetadata.sampleRateHz,
    centerFrequencyHz:
      (sourceMode === "live"
        ? sourceMetadata.centerFrequencyHz
        : frameMetadata.centerFrequencyHz) ??
      frameMetadata.centerFrequencyHz ??
      sourceMetadata.centerFrequencyHz,
  };
  const sourceRef =
    sourceMode === "file" ? fileFrameRuntime.ref : activeLiveFrameRef;
  const presentedFrame = latestFrame(sourceRef.current);
  const presentedSourceId =
    typeof presentedFrame?.source_id === "string"
      ? presentedFrame.source_id
      : null;
  const hasCurrentSourceIq =
    hasIq &&
    (presentedSourceId === null || presentedSourceId === activeSourceId);
  const liveLifecycle = useLiveSourceLifecycle({
    isLive: sourceMode === "live",
    isConnected,
    connectionStatus,
    hasConnectedOnce,
    backendRuntimePhase,
    backendRuntimeMessage,
    reconnectAttempts,
    maxReconnectAttempts,
    isDevelopment: import.meta.env.DEV,
    selectedSourceId: activeSourceId,
    activeSourceId,
    hasValidFrame: hasCurrentSourceIq,
    hasRenderableCurrentFrame: hasCurrentSourceIq,
    presentedSourceId,
    deviceStatus: sourceStatus ?? sourceDerived.deviceState,
    sourceLabel: deviceName,
    loadingAttempt: selectedSource?.loading_attempt,
    loadingAttemptMax: selectedSource?.loading_attempt_max,
    handoffPlaceholder: {
      kind: "loading",
      paneLabel: "I/Q Plane",
      sourceLabel: deviceName,
      message: "Waiting for the first frame to arrive.",
    },
  });
  const resolvedFrequencyRange = React.useMemo(() => {
    const frameRange = getWaterfallSourceFrequencyRange({
      sampleRateHz: displayedMetadata.sampleRateHz,
      centerFrequencyHz: displayedMetadata.centerFrequencyHz,
      fallbackRange: spectrumFrequencyRange,
    });
    const candidate = frameRange ?? frequencyRange;
    if (
      candidate &&
      Number.isFinite(candidate.min) &&
      Number.isFinite(candidate.max) &&
      candidate.max > candidate.min
    ) {
      return { min: candidate.min, max: candidate.max };
    }
    return { min: 0, max: 1 };
  }, [
    displayedMetadata.centerFrequencyHz,
    displayedMetadata.sampleRateHz,
    frequencyRange,
    spectrumFrequencyRange,
  ]);
  const handleVfoViewChange = React.useCallback(
    (view: VfoTunerPersistedView) => {
      persistNodeDataDebounced({
        vfoZoom: view.zoom,
        vfoPanHz: view.panHz,
        vfoFrequencyHz: view.vfoFrequencyHz,
        vfoIsLocked: view.isLocked,
      });
    },
    [persistNodeDataDebounced],
  );
  const vfo = useVfoTuner({
    frequencyRange: resolvedFrequencyRange,
    allowNegativeFrequencies,
    zoomPanEnabled: true,
    retuneWhenUnzoomed: true,
    sessionKey: `${sourceMode}:${activeSourceId ?? "none"}`,
    viewSyncKey: `${sourceMode}:${activeSourceId ?? "none"}`,
    vfoTestId: "iq-plane-vfo",
    initialView: {
      zoom: persistedNodeData.vfoZoom as number | undefined,
      panHz: persistedNodeData.vfoPanHz as number | undefined,
      vfoFrequencyHz: persistedNodeData.vfoFrequencyHz as number | undefined,
      isLocked: persistedNodeData.vfoIsLocked as boolean | undefined,
    },
    onViewChange: handleVfoViewChange,
  });
  const getCaptureCanvas = () => {
    const sourceCanvas = canvasRef.current;
    if (!sourceCanvas) return null;
    const snapshotCanvas = composeIqPlaneSnapshotCanvas({
      sourceCanvas,
      outputCanvas: snapshotCanvasRef.current,
      frequencyRange: vfo.visibleRange,
      centerFrequencyHz: vfo.displayCenterFrequencyHz,
      devicePixelRatio: window.devicePixelRatio || 1,
      theme: {
        background: theme.colors.background,
        surface: theme.colors.surface,
        border: theme.colors.border,
        primary: theme.colors.primary,
        textPrimary: theme.colors.textPrimary,
        textSecondary: theme.colors.textSecondary,
      },
    });
    if (snapshotCanvas) snapshotCanvasRef.current = snapshotCanvas;
    return snapshotCanvas;
  };
  const { snapshotControl } = useNodeFastSnapshot({
    frequencyRange: vfo.visibleRange,
    dbMin: 0,
    dbMax: 0,
    waterfallScaleUnit: "I/Q",
    spectrogramType: "I/Q plane",
    filenamePrefix: "iq-plane",
    sourceName: deviceName,
    fftSize: sampleCount ?? 0,
    isDeviceConnected: sourceDerived.deviceState === "connected",
    fastSnapshotShowStats: persistedNodeData.fastSnapshotShowStats as
      | boolean
      | undefined,
    disabled: !hasCurrentSourceIq,
    showStatsToggle: true,
    captureCanvasRef: canvasRef,
    getCaptureCanvas,
    persistNodeData: persistNodeDataDebounced,
  });
  const updateZoom = (action: IqPlaneZoomAction) => {
    const nextZoom = adjustIqPlaneZoom(zoomRef.current, action);
    zoomRef.current = nextZoom;
    if (action === "reset") panRef.current = { x: 0, y: 0 };
    viewRevisionRef.current += 1;
    setZoom(nextZoom);
  };
  const handleSliderZoomChange = (nextZoom: number) => {
    const boundedZoom = Math.min(
      MAX_IQ_PLANE_ZOOM,
      Math.max(MIN_IQ_PLANE_ZOOM, nextZoom),
    );
    zoomRef.current = boundedZoom;
    viewRevisionRef.current += 1;
    setZoom(boundedZoom);
  };
  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.deltaY === 0) return;
    updateZoom(event.deltaY < 0 ? "in" : "out");
  };
  const handlePlanePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") {
      planePointersRef.current.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      });
      event.currentTarget.setPointerCapture(event.pointerId);
      if (planePointersRef.current.size === 2) {
        const [first, second] = Array.from(planePointersRef.current.values());
        planePinchStartRef.current = {
          distance: Math.hypot(second.x - first.x, second.y - first.y),
          zoom: zoomRef.current,
        };
        panDragRef.current = null;
        setIsPanning(false);
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (zoomRef.current > 1) {
        panDragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          panX: panRef.current.x,
          panY: panRef.current.y,
        };
        setIsPanning(true);
      }
      return;
    }
    if (zoomRef.current <= 1 || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    panDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      panX: panRef.current.x,
      panY: panRef.current.y,
    };
    setIsPanning(true);
  };
  const handlePlanePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (planePointersRef.current.has(event.pointerId)) {
      planePointersRef.current.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      });
      const pinchStart = planePinchStartRef.current;
      if (pinchStart && planePointersRef.current.size >= 2) {
        const [first, second] = Array.from(planePointersRef.current.values());
        const distance = Math.hypot(second.x - first.x, second.y - first.y);
        const distanceRatio = distance / Math.max(1, pinchStart.distance);
        const nextZoom = Math.min(
          MAX_IQ_PLANE_ZOOM,
          Math.max(
            MIN_IQ_PLANE_ZOOM,
            pinchStart.zoom * Math.pow(Math.max(0, distanceRatio), 0.1),
          ),
        );
        zoomRef.current = nextZoom;
        viewRevisionRef.current += 1;
        setZoom(nextZoom);
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }
    const drag = panDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    panRef.current = {
      x: drag.panX + event.clientX - drag.startX,
      y: drag.panY + event.clientY - drag.startY,
    };
    viewRevisionRef.current += 1;
  };
  const finishPlanePointer = (event: React.PointerEvent<HTMLDivElement>) => {
    if (planePointersRef.current.has(event.pointerId)) {
      planePointersRef.current.delete(event.pointerId);
      if (planePointersRef.current.size < 2) planePinchStartRef.current = null;
    }
    if (panDragRef.current?.pointerId === event.pointerId) {
      panDragRef.current = null;
      setIsPanning(false);
    }
  };

  useEffect(() => {
    hasIqRef.current = false;
    lastMetadataKeyRef.current = "";
    sampleCountRef.current = null;
    setSampleCount(null);
    setFrameMetadata({ sampleRateHz: null, centerFrequencyHz: null });
    setHasIq(false);
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const drawCanvas: HTMLCanvasElement = canvas;
    const drawContext: CanvasRenderingContext2D = context;

    let frameHandle = 0;
    let width = 0;
    let height = 0;
    let lastFrame: unknown = null;
    let lastIq: Uint8Array | null = null;
    let lastViewRevision = -1;
    const resizeObserver = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      const nextWidth = Math.max(1, rect.width);
      const nextHeight = Math.max(1, rect.height);
      if (nextWidth === width && nextHeight === height) return;
      width = nextWidth;
      height = nextHeight;
      configureCanvasForDpr(
        drawCanvas,
        drawContext,
        width,
        height,
        window.devicePixelRatio || 1,
      );
      lastIq = null;
      frameHandle = window.requestAnimationFrame(draw);
    });
    resizeObserver.observe(drawCanvas);
    const handleWindowResize = () => {
      const cssWidth = drawCanvas.clientWidth;
      const cssHeight = drawCanvas.clientHeight;
      if (cssWidth <= 0 || cssHeight <= 0) return;
      width = cssWidth;
      height = cssHeight;
      configureCanvasForDpr(
        drawCanvas,
        drawContext,
        width,
        height,
        window.devicePixelRatio || 1,
      );
      lastIq = null;
      frameHandle = window.requestAnimationFrame(draw);
    };
    window.addEventListener("resize", handleWindowResize);

    function draw() {
      const frame = latestFrame(sourceRef.current);
      const iq = frame?.iq_data;
      const viewRevision = viewRevisionRef.current;
      if (
        frame &&
        iq &&
        iq.length >= 4 &&
        (frame !== lastFrame || iq !== lastIq || viewRevision !== lastViewRevision)
      ) {
        lastFrame = frame;
        lastIq = iq;
        lastViewRevision = viewRevision;
        const rawSampleCount = Math.floor(iq.length / 2);
        if (rawSampleCount !== sampleCountRef.current) {
          sampleCountRef.current = rawSampleCount;
          setSampleCount(rawSampleCount);
        }
        const nextMetadata = resolveIqPlaneMetadata(frame, {
          sampleRateHz: null,
          centerFrequencyHz: null,
        });
        const metadataKey = `${nextMetadata.sampleRateHz ?? ""}:${nextMetadata.centerFrequencyHz ?? ""}`;
        if (metadataKey !== lastMetadataKeyRef.current) {
          lastMetadataKeyRef.current = metadataKey;
          setFrameMetadata(nextMetadata);
        }
        if (!hasIqRef.current) {
          hasIqRef.current = true;
          setHasIq(true);
        }
        const centerX = width / 2 + panRef.current.x;
        const centerY = height / 2 + panRef.current.y;
        const radius =
          Math.max(8, Math.min(width, height) * 0.35) * zoomRef.current;
        const points = projectIqSamples(iq, MAX_PLOTTED_SAMPLES);

        drawContext.clearRect(0, 0, width, height);
        drawContext.fillStyle =
          getComputedStyle(drawCanvas).backgroundColor || "#0a0a0a";
        drawContext.fillRect(0, 0, width, height);
        drawContext.lineWidth = 1.25;
        drawContext.strokeStyle = "rgba(110, 126, 148, 0.38)";
        for (const fraction of [0.25, 0.5, 0.75, 1]) {
          drawContext.beginPath();
          drawContext.arc(centerX, centerY, radius * fraction, 0, Math.PI * 2);
          drawContext.stroke();
        }
        drawContext.strokeStyle = "rgba(110, 126, 148, 0.72)";
        drawContext.beginPath();
        drawContext.moveTo(centerX - radius, centerY);
        drawContext.lineTo(centerX + radius, centerY);
        drawContext.moveTo(centerX, centerY - radius);
        drawContext.lineTo(centerX, centerY + radius);
        drawContext.stroke();

        drawContext.fillStyle = "rgba(25, 130, 235, 0.58)";
        for (const point of points) {
          const x = centerX + point.i * radius;
          const y = centerY - point.q * radius;
          drawContext.beginPath();
          drawContext.arc(x, y, 1.5, 0, Math.PI * 2);
          drawContext.fill();
        }

        drawContext.fillStyle = "#aab6c7";
        drawContext.font = "700 32px sans-serif";
        drawContext.textAlign = "left";
        drawContext.textBaseline = "middle";
        drawContext.fillText("I", centerX + radius + 10, centerY);
        drawContext.textAlign = "center";
        drawContext.textBaseline = "bottom";
        drawContext.fillText("Q", centerX, centerY - radius - 8);
      }
      frameHandle = window.requestAnimationFrame(draw);
    }

    frameHandle = window.requestAnimationFrame(draw);
    return () => {
      window.cancelAnimationFrame(frameHandle);
      resizeObserver.disconnect();
      window.removeEventListener("resize", handleWindowResize);
    };
  }, [sourceRef]);

  return (
    <OuterContainer data-testid="iq-plane-node">
      <Header>
        <HeaderTop>
          <HeaderLeft>
            <Title>{data?.label ?? "I/Q Plane"}</Title>
            <DeviceTitle>{deviceName}</DeviceTitle>
          </HeaderLeft>
          <HeaderMeta>
            <ZoomReadout data-testid="iq-plane-zoom-readout">
              PLANE ZOOM {zoom.toFixed(1)}x
            </ZoomReadout>
            <ZoomReadout
              data-testid="iq-plane-vfo-zoom-readout"
              aria-label={`VFO zoom ${vfo.zoom.toFixed(1)} times`}
            >
              VFO ZOOM {vfo.zoom.toFixed(1)}x
            </ZoomReadout>
            <MetaText>
              <MetaInfoLabel>SAMPLE RATE:</MetaInfoLabel>
              {formatSampleRate(displayedMetadata.sampleRateHz)}
            </MetaText>
            <MetaText>
              <MetaInfoLabel>SAMPLES:</MetaInfoLabel>
              {sampleCount?.toLocaleString("en-US") ?? "—"}
            </MetaText>
            <RangeLegend aria-label="I/Q signed range from minus 128 to plus 127">
              <span>I/Q</span>
              <span>−128</span>
              <RangeBar aria-hidden="true" />
              <span>+127</span>
            </RangeLegend>
            <Badge>I/Q</Badge>
            <HeaderIconButton
              type="button"
              aria-label={vfo.isLocked ? "Unlock VFO" : "Lock VFO"}
              aria-pressed={vfo.isLocked}
              $active={vfo.isLocked}
              onClick={() => vfo.setIsLocked((locked) => !locked)}
            >
              {vfo.isLocked ? <Lock size={14} /> : <Unlock size={14} />}
            </HeaderIconButton>
          </HeaderMeta>
        </HeaderTop>
        <SnapshotActions
          className="nodrag nopan"
          onMouseDown={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {snapshotControl}
        </SnapshotActions>
      </Header>
      <Viewport
        ref={vfo.viewportRef}
        className="nodrag nopan nowheel"
        {...vfo.viewportHandlers}
      >
        <VfoRow>
          <VfoPlot>
            <Vfo
              visualState="compact"
              drawingType="dom"
              orientation="top"
              cursorMotion
              cursorOffsetPx={vfo.cursorOffsetPx}
              frequencyRange={vfo.visibleRange}
              centerFrequencyHz={vfo.displayCenterFrequencyHz}
              className="nodrag nopan"
              data-testid="iq-plane-vfo"
              {...vfo.vfoHandlers}
            />
          </VfoPlot>
          <VfoControlSpacer aria-hidden="true" />
        </VfoRow>
        <CanvasRow>
          <Plot
            className="nodrag nopan nowheel"
            onWheel={handleWheel}
            onPointerDown={handlePlanePointerDown}
            onPointerMove={handlePlanePointerMove}
            onPointerUp={finishPlanePointer}
            onPointerCancel={finishPlanePointer}
            $zoomed={zoom > 1}
            $panning={isPanning}
            aria-label="I/Q plot. Use the mouse wheel or visualizer slider to zoom."
          >
            <PlaneCanvas
              ref={canvasRef}
              aria-label="Auto-scaled I/Q sample cloud on complex plane"
            />
            {liveLifecycle.placeholder ? (
              <CanvasPlaceholder state={liveLifecycle.placeholder} />
            ) : (
              !hasIq && <EmptyState>Waiting for I/Q samples</EmptyState>
            )}
          </Plot>
          <ControlRail
            className="nodrag nopan"
            data-testid="iq-plane-controls"
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <ZoomControlGroup>
              <VisualizerSliders
                compact
                showDbSliders={false}
                zoomLabel="Plane"
                minZoom={MIN_IQ_PLANE_ZOOM}
                maxZoom={MAX_IQ_PLANE_ZOOM}
                zoom={zoom}
                dbMin={0}
                dbMax={0}
                onZoomChange={handleSliderZoomChange}
                onDbMinChange={NOOP}
                onDbMaxChange={NOOP}
              />
              <ZoomResetButton
                type="button"
                aria-label="Reset I/Q plane zoom"
                onClick={() => updateZoom("reset")}
              >
                Reset plane
              </ZoomResetButton>
            </ZoomControlGroup>
            <ZoomControlGroup>
              <VisualizerSliders
                compact
                showDbSliders={false}
                zoomLabel="VFO"
                minZoom={1}
                zoom={vfo.zoom}
                dbMin={0}
                dbMax={0}
                onZoomChange={vfo.setZoom}
                onDbMinChange={NOOP}
                onDbMaxChange={NOOP}
              />
              <ZoomResetButton
                type="button"
                aria-label="Reset VFO zoom"
                onClick={() => {
                  vfo.setZoom(1);
                  vfo.setPanHz(0);
                }}
              >
                Reset VFO
              </ZoomResetButton>
            </ZoomControlGroup>
          </ControlRail>
        </CanvasRow>
      </Viewport>
      {vfo.isEditorOpen && !vfo.isLocked && (
        <EditableCenterFrequency
          centerFrequencyHz={vfo.displayCenterFrequencyHz}
          onCenterFrequencyChange={vfo.tuneCenterFrequency}
          onClose={vfo.closeEditor}
          placement="top"
          allowNegativeFrequencies={allowNegativeFrequencies}
        />
      )}
    </OuterContainer>
  );
};

export default IQPlaneNode;
