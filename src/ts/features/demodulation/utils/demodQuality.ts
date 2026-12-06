import type { TemporalResolution } from "@n-apt/math/temporalResolution";

// RTL-SDR sustains 60 FPS at 32,768; 65,536 is available but is a 48 FPS mode.
export const DEMOD_MIN_FFT_SIZE = 32_768;
export const DEMOD_REQUIRED_TEMPORAL_RESOLUTION: TemporalResolution =
  "lossless";

export const resolveDemodFftSizeOptions = ({
  capabilitySizes,
  configuredSizes,
  defaultSize,
  maximumSize,
}: {
  capabilitySizes?: readonly number[] | null;
  configuredSizes?: readonly number[] | null;
  defaultSize?: number | null;
  maximumSize?: number | null;
}): number[] => {
  const normalize = (sizes: readonly number[] | null | undefined) =>
    Array.from(
      new Set(
        (sizes ?? []).filter(
          (size) => Number.isSafeInteger(size) && size > 0,
        ),
      ),
    ).sort((left, right) => left - right);

  const advertised = normalize(capabilitySizes);
  if (advertised.length > 0) return advertised;

  const configured = normalize(configuredSizes);
  const minimum = DEMOD_MIN_FFT_SIZE;
  const canUseMinimum =
    typeof maximumSize === "number" &&
    Number.isFinite(maximumSize) &&
    maximumSize >= minimum;

  if (configured.length > 0) {
    if (!configured.some((size) => size >= minimum) && canUseMinimum) {
      configured.push(minimum);
      configured.sort((left, right) => left - right);
    }
    return configured;
  }

  if (
    typeof defaultSize === "number" &&
    Number.isSafeInteger(defaultSize) &&
    defaultSize >= minimum
  ) {
    return [defaultSize];
  }

  if (canUseMinimum) return [minimum];

  return typeof defaultSize === "number" && Number.isSafeInteger(defaultSize)
    ? [defaultSize]
    : [];
};

export interface DemodQualitySettings {
  fftSize: number;
  temporalResolution: TemporalResolution;
}

type DemodQualityNode = {
  id: string;
  data?: {
    radioOptions?: boolean;
    stimulusOptions?: boolean;
  } | null;
};

type DemodQualityEdge = {
  source: string;
  target: string;
};

const isConnectedQualityNode = (
  node: DemodQualityNode,
  edges: DemodQualityEdge[],
) => {
  return edges.some(
    (edge) => edge.source === node.id || edge.target === node.id,
  );
};

export const hasConnectedDemodQualityNode = (
  nodes: DemodQualityNode[],
  edges: DemodQualityEdge[],
) => {
  return nodes.some(
    (node) =>
      (node.data?.radioOptions || node.data?.stimulusOptions) &&
      isConnectedQualityNode(node, edges),
  );
};

export const getDemodQualityLockedFftSizes = (
  fftSizeOptions: number[],
  minimumFftSize: number = DEMOD_MIN_FFT_SIZE,
  currentFftSize?: number,
) => {
  const filtered = fftSizeOptions
    .filter((size) => Number.isFinite(size) && size >= minimumFftSize)
    .sort((a, b) => a - b);

  if (
    typeof currentFftSize === "number" &&
    Number.isFinite(currentFftSize) &&
    currentFftSize >= minimumFftSize &&
    !filtered.includes(currentFftSize)
  ) {
    filtered.push(currentFftSize);
    filtered.sort((a, b) => a - b);
  }

  if (filtered.length > 0) {
    return filtered;
  }

  return [minimumFftSize];
};

export const beforeDemodEnforceQuality = (
  settings: DemodQualitySettings,
  isLocked: boolean,
  minimumFftSize: number = DEMOD_MIN_FFT_SIZE,
) => {
  if (!isLocked) {
    return settings;
  }

  return {
    fftSize: Math.max(settings.fftSize, minimumFftSize),
    temporalResolution: DEMOD_REQUIRED_TEMPORAL_RESOLUTION,
  };
};
