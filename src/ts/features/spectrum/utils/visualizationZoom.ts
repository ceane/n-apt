import { VISUALIZER_MAX_ZOOM } from "@n-apt/consts/visualizerControls";
import type { FrequencyRange } from "@n-apt/consts/types";
import { buildCenteredFrequencyRange } from "@n-apt/math/frequency";
import { mapDisplayFrequencyToSource } from "@n-apt/math/basebandMirror";

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), max);

export interface ZoomRetuneResult {
  frequencyRange: { min: number; max: number };
  pan: number;
  retuned: boolean;
}

export const clampVizZoom = (
  zoom: number,
  zoomFloor = 1,
  maxZoom: number = VISUALIZER_MAX_ZOOM,
) => {
  const safeFloor = Number.isFinite(zoomFloor) && zoomFloor > 0 ? zoomFloor : 1;
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return clamp(safeZoom, safeFloor, Math.max(safeFloor, maxZoom));
};

/**
 * Limit horizontal zoom to the point where one FFT bin fills the view.
 * Bin width is sampleRate / fftSize, so the corresponding zoom is
 * sampleRate / binWidth (equal to fftSize for a full-band view).
 */
export const getFrequencyResolutionLimitedMaxZoom = ({
  sampleRateHz,
  fftSize,
  configuredMaxZoom = VISUALIZER_MAX_ZOOM,
  mode = "fft-bin",
}: {
  sampleRateHz: number;
  fftSize: number;
  configuredMaxZoom?: number;
  mode?: "fft-bin" | "arbitrary";
}): number => {
  if (
    !Number.isFinite(sampleRateHz) ||
    sampleRateHz <= 0 ||
    !Number.isFinite(fftSize) ||
    fftSize <= 0
  ) {
    return clampVizZoom(configuredMaxZoom);
  }

  const frequencyResolutionHz = sampleRateHz / fftSize;
  const resolutionZoom = sampleRateHz / frequencyResolutionHz;
  const safeConfiguredMaxZoom =
    Number.isFinite(configuredMaxZoom) && configuredMaxZoom > 0
      ? configuredMaxZoom
      : VISUALIZER_MAX_ZOOM;
  const resolutionLimitedZoom = Math.max(1, resolutionZoom);
  return mode === "arbitrary"
    ? Math.min(safeConfiguredMaxZoom, resolutionLimitedZoom)
    : resolutionLimitedZoom;
};

export const getZoomedViewForCenterFrequency = ({
  hardwareRange,
  currentZoom,
  currentPan,
  requestedCenterHz,
  maxZoom = VISUALIZER_MAX_ZOOM,
}: {
  hardwareRange: { min: number; max: number };
  currentZoom: number;
  currentPan: number;
  requestedCenterHz: number;
  maxZoom?: number;
}): { zoom: number; pan: number } => {
  const fullSpan = hardwareRange.max - hardwareRange.min;
  if (
    !Number.isFinite(fullSpan) ||
    fullSpan <= 0 ||
    !Number.isFinite(requestedCenterHz)
  ) {
    return { zoom: currentZoom, pan: currentPan };
  }

  const targetCenter = clamp(
    requestedCenterHz,
    hardwareRange.min,
    hardwareRange.max,
  );
  const distanceToEdge = Math.min(
    targetCenter - hardwareRange.min,
    hardwareRange.max - targetCenter,
  );
  const maxCenteredSpan = Math.max(0, distanceToEdge * 2);
  // At the floor or ceiling, center the view as closely as possible without
  // crossing the acquisition boundary. The max zoom is already limited by
  // FFT resolution (and the user's arbitrary cap), so zoom to that ceiling
  // and translate the view until the requested edge stays on the boundary.
  const requiredZoom =
    maxCenteredSpan > 0 ? fullSpan / maxCenteredSpan : maxZoom;
  const zoom = Math.min(maxZoom, Math.max(1, currentZoom, requiredZoom));
  const visibleSpan = fullSpan / zoom;
  const maxPan = Math.max(0, fullSpan / 2 - visibleSpan / 2);
  const hardwareCenter = (hardwareRange.min + hardwareRange.max) / 2;
  return {
    zoom,
    pan: clamp(targetCenter - hardwareCenter, -maxPan, maxPan),
  };
};

/** Keep typed tuning in the current acquisition whenever it covers the center. */
export const resolveTypedCenterFrequencyView = ({
  sourceRange,
  requestedCenterHz,
  currentZoom,
  allowNegativeFrequencies,
  maxZoom = VISUALIZER_MAX_ZOOM,
}: {
  sourceRange: FrequencyRange;
  requestedCenterHz: number;
  currentZoom: number;
  allowNegativeFrequencies: boolean;
  maxZoom?: number;
}) => {
  const span = sourceRange.max - sourceRange.min;
  if (!Number.isFinite(span) || span <= 0 || !Number.isFinite(requestedCenterHz)) {
    return null;
  }
  const sourceCenterHz = mapDisplayFrequencyToSource(requestedCenterHz);
  const retuned =
    sourceCenterHz < sourceRange.min || sourceCenterHz > sourceRange.max;
  const frequencyRange = retuned
    ? buildCenteredFrequencyRange(sourceCenterHz, span)
    : sourceRange;
  if (allowNegativeFrequencies && requestedCenterHz < 0) {
    return {
      frequencyRange,
      retuned,
      zoom: currentZoom,
      pan: requestedCenterHz - (frequencyRange.min + frequencyRange.max) / 2,
    };
  }
  return {
    frequencyRange,
    retuned,
    ...getZoomedViewForCenterFrequency({
      hardwareRange: frequencyRange,
      currentZoom,
      currentPan: 0,
      requestedCenterHz: sourceCenterHz,
      maxZoom,
    }),
  };
};

export const getStableVizPanForZoomChange = ({
  currentZoom: _currentZoom,
  currentPan,
  nextZoom,
  rangeMin,
  rangeMax,
  allowNegativeFrequencies = false,
}: {
  currentZoom: number;
  currentPan: number;
  nextZoom: number;
  rangeMin: number;
  rangeMax: number;
  allowNegativeFrequencies?: boolean;
}) => {
  const fullSpan = rangeMax - rangeMin;
  if (!Number.isFinite(fullSpan) || fullSpan <= 0) {
    return currentPan;
  }

  const safeNextZoom = Number.isFinite(nextZoom) && nextZoom > 0 ? nextZoom : 1;

  const nextVisualSpan = fullSpan / safeNextZoom;
  const center = (rangeMin + rangeMax) / 2;
  const lowerDisplayBound = allowNegativeFrequencies
    ? Number.NEGATIVE_INFINITY
    : rangeMin;
  const minPan = Number.isFinite(lowerDisplayBound)
    ? lowerDisplayBound + nextVisualSpan / 2 - center
    : Number.NEGATIVE_INFINITY;
  const maxPan = allowNegativeFrequencies
    ? Number.POSITIVE_INFINITY
    : rangeMax - nextVisualSpan / 2 - center;
  return clamp(currentPan, minPan, maxPan);
};

export const getRetunedVizPanForZoomChange = ({
  currentPan,
  nextZoom,
  rangeMin,
  rangeMax,
  bounds,
}: {
  currentPan: number;
  nextZoom: number;
  rangeMin: number;
  rangeMax: number;
  bounds?: { min: number; max: number } | null;
}): ZoomRetuneResult => {
  const fullSpan = rangeMax - rangeMin;
  if (!Number.isFinite(fullSpan) || fullSpan <= 0) {
    return {
      frequencyRange: { min: rangeMin, max: rangeMax },
      pan: currentPan,
      retuned: false,
    };
  }

  const safeNextZoom = Number.isFinite(nextZoom) && nextZoom > 0 ? nextZoom : 1;
  if (safeNextZoom <= 1) {
    return {
      frequencyRange: { min: rangeMin, max: rangeMax },
      pan: 0,
      retuned: false,
    };
  }

  const visualSpan = fullSpan / safeNextZoom;
  const maxPan = Math.max(0, fullSpan / 2 - visualSpan / 2);
  if (Math.abs(currentPan) <= maxPan) {
    return {
      frequencyRange: { min: rangeMin, max: rangeMax },
      pan: currentPan,
      retuned: false,
    };
  }

  const oldCenter = (rangeMin + rangeMax) / 2;
  const visualCenter = oldCenter + currentPan;
  const targetPan = clamp(currentPan, -maxPan, maxPan);
  let nextCenter = visualCenter - targetPan;
  let nextMin = nextCenter - fullSpan / 2;
  let nextMax = nextCenter + fullSpan / 2;

  if (
    bounds &&
    Number.isFinite(bounds.min) &&
    Number.isFinite(bounds.max) &&
    bounds.max > bounds.min
  ) {
    if (fullSpan >= bounds.max - bounds.min) {
      nextMin = bounds.min;
      nextMax = bounds.max;
    } else {
      if (nextMin < bounds.min) {
        nextMin = bounds.min;
        nextMax = nextMin + fullSpan;
      }
      if (nextMax > bounds.max) {
        nextMax = bounds.max;
        nextMin = nextMax - fullSpan;
      }
    }
    nextCenter = (nextMin + nextMax) / 2;
  }

  return {
    frequencyRange: { min: nextMin, max: nextMax },
    pan: clamp(visualCenter - nextCenter, -maxPan, maxPan),
    retuned: nextMin !== rangeMin || nextMax !== rangeMax,
  };
};
