import { memo, useRef, useEffect, useState, useMemo, useCallback } from "react";
import styled, { useTheme } from "styled-components";
import { useAppSelector } from "@n-apt/redux";
import { WATERFALL_CANVAS_BG, FFT_MIN_DB, FFT_MAX_DB } from "@n-apt/consts";
import CanvasPlaceholder, {
  type CanvasPlaceholderState,
} from "@n-apt/ui/CanvasPlaceholder";
import { useDrawWebGPUFIFOWaterfall } from "@n-apt/spectrum/hooks/useDrawWebGPUFIFOWaterfall";
import {
  createFifoWaterfall2DRenderer,
  type FifoWaterfall2DRenderer,
} from "@n-apt/spectrum/utils/rendering/fifoWaterfall2d";
import { acquireSharedWebGpuDevice } from "@n-apt/app/infrastructure/visualization/webgpuDevicePool";
import type { ColormapData } from "@n-apt/consts/colormaps";
import {
  DEFAULT_WATERFALL_BIN_SUBSET,
  selectWaterfallBinSubset,
  type WaterfallBinSubset,
} from "@n-apt/spectrum/public/waterfallBinSubset";
import { drawDiagonalStripePatternOnCanvas } from "@n-apt/layout/rendering/nonHardwarePattern";
import { normalizeWaterfallDbForColor } from "@n-apt/spectrum/utils/waterfallColor";

interface FrequencyRange {
  min: number;
  max: number;
}

interface FIFOWaterfallProps {
  width: number;
  height: number;
  waveform: Float32Array | null;
  /** Imperative latest-frame feed for live views. Updates are rendered
   * directly and do not travel through React state or component props. */
  waveformFeed?: {
    getCurrent: () => Float32Array | null;
    subscribe: (listener: (waveform: Float32Array) => void) => () => void;
    /** The feed replays its retained source rows when a renderer subscribes. */
    replayHistory?: boolean;
  };
  frequencyRange: FrequencyRange;
  onWaterfallBufferChange?: (buffer: Uint8ClampedArray) => void;
  /** Optional access to the rendered canvases for node-level snapshots. */
  onWaterfallCanvasReady?: (canvas: HTMLCanvasElement | null) => void;
  onWaterfallCaptureCanvasReady?: (
    getCanvas: (() => HTMLCanvasElement | null) | null,
  ) => void;
  onPatternOverlayCanvasReady?: (canvas: HTMLCanvasElement | null) => void;
  retuneSmear: number;
  isPaused: boolean;
  isVisible: boolean;
  performScalarResampling: (
    data: ArrayLike<number>,
    targetLength: number,
    output?: Float32Array,
  ) => ArrayLike<number>;
  /** Deprecated: FIFOWaterfall now consumes dB spectrum frames directly. */
  spectrumToAmplitude?: (
    data: number[],
    historyLimit: number,
    historyMax: number,
  ) => number[];
  fftMin?: number;
  fftMax?: number;
  isDeviceConnected?: boolean;
  awaitingDeviceData?: boolean;
  placeholderSourceLabel?: string;
  placeholderPaneLabel?: string;
  placeholderErrorReason?: string | null;
  placeholderState?: CanvasPlaceholderState | null;
  forceCanvas2D?: boolean;
  /** Accretive zoom expects callers to crop each incoming row. Immutable zoom
   * retains full-width history and changes the sampling window at draw time. */
  waterfallHistoryFill?: "accretive" | "immutable";
  historyZoom?: number;
  /** Normalized pan offset relative to the complete immutable history width. */
  historyPan?: number;
  colormap?: ColormapData;
  colormapName?: string;
  binSubset?: WaterfallBinSubset;
  /** Draw the non-hardware source stripe overlay above the waterfall plot. */
  nonHardwareSourcePattern?: boolean;
}

type CaptureRowColorCache = {
  width: number;
  minDb: number;
  maxDb: number;
  colormapLut: Uint8ClampedArray;
  resampler: FIFOWaterfallProps["performScalarResampling"];
  binSubsetKey: string;
  rows: WeakMap<Float32Array, Uint8ClampedArray>;
};

const WaterfallViewport = styled.div`
  display: flex;
  flex: 1;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  position: relative;
`;

const WaterfallCanvas = styled.canvas`
  display: block;
  flex: 1;
  width: 100%;
  height: 100%;
  max-width: 100%;
  max-height: 100%;
  min-width: 0;
  min-height: 0;
  background-color: ${({ theme }) =>
    theme.colors?.waterfallBackground ?? WATERFALL_CANVAS_BG};
`;

const WaterfallPatternOverlay = styled.canvas`
  position: absolute;
  inset: 0;
  z-index: 1;
  width: 100%;
  height: 100%;
  pointer-events: none;
  mix-blend-mode: difference;
`;

const isWebGPUSupported = () =>
  typeof navigator !== "undefined" && "gpu" in navigator;

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

const gradientStops: [number, number, number][] = [
  [0, 0, 50],
  [0, 120, 200],
  [0, 200, 120],
  [255, 210, 0],
  [255, 80, 0],
];
const ZERO_PLOT_MARGIN = { x: 0, y: 0 } as const;

const sampleGradient = (t: number): [number, number, number] => {
  const normalized = clamp01(t) * (gradientStops.length - 1);
  const lowerIndex = Math.floor(normalized);
  const upperIndex = Math.min(gradientStops.length - 1, lowerIndex + 1);
  const frac = normalized - lowerIndex;
  const lower = gradientStops[lowerIndex];
  const upper = gradientStops[upperIndex];
  return [
    lerp(lower[0], upper[0], frac),
    lerp(lower[1], upper[1], frac),
    lerp(lower[2], upper[2], frac),
  ];
};

// Precomputed 256-entry RGBA gradient LUT — eliminates per-pixel sampleGradient
// calls (Math.floor + lerp ×3) in the waterfall hot loop.
const GRADIENT_LUT_SIZE = 256;
const GRADIENT_LUT = new Uint8ClampedArray(GRADIENT_LUT_SIZE * 4);
{
  for (let i = 0; i < GRADIENT_LUT_SIZE; i++) {
    const [r, g, b] = sampleGradient(i / (GRADIENT_LUT_SIZE - 1));
    GRADIENT_LUT[i * 4] = r;
    GRADIENT_LUT[i * 4 + 1] = g;
    GRADIENT_LUT[i * 4 + 2] = b;
    GRADIENT_LUT[i * 4 + 3] = 255;
  }
}

const fillWaterfallBuffer = (
  buffer: Uint8ClampedArray,
  width: number,
  height: number,
) => {
  const [r, g, b] = sampleGradient(0);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      buffer[idx] = r;
      buffer[idx + 1] = g;
      buffer[idx + 2] = b;
      buffer[idx + 3] = 255;
    }
  }
};

const addWaterfallFrame = (
  buffer: Uint8ClampedArray,
  fftFrame: ArrayLike<number>,
  width: number,
  height: number,
  retuneSmear: number,
  _steps: number,
  minDb: number,
  maxDb: number,
  lut: Uint8ClampedArray = GRADIENT_LUT,
) => {
  // Shift all rows down by 1 using a single native memmove instead of
  // the previous O(width × height) nested loop with 4 assignments per pixel.
  const rowBytes = width * 4;
  buffer.copyWithin(rowBytes, 0, (height - 1) * rowBytes);

  // Fill the top row using the precomputed gradient LUT
  const lutMax = GRADIENT_LUT_SIZE - 1;
  const smear = Math.max(0, Math.min(Math.floor(retuneSmear), height - 1));

  for (let x = 0; x < width; x++) {
    const value = fftFrame[x];
    const dbValue = Number.isFinite(value) ? value : minDb;
    const lutIdx =
      Math.max(
        0,
        Math.min(
          lutMax,
          Math.round(normalizeWaterfallDbForColor(dbValue, minDb, maxDb) * lutMax),
        ),
      ) * 4;
    const r = lut[lutIdx];
    const g = lut[lutIdx + 1];
    const b = lut[lutIdx + 2];
    const idx = x * 4;
    buffer[idx] = r;
    buffer[idx + 1] = g;
    buffer[idx + 2] = b;
    buffer[idx + 3] = 255;

    for (let dy = 1; dy <= smear; dy++) {
      const smearIdx = (dy * width + x) * 4;
      buffer[smearIdx] = Math.max(buffer[smearIdx], r);
      buffer[smearIdx + 1] = Math.max(buffer[smearIdx + 1], g);
      buffer[smearIdx + 2] = Math.max(buffer[smearIdx + 2], b);
      buffer[smearIdx + 3] = 255;
    }
  }
};

export const FIFOWaterfall = memo<FIFOWaterfallProps>(
  ({
    width,
    height,
    waveform,
    waveformFeed,
    onWaterfallCanvasReady,
    onWaterfallCaptureCanvasReady,
    onPatternOverlayCanvasReady,
    onWaterfallBufferChange,
    retuneSmear,
    isPaused,
    isVisible,
    performScalarResampling,
    fftMin = FFT_MIN_DB,
    fftMax = FFT_MAX_DB,
    isDeviceConnected: _isDeviceConnected = true,
    awaitingDeviceData = false,
    placeholderSourceLabel,
    placeholderPaneLabel = "Waterfall",
    placeholderErrorReason = null,
    placeholderState: explicitPlaceholderState = null,
    forceCanvas2D = false,
    waterfallHistoryFill,
    historyZoom = 1,
    historyPan = 0,
    colormap,
    colormapName = "fifo-default",
    binSubset,
    nonHardwareSourcePattern = false,
  }) => {
    const theme = useTheme();
    const smootherWaterfall = useAppSelector((s) => s.settings.smootherWaterfall);
    const preferredHistoryFill = useAppSelector((s) => s.settings.waterfallHistoryFill);
    const effectiveHistoryFill = waterfallHistoryFill ?? preferredHistoryFill;
    const waterfallBackground =
      theme.colors?.waterfallBackground ?? WATERFALL_CANVAS_BG;
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const patternOverlayRef = useRef<HTMLCanvasElement>(null);
    const setWaterfallCanvasRef = useCallback(
      (canvas: HTMLCanvasElement | null) => {
        canvasRef.current = canvas;
        onWaterfallCanvasReady?.(canvas);
      },
      [onWaterfallCanvasReady],
    );
    const setPatternOverlayCanvasRef = useCallback(
      (canvas: HTMLCanvasElement | null) => {
        patternOverlayRef.current = canvas;
        onPatternOverlayCanvasReady?.(canvas);
      },
      [onPatternOverlayCanvasReady],
    );
    const viewportRef = useRef<HTMLDivElement>(null);
    const localBufferRef = useRef<Uint8ClampedArray | null>(null);
    const bufferDimsRef = useRef<{ width: number; height: number } | null>(
      null,
    );
    const lastWaveformRef = useRef<Float32Array | null>(null);
    const waveformRef = useRef(waveform);
    waveformRef.current = waveform;
    // A live feed owns frame delivery; its changing snapshot prop is not a
    // reason to redraw the entire canvas during every VFO update.
    const standaloneWaveform = waveformFeed ? null : waveform;
    const lastAppendedWaveformRef = useRef<Float32Array | null>(null);
    const lastAppendedWaveformSnapshotRef = useRef<Float32Array | null>(null);
    const lastPaletteReplayKeyRef = useRef<string | null>(null);
    const onWaterfallBufferChangeRef = useRef(onWaterfallBufferChange);
    onWaterfallBufferChangeRef.current = onWaterfallBufferChange;
    const isReplayingHistoryRef = useRef(false);
    const hasDrawnWaveformRef = useRef(false);
    const liveDrawRef = useRef<
      ((waveform: Float32Array, appendRow?: boolean) => void) | null
    >(null);
    const hasFeedFrameRef = useRef(Boolean(waveformFeed?.getCurrent()?.length));
    const [hasFeedFrame, setHasFeedFrame] = useState(hasFeedFrameRef.current);
    const scalarResampleOutputRef = useRef<Float32Array | null>(null);
    const resizeFrameRef = useRef<number | null>(null);
    const contextCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const context2DRef = useRef<CanvasRenderingContext2D | null>(null);
    const canvas2DRendererRef = useRef<FifoWaterfall2DRenderer | null>(null);
    if (canvas2DRendererRef.current === null) {
      canvas2DRendererRef.current = createFifoWaterfall2DRenderer();
    }
    const canvas2DRenderer = canvas2DRendererRef.current;
    const getCanvas2DContext = useCallback((canvas: HTMLCanvasElement) => {
      if (contextCanvasRef.current !== canvas) {
        contextCanvasRef.current = canvas;
        context2DRef.current = canvas.getContext("2d");
      }
      return context2DRef.current;
    }, []);
    const [gpuDevice, setGpuDevice] = useState<GPUDevice | null>(null);
    const [gpuFormat, setGpuFormat] = useState<GPUTextureFormat | null>(null);
    const [rendererMode, setRendererMode] = useState<
      "initializing" | "webgpu" | "2d"
    >(() => (forceCanvas2D || !isWebGPUSupported() ? "2d" : "initializing"));
    const paletteReplayKey =
      rendererMode === "2d" && waveformFeed?.replayHistory
        ? colormapName
        : null;
    const [rendererError, setRendererError] = useState<string | null>(null);
    const {
      drawWebGPUFIFOWaterfall,
      cleanup: cleanupWebGPUFIFOWaterfall,
      getLastError,
    } = useDrawWebGPUFIFOWaterfall();
    const [viewportSize, setViewportSize] = useState({
      width: width,
      height: height,
    });
    const colormapLut = useMemo(() => {
      if (!colormap?.length) return GRADIENT_LUT;
      const lut = new Uint8ClampedArray(GRADIENT_LUT_SIZE * 4);
      for (let i = 0; i < GRADIENT_LUT_SIZE; i++) {
        const color =
          colormap[
            Math.min(
              colormap.length - 1,
              Math.round((i / 255) * (colormap.length - 1)),
            )
          ];
        lut[i * 4] = color[0];
        lut[i * 4 + 1] = color[1];
        lut[i * 4 + 2] = color[2];
        lut[i * 4 + 3] = 255;
      }
      return lut;
    }, [colormap]);

    const captureCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const captureBufferRef = useRef<Uint8ClampedArray | null>(null);
    const captureRowColorCacheRef = useRef<CaptureRowColorCache | null>(null);
    const captureCanvasRendererRef = useRef<FifoWaterfall2DRenderer | null>(
      null,
    );
    if (captureCanvasRendererRef.current === null) {
      captureCanvasRendererRef.current = createFifoWaterfall2DRenderer();
    }
    const getWaterfallCaptureCanvas = useCallback(() => {
      if (!waveformFeed?.replayHistory) return null;
      const dimensions = bufferDimsRef.current;
      if (!dimensions) return null;
      const { width: renderWidth, height: renderHeight } = dimensions;
      const bufferLength = renderWidth * renderHeight * 4;
      if (captureBufferRef.current?.length !== bufferLength) {
        captureBufferRef.current = new Uint8ClampedArray(bufferLength);
      }
      const sourceRows: Float32Array[] = [];
      waveformFeed.subscribe((row) => {
        if (row.length > 0) sourceRows.push(row);
      })();

      const selectedBinSubset = binSubset ?? DEFAULT_WATERFALL_BIN_SUBSET;
      const binSubsetKey = `${selectedBinSubset.mode}:${selectedBinSubset.parity}`;
      let rowColorCache = captureRowColorCacheRef.current;
      if (
        !rowColorCache ||
        rowColorCache.width !== renderWidth ||
        rowColorCache.minDb !== fftMin ||
        rowColorCache.maxDb !== fftMax ||
        rowColorCache.colormapLut !== colormapLut ||
        rowColorCache.resampler !== performScalarResampling ||
        rowColorCache.binSubsetKey !== binSubsetKey
      ) {
        rowColorCache = {
          width: renderWidth,
          minDb: fftMin,
          maxDb: fftMax,
          colormapLut,
          resampler: performScalarResampling,
          binSubsetKey,
          rows: new WeakMap(),
        };
        captureRowColorCacheRef.current = rowColorCache;
      }

      const cachedRows = rowColorCache.rows;
      const colorizeRow = (row: Float32Array) => {
        const cached = cachedRows.get(row);
        if (cached) return cached;

        const selected = selectWaterfallBinSubset(row, selectedBinSubset);
        const resampled = new Float32Array(renderWidth);
        const renderedRow = performScalarResampling(
          selected,
          renderWidth,
          resampled,
        );
        if (renderedRow !== resampled) resampled.set(renderedRow);

        const colors = new Uint8ClampedArray(renderWidth * 4);
        const lutMax = GRADIENT_LUT_SIZE - 1;
        for (let x = 0; x < renderWidth; x++) {
          const value = Number.isFinite(resampled[x]) ? resampled[x] : fftMin;
          const lutIndex =
            Math.max(
              0,
              Math.min(
                lutMax,
                Math.round(normalizeWaterfallDbForColor(value, fftMin, fftMax) * lutMax),
              ),
            ) * 4;
          const pixelIndex = x * 4;
          colors[pixelIndex] = colormapLut[lutIndex];
          colors[pixelIndex + 1] = colormapLut[lutIndex + 1];
          colors[pixelIndex + 2] = colormapLut[lutIndex + 2];
          colors[pixelIndex + 3] = 255;
        }
        cachedRows.set(row, colors);
        return colors;
      };

      const buffer = captureBufferRef.current;
      const visibleRowCount = Math.min(sourceRows.length, renderHeight);
      if (visibleRowCount === 0) {
        fillWaterfallBuffer(buffer, renderWidth, renderHeight);
      } else {
        // Expand populated history to fill the capture without blending hues.
        const bytesPerRow = renderWidth * 4;
        for (let y = 0; y < renderHeight; y++) {
          const age = Math.floor((y * visibleRowCount) / renderHeight);
          const sourceRow = sourceRows[sourceRows.length - 1 - age];
          buffer.set(colorizeRow(sourceRow), y * bytesPerRow);
        }
      }

      const canvas =
        captureCanvasRef.current ?? document.createElement("canvas");
      captureCanvasRef.current = canvas;
      if (canvas.width !== renderWidth) canvas.width = renderWidth;
      if (canvas.height !== renderHeight) canvas.height = renderHeight;
      const context = canvas.getContext("2d");
      if (!context) return null;
      captureCanvasRendererRef.current!.draw(
        context,
        renderWidth,
        renderHeight,
        buffer,
        0,
        0,
        effectiveHistoryFill === "immutable" ? historyZoom : 1,
        effectiveHistoryFill === "immutable" ? historyPan : 0,
      );
      return canvas;
    }, [
      waveformFeed,
      binSubset,
      performScalarResampling,
      fftMin,
      fftMax,
      colormapLut,
      effectiveHistoryFill,
      historyZoom,
      historyPan,
    ]);
    useEffect(() => {
      onWaterfallCaptureCanvasReady?.(getWaterfallCaptureCanvas);
      return () => onWaterfallCaptureCanvasReady?.(null);
    }, [getWaterfallCaptureCanvas, onWaterfallCaptureCanvasReady]);

    useEffect(() => {
      let cancelled = false;
      const init = async () => {
        if (forceCanvas2D) {
          setGpuDevice(null);
          setGpuFormat(null);
          setRendererMode("2d");
          return;
        }
        if (!isWebGPUSupported()) {
          setRendererMode("2d");
          return;
        }
        const device = await acquireSharedWebGpuDevice();
        if (cancelled) return;
        if (!device) {
          setRendererMode("2d");
          return;
        }
        setGpuDevice(device);
        setGpuFormat(navigator.gpu.getPreferredCanvasFormat());
        setRendererMode("webgpu");
      };
      void init();
      return () => {
        cancelled = true;
      };
    }, [forceCanvas2D]);

    const placeholderState = useMemo<CanvasPlaceholderState | null>(() => {
      // Placeholder authority lives in liveSourceLifecycle (via route props).
      // This waterfall only renders the supplied state / error reason.
      if (explicitPlaceholderState) return explicitPlaceholderState;
      const hasWaveform = !!(waveform && waveform.length > 0) || hasFeedFrame;

      if (placeholderErrorReason) {
        return {
          kind: "error",
          sourceLabel: placeholderSourceLabel,
          reason: placeholderErrorReason,
        };
      }

      if (awaitingDeviceData || !hasWaveform) {
        return {
          kind: "loading",
          sourceLabel: placeholderSourceLabel,
          paneLabel: placeholderPaneLabel,
        };
      }

      return null;
    }, [
      awaitingDeviceData,
      placeholderErrorReason,
      explicitPlaceholderState,
      placeholderPaneLabel,
      placeholderSourceLabel,
      waveform,
      hasFeedFrame,
    ]);

    useEffect(() => {
      const canvas = patternOverlayRef.current;
      if (!canvas) return;

      const dpr =
        typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
      const { width: cssWidth, height: cssHeight } = viewportSize;
      const renderWidth = Math.max(1, Math.round(cssWidth * (smootherWaterfall ? Math.min(dpr, 2048 / cssWidth) : dpr)));
      const renderHeight = Math.max(1, Math.round(cssHeight * dpr));
      if (canvas.width !== renderWidth) canvas.width = renderWidth;
      if (canvas.height !== renderHeight) canvas.height = renderHeight;

      const context = canvas.getContext("2d");
      if (!context) return;
      context.setTransform(renderWidth / cssWidth, 0, 0, renderHeight / cssHeight, 0, 0);
      context.clearRect(0, 0, cssWidth, cssHeight);

      if (nonHardwareSourcePattern && !placeholderState) {
        drawDiagonalStripePatternOnCanvas(context, {
          x: 0,
          y: 0,
          width: cssWidth,
          height: cssHeight,
        });
      }
    }, [
      nonHardwareSourcePattern,
      placeholderState,
      viewportSize.width,
      viewportSize.height,
      smootherWaterfall,
    ]);

    const resolveCssSize = () => viewportSize;

    // Initialize buffer if needed
    useEffect(() => {
      const viewport = viewportRef.current;
      if (!viewport) return;

      const updateSize = () => {
        if (resizeFrameRef.current !== null) {
          window.cancelAnimationFrame(resizeFrameRef.current);
        }
        resizeFrameRef.current = window.requestAnimationFrame(() => {
          const measuredWidth = viewport.offsetWidth;
          const measuredHeight = viewport.offsetHeight;
          if (measuredWidth < 2 || measuredHeight < 2) return;

          setViewportSize((current) => {
            const nextWidth = Math.max(1, Math.round(measuredWidth || width));
            const nextHeight = Math.max(
              1,
              Math.round(measuredHeight || height),
            );
            if (current.width === nextWidth && current.height === nextHeight) {
              return current;
            }
            return { width: nextWidth, height: nextHeight };
          });
        });
      };

      updateSize();
      const observer = new ResizeObserver(updateSize);
      observer.observe(viewport);
      return () => {
        if (resizeFrameRef.current !== null) {
          window.cancelAnimationFrame(resizeFrameRef.current);
          resizeFrameRef.current = null;
        }
        observer.disconnect();
      };
    }, [width, height]);

    // Initialize buffer if needed
    useEffect(() => {
      const dpr =
        typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
      const { width, height } = resolveCssSize();
      const renderWidth = Math.max(1, Math.round(width * (smootherWaterfall ? Math.min(dpr, 2048 / width) : dpr)));
      const renderHeight = Math.max(1, Math.round(height * dpr));
      const expectedLen = renderWidth * renderHeight * 4;
      const previousDims = bufferDimsRef.current;
      if (
        !localBufferRef.current ||
        localBufferRef.current.length !== expectedLen ||
        !previousDims ||
        previousDims.width !== renderWidth ||
        previousDims.height !== renderHeight
      ) {
        localBufferRef.current = new Uint8ClampedArray(expectedLen);
        fillWaterfallBuffer(localBufferRef.current, renderWidth, renderHeight);
        bufferDimsRef.current = { width: renderWidth, height: renderHeight };
        lastWaveformRef.current = null;
        lastAppendedWaveformRef.current = null;
        lastAppendedWaveformSnapshotRef.current = null;
        hasDrawnWaveformRef.current = false;
        onWaterfallBufferChange?.(localBufferRef.current);
      }
    }, [viewportSize.width, viewportSize.height, onWaterfallBufferChange, smootherWaterfall]);

    // Render waterfall
    useEffect(() => {
      if (!isVisible || !canvasRef.current) return;
      // A canvas can only own one context type. Do not acquire Canvas2D while
      // WebGPU discovery is pending, or the later WebGPU context will be null.
      if (rendererMode === "initializing") return;

      const canvas = canvasRef.current;
      const hasWebGPU = !!(
        rendererMode === "webgpu" &&
        gpuDevice &&
        gpuFormat &&
        canvas
      );

      const dpr =
        typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
      const { width: cssWidth, height: cssHeight } = resolveCssSize();
      const renderWidth = Math.max(1, Math.round(cssWidth * (smootherWaterfall ? Math.min(dpr, 2048 / cssWidth) : dpr)));
      const renderHeight = Math.max(1, Math.round(cssHeight * dpr));

      // Update canvas dimensions only if they changed to avoid clearing the drawing buffer unnecessarily
      if (canvas.width !== renderWidth) {
        canvas.width = renderWidth;
      }
      if (canvas.height !== renderHeight) {
        canvas.height = renderHeight;
      }
      if (canvas.style.width !== `${cssWidth}px`) {
        canvas.style.width = `${cssWidth}px`;
      }
      if (canvas.style.height !== `${cssHeight}px`) {
        canvas.style.height = `${cssHeight}px`;
      }

      const initialWaveform = waveformFeed?.getCurrent() ?? waveformRef.current;
      const showPlaceholder =
        !!placeholderErrorReason ||
        !initialWaveform ||
        initialWaveform.length === 0;

      if (showPlaceholder) {
        if (!hasWebGPU) {
          const ctx = getCanvas2DContext(canvas);
          if (ctx) {
            ctx.setTransform(renderWidth / cssWidth, 0, 0, renderHeight / cssHeight, 0, 0);
            ctx.fillStyle = waterfallBackground;
            ctx.fillRect(0, 0, cssWidth, cssHeight);
          }
        }
        if (!waveformFeed) return;
      }

      if (initialWaveform) {
        lastWaveformRef.current = initialWaveform;
      }

      const buffer = localBufferRef.current;
      if (!buffer) return;

      const drawFrame = (renderWaveform: Float32Array, appendRow = true) => {
        const freezeAfterPreview =
          !isReplayingHistoryRef.current &&
          isPaused &&
          hasDrawnWaveformRef.current;
        // Prop/effect redraws can be caused by zoom, pan, theme, or layout.
        // Feed notifications explicitly opt into a new history row, including
        // when the producer reuses and mutates the same typed-array object.
        const freezeFrame = freezeAfterPreview || !appendRow;
        if (hasWebGPU && gpuDevice && gpuFormat) {
          const rendered = drawWebGPUFIFOWaterfall({
            canvas,
            device: gpuDevice,
            format: gpuFormat,
            fftData: renderWaveform,
            fftMin,
            fftMax,
            driftAmount: retuneSmear * dpr,
            freeze: freezeFrame,
            wfSmooth: true,
            colormap: colormap ?? gradientStops,
            colormapName,
            plotMargin: ZERO_PLOT_MARGIN,
            backgroundColor: waterfallBackground,
            historyZoom: effectiveHistoryFill === "immutable" ? historyZoom : 1,
            historyPan: effectiveHistoryFill === "immutable" ? historyPan : 0,
            binSubset,
            onReady: () => {
              if (waveformFeed?.replayHistory) {
                // Draw attempts during pipeline initialization leave no rows
                // in the texture. Refill it from the current source window.
                hasDrawnWaveformRef.current = false;
                const unsubscribe = waveformFeed.subscribe((row) => {
                  liveDrawRef.current?.(row, true);
                });
                unsubscribe();
              } else {
                liveDrawRef.current?.(renderWaveform, true);
              }
            },
            onError: () => {
              const error = getLastError();
              setRendererError(error);
              cleanupWebGPUFIFOWaterfall();
              setGpuDevice(null);
              setGpuFormat(null);
              setRendererMode("2d");
            },
          });
          if (!rendered) {
            setRendererError(getLastError());
            cleanupWebGPUFIFOWaterfall();
            setGpuDevice(null);
            setGpuFormat(null);
            setRendererMode("2d");
          } else {
            hasDrawnWaveformRef.current = true;
            if (!freezeFrame) {
              lastAppendedWaveformRef.current = renderWaveform;
              if (!waveformFeed) {
                lastAppendedWaveformSnapshotRef.current = new Float32Array(
                  renderWaveform,
                );
              }
            }
          }
          return;
        }

        if (!freezeFrame) {
          // A paused standby target consumes one requested preview row, then
          // freezes it. Active targets continue adding every delivered row.
          if (
            !scalarResampleOutputRef.current ||
            scalarResampleOutputRef.current.length !== renderWidth
          ) {
            scalarResampleOutputRef.current = new Float32Array(renderWidth);
          }
          const resampled = performScalarResampling(
            selectWaterfallBinSubset(
              renderWaveform,
              binSubset ?? DEFAULT_WATERFALL_BIN_SUBSET,
            ) as any,
            renderWidth,
            scalarResampleOutputRef.current,
          );

          addWaterfallFrame(
            buffer,
            resampled,
            renderWidth,
            renderHeight,
            retuneSmear * dpr,
            1,
            fftMin,
            fftMax,
            colormapLut,
          );

          hasDrawnWaveformRef.current = true;
          lastAppendedWaveformRef.current = renderWaveform;
          if (!waveformFeed) {
            lastAppendedWaveformSnapshotRef.current = new Float32Array(
              renderWaveform,
            );
          }
          onWaterfallBufferChange?.(buffer);
        }

        // Draw the waterfall via Canvas2D fallback
        const ctx = getCanvas2DContext(canvas);
        if (ctx) {
          canvas2DRenderer.draw(
            ctx,
            renderWidth,
            renderHeight,
            buffer,
            0,
            0,
            effectiveHistoryFill === "immutable" ? historyZoom : 1,
            effectiveHistoryFill === "immutable" ? historyPan : 0,
          );
        }
      };

      liveDrawRef.current = drawFrame;
      const renderWaveform = initialWaveform ?? lastWaveformRef.current;
      if (renderWaveform) {
        const lastSnapshot = lastAppendedWaveformSnapshotRef.current;
        const sameWaveformContents =
          lastAppendedWaveformRef.current === renderWaveform &&
          lastSnapshot?.length === renderWaveform.length &&
          lastSnapshot.every((value, index) =>
            Object.is(value, renderWaveform[index]),
          );
        const appendRow = !waveformFeed && !sameWaveformContents;
        drawFrame(renderWaveform, appendRow);
      }

      return () => {
        if (liveDrawRef.current === drawFrame) liveDrawRef.current = null;
      };
    }, [
      viewportSize.width,
      viewportSize.height,
      standaloneWaveform,
      waveformFeed,
      isPaused,
      isVisible,
      retuneSmear,
      performScalarResampling,
      fftMin,
      fftMax,
      colormap,
      colormapName,
      binSubset,
      colormapLut,
      waterfallBackground,
      getCanvas2DContext,
      onWaterfallBufferChange,
      awaitingDeviceData,
      gpuDevice,
      gpuFormat,
      rendererMode,
      drawWebGPUFIFOWaterfall,
      cleanupWebGPUFIFOWaterfall,
      getLastError,
      effectiveHistoryFill,
      historyZoom,
      historyPan,
    ]);

    useEffect(() => {
      if (!waveformFeed || rendererMode === "initializing") return;
      const previousPaletteReplayKey = lastPaletteReplayKeyRef.current;
      const paletteChanged = previousPaletteReplayKey !== paletteReplayKey;
      lastPaletteReplayKeyRef.current = paletteReplayKey;
      const shouldReplayPaletteHistory =
        previousPaletteReplayKey !== null &&
        paletteReplayKey !== null &&
        paletteChanged &&
        waveformFeed.replayHistory === true;
      if (shouldReplayPaletteHistory) {
        const buffer = localBufferRef.current;
        const dimensions = bufferDimsRef.current;
        if (buffer && dimensions) {
          fillWaterfallBuffer(buffer, dimensions.width, dimensions.height);
          hasDrawnWaveformRef.current = false;
          lastAppendedWaveformRef.current = null;
          lastAppendedWaveformSnapshotRef.current = null;
          onWaterfallBufferChangeRef.current?.(buffer);
        }
      }
      if (!waveformFeed.replayHistory) {
        const current = waveformFeed.getCurrent();
        if (current?.length) {
          hasFeedFrameRef.current = true;
          setHasFeedFrame(true);
          liveDrawRef.current?.(current, true);
        }
      }
      isReplayingHistoryRef.current = shouldReplayPaletteHistory;
      const unsubscribe = waveformFeed.subscribe((nextWaveform) => {
        if (!nextWaveform.length) return;
        if (!hasFeedFrameRef.current) {
          hasFeedFrameRef.current = true;
          setHasFeedFrame(true);
        }
        lastWaveformRef.current = nextWaveform;
        liveDrawRef.current?.(nextWaveform, true);
      });
      isReplayingHistoryRef.current = false;
      return unsubscribe;
    }, [waveformFeed, rendererMode, paletteReplayKey]);

    useEffect(
      () => () => cleanupWebGPUFIFOWaterfall(),
      [cleanupWebGPUFIFOWaterfall],
    );

    return (
      <WaterfallViewport ref={viewportRef}>
        <WaterfallCanvas
          key={rendererMode}
          ref={setWaterfallCanvasRef}
          data-renderer-mode={rendererMode}
          data-renderer-error={rendererError ?? undefined}
          data-waveform-length={
            waveform?.length ?? waveformFeed?.getCurrent()?.length ?? 0
          }
        />
        {nonHardwareSourcePattern && !placeholderState && (
          <WaterfallPatternOverlay
            ref={setPatternOverlayCanvasRef}
            data-testid="fifo-waterfall-pattern-overlay"
          />
        )}
        {placeholderState && <CanvasPlaceholder state={placeholderState} />}
      </WaterfallViewport>
    );
  },
);

FIFOWaterfall.displayName = "FIFOWaterfall";
