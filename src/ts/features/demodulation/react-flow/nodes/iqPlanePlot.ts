import {
  createCanvasVfoAxisContext,
  drawVfoAxis,
} from "@n-apt/layout/rendering/vfoAxis";

export type IqPlanePoint = { i: number; q: number };
export type IqPlaneMetadata = {
  sampleRateHz: number | null;
  centerFrequencyHz: number | null;
};

export type IqPlaneZoomAction = "in" | "out" | "reset";

export const MIN_IQ_PLANE_ZOOM = 0.5;
export const MAX_IQ_PLANE_ZOOM = 8;
const IQ_PLANE_ZOOM_FACTOR = 1.2;

export const adjustIqPlaneZoom = (
  currentZoom: number,
  action: IqPlaneZoomAction,
): number => {
  if (action === "reset") return 1;
  const nextZoom =
    currentZoom *
    (action === "in" ? IQ_PLANE_ZOOM_FACTOR : 1 / IQ_PLANE_ZOOM_FACTOR);
  return Math.min(MAX_IQ_PLANE_ZOOM, Math.max(MIN_IQ_PLANE_ZOOM, nextZoom));
};

type IqFrameMetadata = {
  sample_rate?: number | null;
  center_frequency_hz?: number | null;
};

const IQ_BYTE_CENTER = 127.5;

/** Projects interleaved unsigned I/Q bytes into an auto-scaled unit plane. */
export const projectIqSamples = (
  iq: Uint8Array,
  maxPoints = 1200,
  radius = 0.82,
): IqPlanePoint[] => {
  const sampleCount = Math.floor(iq.length / 2);
  if (sampleCount === 0 || maxPoints < 1) return [];

  let maxMagnitude = 0;
  for (let index = 0; index < sampleCount; index += 1) {
    const i =
      ((iq[index * 2] ?? IQ_BYTE_CENTER) - IQ_BYTE_CENTER) / IQ_BYTE_CENTER;
    const q =
      ((iq[index * 2 + 1] ?? IQ_BYTE_CENTER) - IQ_BYTE_CENTER) / IQ_BYTE_CENTER;
    maxMagnitude = Math.max(maxMagnitude, Math.hypot(i, q));
  }

  const scale = maxMagnitude || 1;
  const stride = Math.max(1, Math.ceil(sampleCount / maxPoints));
  const points: IqPlanePoint[] = [];
  for (let index = 0; index < sampleCount; index += stride) {
    const i =
      ((iq[index * 2] ?? IQ_BYTE_CENTER) - IQ_BYTE_CENTER) / IQ_BYTE_CENTER;
    const q =
      ((iq[index * 2 + 1] ?? IQ_BYTE_CENTER) - IQ_BYTE_CENTER) / IQ_BYTE_CENTER;
    points.push({ i: (i / scale) * radius, q: (q / scale) * radius });
  }
  return points;
};

/** Sizes the backing bitmap for HiDPI while keeping drawing units in CSS px. */
export const configureCanvasForDpr = (
  canvas: { width: number; height: number },
  context: Pick<CanvasRenderingContext2D, "setTransform">,
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
): void => {
  const ratio = Number.isFinite(devicePixelRatio)
    ? Math.max(1, devicePixelRatio)
    : 1;
  canvas.width = Math.max(1, Math.round(cssWidth * ratio));
  canvas.height = Math.max(1, Math.round(cssHeight * ratio));
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
};

const positiveFinite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;

export const resolveIqPlaneMetadata = (
  frame: IqFrameMetadata | null,
  fallback: IqPlaneMetadata,
): IqPlaneMetadata => ({
  sampleRateHz:
    positiveFinite(frame?.sample_rate) ?? positiveFinite(fallback.sampleRateHz),
  centerFrequencyHz:
    positiveFinite(frame?.center_frequency_hz) ??
    positiveFinite(fallback.centerFrequencyHz),
});

export const formatSampleRate = (sampleRateHz: number | null): string => {
  const rate = positiveFinite(sampleRateHz);
  if (rate === null) return "—";
  if (rate >= 1_000_000) {
    return `${Number((rate / 1_000_000).toPrecision(3))} MS/s`;
  }
  if (rate >= 1_000) {
    return `${Number((rate / 1_000).toPrecision(3))} kS/s`;
  }
  return `${Math.round(rate).toLocaleString("en-US")} S/s`;
};

export type IqPlaneSnapshotTheme = {
  background: string;
  surface: string;
  border: string;
  primary: string;
  textPrimary: string;
  textSecondary: string;
};

export type ComposeIqPlaneSnapshotOptions = {
  sourceCanvas: HTMLCanvasElement | null;
  outputCanvas?: HTMLCanvasElement | null;
  frequencyRange: { min: number; max: number };
  centerFrequencyHz: number;
  devicePixelRatio?: number;
  theme: IqPlaneSnapshotTheme;
};

const IQ_PLANE_SNAPSHOT_VFO_HEIGHT = 56;

/** Creates a fully opaque I/Q snapshot with the same tuned range as its VFO. */
export const composeIqPlaneSnapshotCanvas = ({
  sourceCanvas,
  outputCanvas,
  frequencyRange,
  centerFrequencyHz,
  devicePixelRatio = window.devicePixelRatio || 1,
  theme,
}: ComposeIqPlaneSnapshotOptions): HTMLCanvasElement | null => {
  if (!sourceCanvas || sourceCanvas.width < 1 || sourceCanvas.height < 1) {
    return null;
  }

  const ratio = Number.isFinite(devicePixelRatio)
    ? Math.max(1, devicePixelRatio)
    : 1;
  const axisHeight = Math.round(IQ_PLANE_SNAPSHOT_VFO_HEIGHT * ratio);
  const canvas = outputCanvas ?? document.createElement("canvas");
  const width = sourceCanvas.width;
  const height = sourceCanvas.height + axisHeight;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;

  const context = canvas.getContext("2d");
  if (!context) return null;

  context.setTransform(1, 0, 0, 1, 0, 0);
  context.fillStyle = theme.background;
  context.fillRect(0, 0, width, height);
  context.fillStyle = theme.surface;
  context.fillRect(0, 0, width, axisHeight);
  context.imageSmoothingEnabled = false;
  context.drawImage(sourceCanvas, 0, axisHeight);

  const cssWidth = sourceCanvas.clientWidth || width / ratio;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  drawVfoAxis({
    ctx: createCanvasVfoAxisContext(context),
    frequencyRange,
    centerFrequencyHz,
    bounds: {
      left: 8,
      right: Math.max(9, cssWidth - 8),
      top: 0,
      bottom: IQ_PLANE_SNAPSHOT_VFO_HEIGHT,
    },
    y: 8,
    labelY: 28,
    orientation: "top",
    tickDirection: "up",
    targetTicks: 10,
    icon: "circle",
    showAxisLine: true,
    showCenterLine: false,
    fontPx: 11,
    centerFontPx: 13,
    theme: {
      grid: theme.border,
      tick: theme.border,
      label: theme.textSecondary,
      edgeLabel: theme.textSecondary,
      center: theme.textPrimary,
      centerLine: theme.primary,
    },
    vfoOptions: {
      visualState: "compact",
      drawingType: "canvas",
      orientation: "top",
      tickPrecision: "default",
    },
  });

  return canvas;
};
