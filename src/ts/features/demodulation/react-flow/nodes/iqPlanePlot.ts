import {
  DENSE_FREQUENCY_CENTER_FONT_PX,
  DENSE_FREQUENCY_LABEL_FONT_PX,
  DENSE_FREQUENCY_TICK_LENGTH_PX,
} from "@n-apt/layout/rendering/frequencyAxis";
import { formatFrequency } from "@n-apt/math/frequency";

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
  frequencyRange?: { min: number; max: number };
  centerFrequencyHz?: number;
  devicePixelRatio?: number;
  theme: IqPlaneSnapshotTheme;
};

/** Creates a fully opaque I/Q snapshot with a VFO readout and edge ticks. */
export const composeIqPlaneSnapshotCanvas = ({
  sourceCanvas,
  outputCanvas,
  frequencyRange,
  centerFrequencyHz,
  devicePixelRatio = 1,
  theme,
}: ComposeIqPlaneSnapshotOptions): HTMLCanvasElement | null => {
  if (!sourceCanvas || sourceCanvas.width < 1 || sourceCanvas.height < 1) {
    return null;
  }

  const canvas = outputCanvas ?? document.createElement("canvas");
  const width = sourceCanvas.width;
  const showVfo = centerFrequencyHz !== undefined && Number.isFinite(centerFrequencyHz);
  const headerHeight = showVfo ? Math.max(40, Math.round(28 * devicePixelRatio)) : 0;
  const height = sourceCanvas.height + headerHeight;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;

  const context = canvas.getContext("2d");
  if (!context) return null;

  context.setTransform(1, 0, 0, 1, 0, 0);
  context.fillStyle = theme.background;
  context.fillRect(0, 0, width, height);
  context.imageSmoothingEnabled = false;
  context.drawImage(sourceCanvas, 0, headerHeight);
  if (showVfo) {
    const formatLabel = (frequency: number) => formatFrequency(frequency, {
      precisionMHz: 4,
      precisionKHz: 2,
      trimTrailingZeros: true,
    });
    context.fillStyle = theme.textPrimary;
    context.font = `bold ${DENSE_FREQUENCY_CENTER_FONT_PX}px "JetBrains Mono", monospace`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(`○  ${formatLabel(centerFrequencyHz)}`, width / 2, headerHeight / 2);
    if (frequencyRange) {
      const inset = 8 * devicePixelRatio;
      context.fillStyle = theme.textSecondary;
      context.font = `${DENSE_FREQUENCY_LABEL_FONT_PX}px "JetBrains Mono", monospace`;
      context.textAlign = "left";
      context.fillText(formatLabel(frequencyRange.min), inset, headerHeight / 2);
      context.textAlign = "right";
      context.fillText(formatLabel(frequencyRange.max), width - inset, headerHeight / 2);

      context.fillStyle = theme.border;
      const tickTop = headerHeight - DENSE_FREQUENCY_TICK_LENGTH_PX;
      context.fillRect(inset, tickTop, 1, DENSE_FREQUENCY_TICK_LENGTH_PX);
      context.fillRect(width - inset, tickTop, 1, DENSE_FREQUENCY_TICK_LENGTH_PX);
    }
  }

  return canvas;
};
