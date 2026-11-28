/** @jest-environment jsdom */
import fs from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import FFTCanvas from "@n-apt/spectrum/FFTCanvas";
import type { FFTCanvasHandle } from "@n-apt/spectrum/FFTCanvas";
import {
  getLatestLiveFrame,
  getLiveFrameSignature,
  resolveEffectiveDbmOffsetDb,
  resolveTxModeDeviceName,
  resolveLiveFrameRenderableFrequencyRange,
  shouldRenderWaterfallWithFrameOrRestore,
  shouldCreatePausedFallbackWaveform,
  resolveDemodFocusOverlay,
  shouldDrawZoomMarkersForCanvas,
  getNodePreviewSelectionBarLabels,
  getNodePreviewVfoScaleTicks,
  getCanvasPixelRatio,
  shouldClearBlockingPlaceholder,
  shouldAccumulateFullChannelWaveform,
  shouldApplyNonHardwareSourcePattern,
  shouldPublishProcessedSpectrumFrame,
  shouldRepaintCachedSpectrumForViewportChange,
  createVizPanScheduler,
  resolveMirrorPanPropSync,
  createGestureRangeEchoTracker,
  invertSpectrumVertically,
  formatTxIfftSizeLabel,
} from "@n-apt/spectrum/FFTCanvas";
import { SpectrumProvider } from "@n-apt/spectrum/hooks/useSpectrumStore";
import { MemoryRouter } from "react-router";
import { createTestStore, TestWrapper as BaseTestWrapper } from "./testUtils";
import { ThemeProvider } from "styled-components";
import { THEME_TOKENS } from "@n-apt/consts/theme";
import { createFFTVisualizerMachine } from "@n-apt/app/infrastructure/visualization/fftVisualizerMachine";
import { createRef } from "react";
import { NATIVE_CLASSIFIER_DOWNLOADS_STORAGE_KEY } from "@n-apt/classification/native/nativeClassifierDownloads";

const processIqToDbmSpectrumMock = jest.fn(() => new Float32Array([1, 2, 3]));
const cleanupSpectrumMock = jest.fn();
const drawSpectrumMock = jest.fn(() => true);
const mockGridOverlayRenderer = {};
const mockMarkersOverlayRenderer = {};

const canvasDefaultState = createTestStore().getState();
const canvasTestState = {
  ...canvasDefaultState,
  spectrum: {
    ...canvasDefaultState.spectrum,
    useAppPpmCorrection: false,
  },
};
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <BaseTestWrapper preloadedState={canvasTestState}>{children}</BaseTestWrapper>
);

// FFTCanvas component tests exercise the synchronous CPU path. The shared
// Worker mock in setup.ts does not execute workers, so report that the worker
// is unavailable and let the component use its production fallback.
jest.mock("@n-apt/spectrum/hooks/useSpectrumWorker", () => ({
  useSpectrumWorker: () => ({
    readSpectrum: () => undefined,
    fallbackRequired: true,
    backend: null,
  }),
}));

it("keeps the mirrored pan publisher usable after lifecycle cleanup", () => {
  jest.useFakeTimers();
  const publish = jest.fn();
  try {
    const scheduler = createVizPanScheduler(publish);

    scheduler.submit(-4, "gesture");
    expect(publish).toHaveBeenLastCalledWith(-4);
    scheduler.cancel();
    scheduler.submit(-8, "gesture");
    expect(publish).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(50);

    expect(publish).toHaveBeenLastCalledWith(-8);
  } finally {
    jest.useRealTimers();
  }
});

it("publishes the first mirror-pan tick immediately and coalesces the rest", () => {
  jest.useFakeTimers();
  const publish = jest.fn();
  try {
    const scheduler = createVizPanScheduler(publish);

    scheduler.submit(-4, "gesture");
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenLastCalledWith(-4);

    scheduler.submit(-8, "gesture");
    expect(publish).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(50);

    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith(-8);
    scheduler.cancel();
  } finally {
    jest.useRealTimers();
  }
});

it("does not rewind a pending mirror gesture from a stale Redux pan", () => {
  expect(
    resolveMirrorPanPropSync({
      pendingPublish: true,
      incomingPan: 0,
      lastPublishedPan: -120_000,
      livePan: -120_000,
    }),
  ).toEqual({ applyIncomingPan: false, clearPendingPublish: false });

  expect(
    resolveMirrorPanPropSync({
      pendingPublish: true,
      incomingPan: -120_000,
      lastPublishedPan: -120_000,
      livePan: -120_000,
    }),
  ).toEqual({ applyIncomingPan: true, clearPendingPublish: true });
});

it("does not rewind past a flush echo once the gesture advanced further", () => {
  // The scheduler publishes at cadence while ticks keep advancing the ref.
  // When the flush echo lands, the live ref has moved past it: acknowledging
  // the echo must not rewind the viewport to the flushed (stale) value on
  // every cycle — that is the scroll jump-back.
  expect(
    resolveMirrorPanPropSync({
      pendingPublish: true,
      incomingPan: -120_000,
      lastPublishedPan: -120_000,
      livePan: -100_000,
    }),
  ).toEqual({ applyIncomingPan: false, clearPendingPublish: false });
});

it("lets an external tune win when no gesture is in flight", () => {
  expect(
    resolveMirrorPanPropSync({
      pendingPublish: false,
      incomingPan: 50_000,
      lastPublishedPan: -120_000,
      livePan: -120_000,
    }),
  ).toEqual({ applyIncomingPan: true, clearPendingPublish: false });
});

it("tells lagging gesture echoes apart from external range tunes", () => {
  const tracker = createGestureRangeEchoTracker();
  const w1 = { min: 0, max: 3_200_000 };
  const w2 = { min: 400_000, max: 3_600_000 };
  tracker.record(w1);
  tracker.record(w2);

  // The older echo is stale (gesture already at w2): skip it...
  expect(tracker.consume(w1)).toBe(true);
  // ...but only once: a repeat is not outstanding anymore.
  expect(tracker.consume(w1)).toBe(false);
  // A range nobody published is external.
  expect(tracker.consume({ min: 1_000_000, max: 4_200_000 })).toBe(false);
  // The converged echo still matches.
  expect(tracker.consume(w2)).toBe(true);
});

test("inverts spectrum power values without reversing frequency order", () => {
  expect(
    invertSpectrumVertically(new Float32Array([-120, -80, -40]), -120, 0),
  ).toEqual(new Float32Array([0, -40, -80]));
});

// Mock useAuthentication to avoid auth errors during state init
jest.mock("@n-apt/app/hooks/useAuthentication", () => ({
  useAuthentication: () => ({
    sessionToken: "mock-token",
    aesKey: new Uint8Array(32),
    isAuthenticated: true,
  }),
}));

jest.mock("@n-apt/spectrum/hooks/useWasmSimdMath", () => {
  const mockUseSpectrumMath = () => ({
    isWasmLoaded: true,
    isSimdAvailable: false,
    resampleSpectrum: jest.fn(),
    processIqToSpectrum: jest.fn(),
    processIqToDbmSpectrum: processIqToDbmSpectrumMock,
    shiftWaterfallBuffer: jest.fn(),
    applyColorMapping: jest.fn(),
    getZoomedData: jest.fn((params) => ({
      slicedWaveform: params.fullWaveform,
      visualRange: params.fullRange,
      clampedPan: 0,
    })),
    transformToScreenCoords: jest.fn(() => []),
    calculateFrequencyDrag: jest.fn(),
    detectProminentSpikes: jest.fn(() => []),
    resampleSpectrumEnhanced: jest.fn(),
    matchNoiseFloorDb: jest.fn((ref, target) => target),
  });

  return {
    useSpectrumMath: mockUseSpectrumMath,
    // Keep the deprecated hook available for components covered by this
    // module mock while production code migrates to useSpectrumMath.
    useWasmSimdMath: mockUseSpectrumMath,
  };
});

jest.mock("@n-apt/spectrum/hooks/useSpectrumRenderer", () => ({
  useSpectrumRenderer: () => ({
    drawSpectrum: drawSpectrumMock,
    cleanup: cleanupSpectrumMock,
  }),
}));

// Keep these component tests on the deterministic Canvas 2D path. The jsdom
// WebGPU shim exposes partial device methods, which otherwise leaves the
// asynchronous GPU startup path pending and prevents the first spectrum draw.
jest.mock("@n-apt/spectrum/hooks/useWebGPUInit", () => ({
  useWebGPULifecycle: () => ({
    webgpuEnabled: false,
    isInitializingWebGPU: false,
    webgpuDeviceRef: { current: null },
    webgpuFormatRef: { current: null },
    gridOverlayRendererRef: { current: mockGridOverlayRenderer },
    markersOverlayRendererRef: { current: mockMarkersOverlayRenderer },
    spikesOverlayRendererRef: { current: null },
    overlayDirtyRef: { current: { grid: false, markers: false } },
  }),
  useWebGPUInit: () => ({
    isInitialized: true,
    isInitializingWebGPU: false,
    webgpuEnabled: false,
    webgpuDeviceRef: { current: null },
    webgpuFormatRef: { current: null },
    gridOverlayRendererRef: { current: mockGridOverlayRenderer },
    markersOverlayRendererRef: { current: mockMarkersOverlayRenderer },
    spikesOverlayRendererRef: { current: null },
    overlayDirtyRef: { current: { grid: false, markers: false } },
  }),
}));

// Captured so a test can drive one render pass without changing props, which
// is how a steady paused canvas is repainted in the running app.
export const mockCoordinatorForceRenderRefs: Array<{
  current: (() => void) | null;
}> = [];

jest.mock("@n-apt/spectrum/hooks/useFftRenderCoordinator", () => {
  const React = require("react") as typeof import("react");
  return {
    useFftRenderCoordinator: ({
      onRenderFrame,
      forceRenderRef,
    }: {
      onRenderFrame: (runId: number, force?: boolean) => void;
      forceRenderRef?: { current: (() => void) | null };
    }) => {
      const render = React.useCallback(
        () => onRenderFrame(0, true),
        [onRenderFrame],
      );
      React.useEffect(() => {
        if (forceRenderRef) {
          forceRenderRef.current = render;
          mockCoordinatorForceRenderRefs.push(forceRenderRef);
        }
        render();
        return () => {
          if (forceRenderRef?.current === render) forceRenderRef.current = null;
        };
      }, [forceRenderRef, render]);
      return { forceRender: render };
    },
  };
});

jest.unmock("@n-apt/spectrum/FFTCanvas");

const mockTheme = {
  mode: "dark" as const,
  requestedMode: "system" as const,
  waterfallTheme: "magma",
  colors: THEME_TOKENS.colors.dark,
  typography: THEME_TOKENS.typography,
  spacing: THEME_TOKENS.spacing,
  layout: THEME_TOKENS.layout,
  primary: "#00d4ff",
  primaryAlpha: "#00d4ff33",
  primaryAnchor: "#00d4ff1a",
  fft: "#00d4ff",
  cssVariables: {},
};

describe("FFTCanvas Component", () => {
  const hasEncryptedClassifierSource = fs.existsSync(
    path.resolve(
      process.cwd(),
      "src/encrypted-modules/tmp/ml/src/ts/features/classification/native/NativeClassifierPanel.tsx",
    ),
  );
const encryptedMlRuntimeAvailable =
  (typeof __DEV__ !== "undefined" && __DEV__) ||
  (typeof __N_APT_ML_BUNDLE_READY__ !== "undefined" &&
    __N_APT_ML_BUNDLE_READY__);
const canRunClassifierImplementationTests =
  hasEncryptedClassifierSource && encryptedMlRuntimeAvailable;
const testWhenClassifierSourceAvailable = canRunClassifierImplementationTests
    ? test
    : test.skip;
const testWhenClassifierSourceUnavailable = hasEncryptedClassifierSource
  ? test.skip
  : test;
  const defaultProps = {
    dataRef: {
      current: {
        source_id: "source",
        waveform: new Float32Array(1024).fill(-50),
      },
    },
    frequencyRange: { min: 100, max: 110 },
    centerFrequencyHz: 105_000_000,
    activeSignalArea: "test",
    isPaused: false,
    isDeviceConnected: true,
    snapshotGridPreference: true,
  };

  it("renders pattern blending below the normal spectrum markers", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas {...defaultProps} />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    const pattern = await screen.findByTestId("fft-spectrum-pattern-overlay");
    const gpu = screen.getByTestId("fft-spectrum-gpu-canvas");
    const markers = screen.getByTestId("fft-spectrum-marker-overlay");

    expect(pattern).toHaveStyle({ mixBlendMode: "difference" });
    expect(gpu.compareDocumentPosition(pattern) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pattern.compareDocumentPosition(markers) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("includes the spectrum pattern in composite snapshots", async () => {
    global.clearCanvasCalls?.();
    const fftCanvasRef = createRef<FFTCanvasHandle>();
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas {...defaultProps} ref={fftCanvasRef} />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    const pattern = await screen.findByTestId("fft-spectrum-pattern-overlay");
    await waitFor(() => expect(fftCanvasRef.current).not.toBeNull());
    act(() => {
      fftCanvasRef.current?.getCompositeSnapshot();
    });

    expect(
      (global as any).__CANVAS_CALLS__.some(
        (call: any) =>
          call.name === "drawImage" && call.args[0] === pattern,
      ),
    ).toBe(true);
  });

  it("clears an unchanged blocking placeholder only once", () => {
    expect(shouldClearBlockingPlaceholder(0, 2)).toBe(true);
    expect(shouldClearBlockingPlaceholder(2, 2)).toBe(false);
    expect(shouldClearBlockingPlaceholder(2, 3)).toBe(true);
    expect(shouldClearBlockingPlaceholder(2, 0)).toBe(false);
  });

  it("does not draw zoom markers while a blocking placeholder is visible", () => {
    const zoomMarkerGate = shouldDrawZoomMarkersForCanvas as unknown as (
      nodePreview: boolean,
      hasBlockingPlaceholder: boolean,
    ) => boolean;

    expect(zoomMarkerGate(false, true)).toBe(false);
    expect(zoomMarkerGate(false, false)).toBe(true);
  });

  it("keeps header snapshot actions enabled while paused", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                isPaused={true}
                headerActionContent={<button type="button">Fast Snapshot</button>}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Fast Snapshot" })).toBeVisible();
    });

    expect(screen.getByText("FFT Signal Display")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Fast Snapshot" }).parentElement,
    ).toHaveAttribute("data-disabled", "false");
  });

  it("publishes a newly ingested paused frame to source-bound consumers", () => {
    expect(
      shouldPublishProcessedSpectrumFrame({
        hasNewData: false,
        shouldReprocessCurrentFrame: false,
        processedCurrentFrame: true,
      }),
    ).toBe(true);
    expect(
      shouldPublishProcessedSpectrumFrame({
        hasNewData: false,
        shouldReprocessCurrentFrame: false,
        processedCurrentFrame: false,
      }),
    ).toBe(false);
  });

  it("repaints a cached one-shot Tx frame when zoom or pan changes", () => {
    expect(
      shouldRepaintCachedSpectrumForViewportChange({
        hasNewData: false,
        shouldReprocessCurrentFrame: false,
        hasCachedWaveform: true,
        zoomChanged: true,
        panChanged: false,
        isPaused: true,
      }),
    ).toBe(true);
    expect(
      shouldRepaintCachedSpectrumForViewportChange({
        hasNewData: false,
        shouldReprocessCurrentFrame: false,
        hasCachedWaveform: true,
        zoomChanged: false,
        panChanged: true,
        isPaused: true,
      }),
    ).toBe(true);
    expect(
      shouldRepaintCachedSpectrumForViewportChange({
        hasNewData: false,
        shouldReprocessCurrentFrame: false,
        hasCachedWaveform: true,
        zoomChanged: false,
        panChanged: false,
        isPaused: true,
      }),
    ).toBe(false);
    expect(
      shouldRepaintCachedSpectrumForViewportChange({
        hasNewData: false,
        shouldReprocessCurrentFrame: false,
        hasCachedWaveform: true,
        zoomChanged: false,
        panChanged: false,
        rangeChanged: true,
        isPaused: true,
      }),
    ).toBe(true);
    expect(
      shouldRepaintCachedSpectrumForViewportChange({
        hasNewData: true,
        shouldReprocessCurrentFrame: false,
        hasCachedWaveform: true,
        zoomChanged: true,
        panChanged: false,
      }),
    ).toBe(false);
  });

  it("reprojects a live cached frame only while its acquisition fully covers the new view", () => {
    expect(
      shouldRepaintCachedSpectrumForViewportChange({
        hasNewData: false,
        shouldReprocessCurrentFrame: false,
        hasCachedWaveform: true,
        zoomChanged: true,
        panChanged: true,
        isPaused: false,
        hasFullAcquisitionCoverage: true,
      }),
    ).toBe(true);
    expect(
      shouldRepaintCachedSpectrumForViewportChange({
        hasNewData: false,
        shouldReprocessCurrentFrame: false,
        hasCachedWaveform: true,
        zoomChanged: false,
        panChanged: false,
        rangeChanged: true,
        isPaused: false,
        hasFullAcquisitionCoverage: false,
      }),
    ).toBe(false);
  });

  it("does not build a sparse full-channel cache for Mock APT", () => {
    expect(
      shouldAccumulateFullChannelWaveform({
        isRtlSdr: false,
        deviceKind: "mock_apt",
      }),
    ).toBe(false);
    expect(
      shouldAccumulateFullChannelWaveform({
        isRtlSdr: false,
        deviceKind: "hackrf_one",
      }),
    ).toBe(true);
    expect(
      shouldAccumulateFullChannelWaveform({
        isRtlSdr: false,
        deviceKind: "mock_tx",
      }),
    ).toBe(false);
  });

  it("applies the disabled non-hardware pattern preference to mock and file sources", () => {
    expect(
      shouldApplyNonHardwareSourcePattern({ deviceKind: "mock_apt" }),
    ).toBe(true);
    expect(
      shouldApplyNonHardwareSourcePattern({ backend: "mock_tx" }),
    ).toBe(true);
    expect(
      shouldApplyNonHardwareSourcePattern({ deviceName: "RTL-SDR Blog V4" }),
    ).toBe(false);
    expect(
      shouldApplyNonHardwareSourcePattern({
        deviceName: "Mock APT SDR",
        enabled: false,
      }),
    ).toBe(false);
    expect(
      shouldApplyNonHardwareSourcePattern({ isNonHardwareSource: true }),
    ).toBe(true);
  });

  it("does not draw VFO zoom markers in an FFT node preview", () => {
    expect(shouldDrawZoomMarkersForCanvas(true)).toBe(false);
    expect(shouldDrawZoomMarkersForCanvas(false)).toBe(true);
  });

  it("caps backing resolution at device pixel density", () => {
    expect(getCanvasPixelRatio(2, 2)).toBe(2);
  });

  it("falls back when the TX IFFT size is not available yet", () => {
    expect(formatTxIfftSizeLabel(undefined, 262144)).toBe("262,144");
    expect(formatTxIfftSizeLabel(null, 262144)).toBe("262,144");
  });

  it("uses only the selection overlay for FFT node range selection", () => {
    expect(
      resolveDemodFocusOverlay({
        selectionMode: "range",
        selectionRange: { min: 100, max: 110 },
        demodulationCenterFreqHz: null,
        demodulationRangeHz: null,
        bandwidthAlignment: "centered",
      }),
    ).toBeNull();
  });

  testWhenClassifierSourceAvailable("shows native classifier diagnostics independently of the spike overlay", async () => {
    const classifierSlot = document.createElement("div");
    classifierSlot.id = "native-classifier-sidebar-slot";
    document.body.append(classifierSlot);
    const { unmount } = render(
      <TestWrapper><MemoryRouter><SpectrumProvider>
        <FFTCanvas {...defaultProps} {...{ showNativeClassifier: true }} showSpikeOverlay={false} />
      </SpectrumProvider></MemoryRouter></TestWrapper>,
    );
    expect(await within(classifierSlot).findByRole('region', { name: 'Experimental native resolution classifier' })).toBeInTheDocument();
    unmount();
    classifierSlot.remove();
  });

  testWhenClassifierSourceAvailable("rehydrates classifier package links with the authenticated context token", async () => {
    const captureId = "a".repeat(64);
    const downloadKey = NATIVE_CLASSIFIER_DOWNLOADS_STORAGE_KEY;
    localStorage.setItem(downloadKey, JSON.stringify([{
      captureId,
      jobId: `classifier_${captureId}`,
      packageFileName: `n-apt-classifier-${captureId.slice(0, 12)}.zip`,
      timestamp: Date.now(),
    }]));
    const classifierSlot = document.createElement("div");
    classifierSlot.id = "native-classifier-sidebar-slot";
    document.body.append(classifierSlot);

    const rendered = render(
      <TestWrapper><MemoryRouter><SpectrumProvider>
        <FFTCanvas {...defaultProps} showNativeClassifier />
      </SpectrumProvider></MemoryRouter></TestWrapper>,
    );
    try {
      await waitFor(() => {
        expect(within(classifierSlot).getByRole("link", { name: "Download capture package" }))
          .toHaveAttribute("href", expect.stringContaining("token=mock-token"));
      });
    } finally {
      rendered.unmount();
      localStorage.removeItem(downloadKey);
      classifierSlot.remove();
    }
  });

  testWhenClassifierSourceUnavailable("shows a retryable classifier fallback when the bundle is unavailable", async () => {
    const classifierSlot = document.createElement("div");
    classifierSlot.id = "native-classifier-sidebar-slot";
    document.body.append(classifierSlot);
    const rendered = render(
      <TestWrapper><MemoryRouter><SpectrumProvider>
        <FFTCanvas {...defaultProps} showNativeClassifier />
      </SpectrumProvider></MemoryRouter></TestWrapper>,
    );
    try {
      expect(
        await within(classifierSlot).findByRole("button", {
          name: "Retry Native classifier",
        }),
      ).toBeInTheDocument();
      expect(
        within(classifierSlot).getByRole("alert", {
          name: "Native classifier unavailable",
        }),
      ).toHaveTextContent(
        "The encrypted ML feature bundle could not be loaded. Update the app and try again.",
      );
    } finally {
      rendered.unmount();
      classifierSlot.remove();
    }
  });

  it("keeps the FFT node selection status in a separate bottom row", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <FFTCanvas
              {...defaultProps}
              nodePreview
              selectionMode="range"
              selectionRange={{ min: 101, max: 103 }}
            />
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("fft-node-selection-bar")).toBeInTheDocument();
    });
    expect(screen.getByTestId("fft-node-selection-bar")).toHaveAttribute(
      "data-has-selection",
      "true",
    );
    expect(screen.getByTestId("fft-node-mini-vfo")).toHaveAttribute(
      "data-center",
      "102 Hz",
    );
  });

  it("keeps center and bandwidth labels visible before a selection exists", () => {
    expect(
      getNodePreviewSelectionBarLabels(undefined, {
        min: 100_000_000,
        max: 110_000_000,
      }),
    ).toEqual({ center: "○ 105.000 MHz", bandwidth: "| 10.000 MHz |" });
  });

  it("generates a compact frequency ruler for the FFT node VFO", () => {
    expect(
      getNodePreviewVfoScaleTicks({ min: 100_000_000, max: 110_000_000 }),
    ).toEqual([
      { frequencyHz: 100_000_000, positionPercent: 0 },
      { frequencyHz: 102_000_000, positionPercent: 20 },
      { frequencyHz: 104_000_000, positionPercent: 40 },
      { frequencyHz: 106_000_000, positionPercent: 60 },
      { frequencyHz: 108_000_000, positionPercent: 80 },
      { frequencyHz: 110_000_000, positionPercent: 100 },
    ]);
  });

  it("renders two compact FFT node stats rows", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <FFTCanvas
              {...defaultProps}
              nodePreview
              fftSize={65536}
              hardwareSampleRateHz={1_000_000}
              deviceName="Mock SDR"
              selectionMode="range"
              selectionRange={{ min: 101, max: 103 }}
            />
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("fft-node-stats-selection")).toHaveTextContent(
        "○ 102 Hz",
      );
    });
    expect(screen.getByTestId("fft-node-stats-meta")).toHaveTextContent(
      "FFT Size: 65,536",
    );
    expect(screen.getByTestId("fft-node-stats-meta")).toHaveTextContent(
      "Sample Rate: 1.000 MHz",
    );
    expect(screen.getByTestId("fft-node-stats-meta")).toHaveTextContent(
      "Mock SDR",
    );
  });

  it("shows no bandwidth selection instead of using the full display range", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <FFTCanvas {...defaultProps} nodePreview />
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("fft-node-stats-selection")).toHaveTextContent(
        "No current bandwidth selection",
      );
    });
  });

  it("should render spectrum and waterfall sections", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <FFTCanvas {...defaultProps} />
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText(/FFT Signal Display/i)).toBeInTheDocument();
    });
    // After 2D cleanup, waterfall is handled separately - only FFT display renders here
  });

  it("does not add standby text to the FFT header", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <FFTCanvas {...defaultProps} isStandby={true} />
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText("FFT Signal Display")).toBeInTheDocument();
    });
    expect(screen.queryByText("FFT Signal Display (Standby)")).not.toBeInTheDocument();
  });

  it("should render FFT canvas element", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <FFTCanvas {...defaultProps} />
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText(/FFT Signal Display/i)).toBeInTheDocument();
    });

    // Verify FFT display renders (WebGPU may fail in test environment but UI should still appear)
    expect(screen.getByText(/FFT Signal Display/i)).toBeInTheDocument();
  });

  it("renders the Tx row when the active source provides slider state", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <FFTCanvas
              {...defaultProps}
              frequencyRange={{ min: 0, max: 4_372_000 }}
              txSlider={{
                visible: true,
                visibleMinHz: 0,
                visibleMaxHz: 4_372_000,
                txCenterHz: 137_100_000,
                txSampleRateHz: 120_000,
                onCenterFrequencyChange: jest.fn(),
                onSampleRateChange: jest.fn(),
              }}
            />
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    expect(
      await screen.findByTestId("tx-slider-visual-row"),
    ).toBeInTheDocument();
    expect(screen.getByText(/137\.100 MHz/)).toBeInTheDocument();
  });

  it("does not show a Tx Mode label when no source is transmitting", () => {
    expect(
      resolveTxModeDeviceName(
        [
          {
            id: "mock-tx",
            name: "Mock Tx SDR",
            status: "connected",
          } as any,
        ],
        "Mock Tx SDR",
        true,
        false,
      ),
    ).toBeNull();
  });

  it("shows the device name in standby for a tx-capable device", () => {
    expect(
      resolveTxModeDeviceName(
        [
          {
            id: "mock-tx",
            name: "Mock Tx SDR",
            status: "connected",
          } as any,
        ],
        "Mock Tx SDR",
        true,
        true,
      ),
    ).toBe("Mock Tx SDR");
  });

  it("retunes to the offscreen Tx slider center instead of panning into empty bins", async () => {
    const onFrequencyRangeChange = jest.fn();
    const onVizPanChange = jest.fn();

    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <FFTCanvas
              {...defaultProps}
              frequencyRange={{ min: 100, max: 110 }}
              onFrequencyRangeChange={onFrequencyRangeChange}
              onVizPanChange={onVizPanChange}
              txSlider={{
                visible: true,
                visibleMinHz: 100,
                visibleMaxHz: 110,
                txCenterHz: 150,
                txSampleRateHz: 60,
                signalLabel: "APT",
                powerDbm: -18,
              }}
            />
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    const goToButton = await screen.findByRole("button", {
      name: /kHz|MHz|Hz.*→/i,
    });
    fireEvent.click(goToButton);

    expect(onFrequencyRangeChange).toHaveBeenCalledWith({
      min: 145,
      max: 155,
    });
    expect(onVizPanChange).toHaveBeenCalledWith(0);
  });

  it("keeps FFT overlays when a current frame arrives before loading clears", async () => {
    drawSpectrumMock.mockClear();
    const currentFrame = {
      source_id: "source",
      waveform: new Float32Array([1, 2, 3, 4]),
    };

    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={{ current: currentFrame }}
                awaitingDeviceData
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => expect(drawSpectrumMock).toHaveBeenCalled());
    const calls = drawSpectrumMock.mock.calls as unknown as Array<
      [{ gridOverlayRenderer?: unknown; markersOverlayRenderer?: unknown }]
    >;
    const renderOptions = calls[calls.length - 1]?.[0];

    expect(renderOptions?.gridOverlayRenderer).toBe(mockGridOverlayRenderer);
    expect(renderOptions?.markersOverlayRenderer).toBe(
      mockMarkersOverlayRenderer,
    );
  });

  it("does not invent a loading placeholder while the shared grace period is active", () => {
    render(
      <TestWrapper><MemoryRouter><SpectrumProvider>
        <FFTCanvas {...defaultProps} dataRef={{ current: null }} deferLoadingPlaceholder />
      </SpectrumProvider></MemoryRouter></TestWrapper>,
    );
    expect(screen.queryByText("Waiting for the first frame to arrive.")).not.toBeInTheDocument();
  });

  it("shows a loading placeholder with the source label while awaiting data", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <FFTCanvas
              {...defaultProps}
              dataRef={{ current: { waveform: null } }}
              awaitingDeviceData
              placeholderSourceLabel="Mock SDR"
            />
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    expect(
      screen.getAllByText((_, node) => node?.textContent === "Loading FFT..."),
    ).toHaveLength(2);
    expect(screen.getByText("from Mock SDR")).toBeInTheDocument();
    expect(
      screen.getByText("Waiting for the first frame to arrive."),
    ).toBeInTheDocument();
  });

  it("shows an error placeholder with a specific playback reason", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <FFTCanvas
              {...defaultProps}
              dataRef={{ current: { waveform: null } }}
              placeholderSourceLabel="Playback file"
              placeholderErrorReason="file stream ended unexpectedly"
            />
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    expect(
      await screen.findByText("Error / file stream ended unexpectedly"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Can't playback from Playback file. Reason: file stream ended unexpectedly",
      ),
    ).toBeInTheDocument();
  });

  it("shows a server down placeholder when the control plane reports Server down", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={{ current: { waveform: null } }}
                isDeviceConnected={false}
                placeholderErrorReason="Server down"
                placeholderSourceLabel="Live SDR"
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    expect(await screen.findByText("Server Down")).toBeInTheDocument();
    expect(
      screen.getByText(
        "The server was disconnected due to being manually exited or an error.",
      ),
    ).toBeInTheDocument();
  });

  it("keeps Loading FFT when presentation is not ready during a healthy handoff", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={{ current: { waveform: null } }}
                isDeviceConnected={false}
                placeholderSourceLabel="Mock APT SDR"
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    expect(await screen.findByText(/Loading/i)).toBeInTheDocument();
    expect(screen.queryByText("Server Down")).not.toBeInTheDocument();
  });

  it("shows a disconnected placeholder when the websocket is still connected", async () => {
    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={{ current: { waveform: null } }}
                isDeviceConnected={true}
                placeholderState={{
                  kind: "disconnected",
                  sourceLabel: "Live SDR",
                  message:
                    "The device disconnected. The backend is retrying the connection.",
                }}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    expect(await screen.findByText("Device Disconnected")).toBeInTheDocument();
    expect(
      screen.getByText(
        "The device disconnected. The backend is retrying the connection.",
      ),
    ).toBeInTheDocument();
  });

  it("clears cached live frames when an explicit placeholder replaces the spectrum", async () => {
    drawSpectrumMock.mockClear();

    const liveFrame = {
      source_id: "source",
      waveform: new Float32Array(1024).fill(-42),
    };
    const onCanvasLoadingChange = jest.fn();

    const { rerender } = render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={{ current: liveFrame }}
                onCanvasLoadingChange={onCanvasLoadingChange}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(drawSpectrumMock).toHaveBeenCalled();
    });
    drawSpectrumMock.mockClear();

    rerender(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={{ current: liveFrame }}
                frequencyRange={{ min: 134_914_000, max: 139_286_000 }}
                centerFrequencyHz={137_100_000}
                onCanvasLoadingChange={onCanvasLoadingChange}
                placeholderState={{
                  kind: "idle",
                  title: "Start Tx to transmit",
                  sourceLabel: "Mock Tx SDR",
                  message: "Start Tx to view backend-generated monitor I/Q.",
                }}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(onCanvasLoadingChange).toHaveBeenCalledWith(true);
    });
    expect(screen.getByText("Standby")).toBeInTheDocument();
    expect(screen.getByText("Start Tx to transmit")).toBeInTheDocument();
    expect(
      screen.getByText("Start Tx to view backend-generated monitor I/Q."),
    ).toBeInTheDocument();
    drawSpectrumMock.mockClear();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(drawSpectrumMock).not.toHaveBeenCalled();
  });

  it("renders a requested Mock Tx preview frame while standby is paused", async () => {
    drawSpectrumMock.mockClear();
    processIqToDbmSpectrumMock.mockClear();
    processIqToDbmSpectrumMock.mockReturnValueOnce(new Float32Array([7, 8, 9]));

    const previewFrame = {
      type: "spectrum",
      data_type: "iq_raw",
      is_mock_apt: false,
      center_frequency_hz: 137_100_000,
      sample_rate: 2_400_000,
      iq_data: new Uint8Array([128, 129, 127, 126]),
    };

    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={{ current: previewFrame }}
                frequencyRange={{ min: 135_900_000, max: 138_300_000 }}
                centerFrequencyHz={137_100_000}
                isPaused={true}
                isStandby={true}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(drawSpectrumMock).toHaveBeenCalled();
    });

    const drawSpectrumCalls = drawSpectrumMock.mock.calls as unknown as Array<
      [{ waveform?: ArrayLike<number> }]
    >;
    const renderedWaveform =
      drawSpectrumCalls[drawSpectrumCalls.length - 1]?.[0]?.waveform;
    const processIqCalls = processIqToDbmSpectrumMock.mock
      .calls as unknown as Array<[ArrayLike<number>]>;
    expect(processIqToDbmSpectrumMock).toHaveBeenCalled();
    expect(Array.from(processIqCalls[0]?.[0] ?? [])).toEqual(
      Array.from(previewFrame.iq_data),
    );
    const renderedValues = Array.from(renderedWaveform ?? []);
    expect(renderedValues.length).toBeGreaterThan(0);
    expect(Math.min(...renderedValues)).toBeGreaterThan(0);
    expect(screen.queryByText("Start Tx to transmit")).not.toBeInTheDocument();
  });

  it("does not process a frame owned by the previous source", async () => {
    drawSpectrumMock.mockClear();
    processIqToDbmSpectrumMock.mockClear();

    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={{
                  current: {
                    source_id: "mock-apt",
                    iq_data: new Uint8Array([128, 129, 127, 126]),
                    center_frequency_hz: 2_186_000,
                    sample_rate: 4_372_000,
                  },
                }}
                expectedSourceId="rtl-sdr-00000001"
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(processIqToDbmSpectrumMock).not.toHaveBeenCalled();
    expect(drawSpectrumMock).not.toHaveBeenCalled();
  });

  it("retains the last source frame while the expected source changes", async () => {
    const previousFrame = {
      source_id: "mock-apt",
      waveform: new Float32Array([1, 2, 3, 4]),
    };
    const dataRef = { current: previousFrame as any };
    const renderCanvas = (expectedSourceId: string) => (
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={dataRef}
                expectedSourceId={expectedSourceId}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>
    );

    const { rerender } = render(renderCanvas("mock-apt"));
    await waitFor(() => expect(drawSpectrumMock).toHaveBeenCalled());

    rerender(renderCanvas("mock-tx"));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(dataRef.current).toBe(previousFrame);
  });

  it("does not resize the painted canvas when a replacement source frame arrives", async () => {
    const dataRef = { current: { source_id: "mock-apt", waveform: new Float32Array([1, 2, 3, 4]) } as any };
    const renderCanvas = (source: string) => (
      <TestWrapper><MemoryRouter><SpectrumProvider><ThemeProvider theme={mockTheme}>
        <FFTCanvas {...defaultProps} dataRef={dataRef} expectedSourceId={source} visualizerSessionKey={source} />
      </ThemeProvider></SpectrumProvider></MemoryRouter></TestWrapper>
    );
    drawSpectrumMock.mockClear();
    const { rerender } = render(renderCanvas("mock-apt"));
    await waitFor(() => expect(drawSpectrumMock).toHaveBeenCalled());
    const canvas = screen.getByTestId("fft-spectrum-gpu-canvas") as HTMLCanvasElement;
    const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "width")!;
    const resize = jest.fn();
    Object.defineProperty(canvas, "width", { configurable: true, get: () => descriptor.get!.call(canvas), set: value => { resize(value); descriptor.set!.call(canvas, value); } });
    dataRef.current = { source_id: "rtl-sdr", waveform: new Float32Array([4, 3, 2, 1]) };
    drawSpectrumMock.mockClear();
    rerender(renderCanvas("rtl-sdr"));
    await waitFor(() => expect(drawSpectrumMock).toHaveBeenCalled());
    expect(resize).not.toHaveBeenCalled();
  });

  it("repaints a paused canvas when a stale source frame arrives after a reset", async () => {
    // A source switch while paused advances the reset epoch and wipes the GPU
    // buffers and the paused-frame cache. The transport ref can still hold the
    // previous source's frame, which the frame gate rejects. The paused
    // recovery path must still repaint a waveform — otherwise the canvas is
    // stranded blank under the paused top-bar.
    drawSpectrumMock.mockClear();
    processIqToDbmSpectrumMock.mockClear();

    const liveFrame = {
      source_id: "mock-apt",
      iq_data: new Uint8Array([128, 129, 127, 126]),
      center_frequency_hz: 2_186_000,
      sample_rate: 4_372_000,
    };
    const dataRef = { current: liveFrame as any };
    const renderCanvas = (props: Partial<React.ComponentProps<typeof FFTCanvas>>) => (
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={dataRef}
                frequencyRange={{ min: 0, max: 4_372_000 }}
                centerFrequencyHz={2_186_000}
                {...props}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>
    );

    // First render live so the canvas reports a rendered frame.
    const { rerender } = render(renderCanvas({ expectedSourceId: "mock-apt" }));
    await waitFor(() => expect(drawSpectrumMock).toHaveBeenCalled());

    // Now the user pauses and switches source: the transport still holds the
    // previous source's frame while the new source has not delivered yet.
    drawSpectrumMock.mockClear();
    processIqToDbmSpectrumMock.mockClear();
    rerender(
      renderCanvas({
        expectedSourceId: "rtl-sdr-00000001",
        isPaused: true,
        webGpuStreamResetEpoch: 1,
      }),
    );

    await waitFor(() => {
      expect(drawSpectrumMock).toHaveBeenCalled();
    });

    // The paused recovery may reprocess the previous live frame to repaint,
    // but it must never ingest a frame as if it were the new source's data.
    const processIqCalls = processIqToDbmSpectrumMock.mock
      .calls as unknown as Array<[ArrayLike<number>]>;
    for (const call of processIqCalls) {
      expect(Array.from(call[0] ?? [])).not.toEqual([200, 201, 199, 198]);
    }
  }, 10000);

  it("repaints a paused file-playback preview frame from its retained waveform", async () => {
    // File playback disables live pause-snapshot recovery, so nothing else
    // repaints the paused canvas. Overlay chrome that is invalidated after the
    // last pass — the grid, axes and labels live in an overlay texture that is
    // only re-uploaded from a draw — must still come back while the preview
    // frame sits paused. Otherwise the frame keeps its waveform and background
    // with no graph until playback resumes.
    drawSpectrumMock.mockClear();
    processIqToDbmSpectrumMock.mockClear();
    mockCoordinatorForceRenderRefs.length = 0;

    const playbackFrame = {
      source_id: "file-playback",
      iq_data: new Uint8Array([128, 129, 127, 126]),
      center_frequency_hz: 2_186_000,
      sample_rate: 4_372_000,
    };
    const dataRef = { current: playbackFrame as any };
    const renderCanvas = (
      props: Partial<React.ComponentProps<typeof FFTCanvas>>,
    ) => (
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={dataRef}
                frequencyRange={{ min: 0, max: 4_372_000 }}
                centerFrequencyHz={2_186_000}
                expectedSourceId="file-playback"
                pauseSnapshotEnabled={false}
                {...props}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>
    );

    const { rerender } = render(renderCanvas({ isPaused: false }));
    await waitFor(() => expect(drawSpectrumMock).toHaveBeenCalled());

    // Stitching a file always lands paused: the preview frame is frozen, with
    // no further frames arriving to drive the next pass.
    rerender(renderCanvas({ isPaused: true }));
    await waitFor(() => expect(drawSpectrumMock).toHaveBeenCalled());

    drawSpectrumMock.mockClear();
    const forceRender =
      mockCoordinatorForceRenderRefs[
        mockCoordinatorForceRenderRefs.length - 1
      ]?.current;
    expect(forceRender).toBeTruthy();

    // One steady paused repaint with no prop change and no new frame: the
    // retained preview frame must still be served, and it must not be stale.
    act(() => {
      forceRender?.();
    });

    expect(drawSpectrumMock).toHaveBeenCalled();
  }, 10000);

  it("draws Mock Tx standby preview spectrum unchanged from backend I/Q processing", async () => {
    drawSpectrumMock.mockClear();
    processIqToDbmSpectrumMock.mockClear();
    const processedSpectrum = new Float32Array([
      -80, -81, -55, -20, -20, -20, -54, -82, -79,
    ]);
    processIqToDbmSpectrumMock.mockReturnValue(processedSpectrum);

    const previewFrame = {
      type: "spectrum",
      data_type: "iq_raw",
      is_mock_apt: false,
      center_frequency_hz: 137_100_000,
      sample_rate: 2_400_000,
      iq_data: new Uint8Array([128, 129, 127, 126]),
    };
    const renderCanvas = (txSampleRateHz: number) => (
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={{ current: previewFrame }}
                frequencyRange={{ min: 135_900_000, max: 138_300_000 }}
                centerFrequencyHz={137_100_000}
                isPaused={true}
                isStandby={true}
                placeholderState={{
                  kind: "top-bar",
                  title: "Start Tx to transmit",
                  sourceLabel: "Mock Tx SDR",
                }}
                txSlider={{
                  visible: true,
                  visibleMinHz: 135_900_000,
                  visibleMaxHz: 138_300_000,
                  txCenterHz: 137_100_000,
                  txSampleRateHz,
                  signalLabel: "Naive WiFi",
                  powerDbm: -18,
                }}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>
    );

    const { rerender } = render(renderCanvas(2_400_000));

    await waitFor(() => {
      expect(drawSpectrumMock).toHaveBeenCalled();
    });
    drawSpectrumMock.mockClear();

    rerender(renderCanvas(600_000));

    await waitFor(() => {
      expect(drawSpectrumMock).toHaveBeenCalled();
    });

    const drawSpectrumCalls = drawSpectrumMock.mock.calls as unknown as Array<
      [{ waveform?: ArrayLike<number> }]
    >;
    const renderedWaveform =
      drawSpectrumCalls[drawSpectrumCalls.length - 1]?.[0]?.waveform;
    const renderedValues = Array.from(renderedWaveform ?? []);

    expect(renderedValues).toEqual(Array.from(processedSpectrum));
  });

  it("preserves a restored waterfall snapshot across mount, unmount, and remount", async () => {
    const machine = createFFTVisualizerMachine();
    const seededSnapshot = {
      waveform: new Float32Array([1, 2, 3, 4]),
      waterfallTextureSnapshot: new Uint8Array([
        10, 20, 30, 255, 40, 50, 60, 255,
      ]),
      waterfallTextureMeta: {
        width: 1,
        height: 2,
        writeRow: 1,
      },
      waterfallBuffer: new Uint8ClampedArray([
        10, 20, 30, 255, 40, 50, 60, 255,
      ]),
      waterfallDims: {
        width: 1,
        height: 2,
      },
    };
    machine.persist("live", seededSnapshot);

    const fftCanvasRef = createRef<FFTCanvasHandle>();
    const renderCanvas = () =>
      render(
        <TestWrapper>
          <MemoryRouter>
            <SpectrumProvider>
              <ThemeProvider theme={mockTheme}>
                <FFTCanvas
                  {...defaultProps}
                  ref={fftCanvasRef}
                  isPaused={true}
                  visualizerMachine={machine}
                  visualizerSessionKey="live"
                />
              </ThemeProvider>
            </SpectrumProvider>
          </MemoryRouter>
        </TestWrapper>,
      );

    const firstRender = renderCanvas();

    await waitFor(() => {
      expect(machine.restore("live")?.waterfallBuffer).toEqual(
        seededSnapshot.waterfallBuffer,
      );
    });

    firstRender.unmount();

    expect(machine.restore("live")?.waterfallBuffer).toEqual(
      seededSnapshot.waterfallBuffer,
    );

    renderCanvas();

    await waitFor(() => {
      expect(machine.restore("live")?.waterfallBuffer).toEqual(
        seededSnapshot.waterfallBuffer,
      );
    });
  });

  it("keeps the live waterfall snapshot in the machine across an unpaused remount", async () => {
    const machine = createFFTVisualizerMachine();
    const seededSnapshot = {
      waveform: new Float32Array([1, 2, 3, 4]),
      waterfallTextureSnapshot: new Uint8Array([
        10, 20, 30, 255, 40, 50, 60, 255,
      ]),
      waterfallTextureMeta: {
        width: 1,
        height: 2,
        writeRow: 1,
      },
      waterfallBuffer: new Uint8ClampedArray([
        10, 20, 30, 255, 40, 50, 60, 255,
      ]),
      waterfallDims: {
        width: 1,
        height: 2,
      },
    };
    machine.persist("live", seededSnapshot);

    const fftCanvasRef = createRef<FFTCanvasHandle>();
    const renderCanvas = () =>
      render(
        <TestWrapper>
          <MemoryRouter>
            <SpectrumProvider>
              <ThemeProvider theme={mockTheme}>
                <FFTCanvas
                  {...defaultProps}
                  ref={fftCanvasRef}
                  isPaused={false}
                  visualizerMachine={machine}
                  visualizerSessionKey="live"
                />
              </ThemeProvider>
            </SpectrumProvider>
          </MemoryRouter>
        </TestWrapper>,
      );

    const firstRender = renderCanvas();

    await waitFor(() => {
      expect(machine.restore("live")?.waterfallBuffer).toEqual(
        seededSnapshot.waterfallBuffer,
      );
    });

    firstRender.unmount();

    renderCanvas();

    await waitFor(() => {
      expect(machine.restore("live")?.waterfallBuffer).toEqual(
        seededSnapshot.waterfallBuffer,
      );
    });
  });

  it("persists and restores waterfall snapshots when the visualizer session key changes", async () => {
    const machine = createFFTVisualizerMachine();
    const sourceASnapshot = {
      waveform: new Float32Array([1, 2, 3, 4]),
      waterfallTextureSnapshot: new Uint8Array([10, 20, 30, 255]),
      waterfallTextureMeta: {
        width: 1,
        height: 1,
        writeRow: 0,
      },
      waterfallBuffer: new Uint8ClampedArray([10, 20, 30, 255]),
      waterfallDims: {
        width: 1,
        height: 1,
      },
    };
    const sourceBSnapshot = {
      waveform: new Float32Array([5, 6, 7, 8]),
      waterfallTextureSnapshot: new Uint8Array([40, 50, 60, 255]),
      waterfallTextureMeta: {
        width: 1,
        height: 1,
        writeRow: 0,
      },
      waterfallBuffer: new Uint8ClampedArray([40, 50, 60, 255]),
      waterfallDims: {
        width: 1,
        height: 1,
      },
    };
    machine.persist("source-a", sourceASnapshot);
    machine.persist("source-b", sourceBSnapshot);

    const renderWithSession = (sessionKey: string) => (
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                isPaused={true}
                visualizerMachine={machine}
                visualizerSessionKey={sessionKey}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>
    );

    const view = render(renderWithSession("source-a"));

    await waitFor(() => {
      expect(machine.restore("source-a")?.waterfallBuffer).toEqual(
        sourceASnapshot.waterfallBuffer,
      );
    });

    view.rerender(renderWithSession("source-b"));

    await waitFor(() => {
      expect(machine.restore("source-a")?.waterfallBuffer).toEqual(
        sourceASnapshot.waterfallBuffer,
      );
      expect(machine.restore("source-b")?.waterfallBuffer).toEqual(
        sourceBSnapshot.waterfallBuffer,
      );
    });

    view.rerender(renderWithSession("source-a"));

    await waitFor(() => {
      expect(machine.restore("source-a")?.waterfallBuffer).toEqual(
        sourceASnapshot.waterfallBuffer,
      );
    });
  });

  it("saves the leaving source history before handling the next source frame", async () => {
    const machine = createFFTVisualizerMachine();
    const history = new Uint8Array([10, 20, 30, 255]);
    machine.persist("source-a", { waveform: new Float32Array([1,2,3,4]), waterfallTextureSnapshot: history, waterfallTextureMeta: { width: 1, height: 1, writeRow: 0 }, waterfallBuffer: null, waterfallDims: null });
    const dataRef = { current: { source_id: "source-a", waveform: new Float32Array([1,2,3,4]) } as any };
    const draw = (source: string) => <TestWrapper><MemoryRouter><SpectrumProvider><ThemeProvider theme={mockTheme}>
      <FFTCanvas {...defaultProps} dataRef={dataRef} expectedSourceId={source} visualizerSessionKey={source} visualizerMachine={machine} presentationPolicy={{ clearStalePresentation: true, suppressStaleFrames: true, preserveMatchingPresentation: false }} />
    </ThemeProvider></SpectrumProvider></MemoryRouter></TestWrapper>;
    const view = render(draw("source-a"));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
    dataRef.current = { source_id: "source-b", waveform: new Float32Array([4,3,2,1]) };
    view.rerender(draw("source-b"));
    expect(machine.restore("source-a")?.waterfallTextureSnapshot).toEqual(history);
    view.unmount();
  });

  it("keeps a target source's waterfall when its first frame arrives after switching", async () => {
    const machine = createFFTVisualizerMachine();
    const history = new Uint8Array([40, 50, 60, 255]);
    const snapshot = {
      waveform: new Float32Array([1, 2, 3, 4]),
      waterfallTextureSnapshot: history,
      waterfallTextureMeta: { width: 1, height: 1, writeRow: 0 },
      waterfallBuffer: new Uint8ClampedArray(history),
      waterfallDims: { width: 1, height: 1 },
    };
    machine.persist("source-b", snapshot);
    const dataRef = {
      current: {
        source_id: "source-a",
        waveform: new Float32Array([1, 2, 3, 4]),
      } as any,
    };
    const draw = (source: string) => (
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={dataRef}
                expectedSourceId={source}
                visualizerSessionKey={source}
                visualizerMachine={machine}
                presentationPolicy={{
                  clearStalePresentation: true,
                  suppressStaleFrames: true,
                  preserveMatchingPresentation: false,
                }}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>
    );
    drawSpectrumMock.mockClear();
    const view = render(draw("source-a"));
    await waitFor(() => expect(drawSpectrumMock).toHaveBeenCalled());
    view.rerender(draw("source-b"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    dataRef.current = {
      source_id: "source-b",
      waveform: new Float32Array([4, 3, 2, 1]),
    };
    drawSpectrumMock.mockClear();
    view.rerender(draw("source-b"));
    await waitFor(() => expect(drawSpectrumMock).toHaveBeenCalled());
    view.unmount();
    expect(machine.restore("source-b")?.waterfallTextureSnapshot).toEqual(
      history,
    );
  });

  it("restores another device's history after a prior reconnect", async () => {
    const machine = createFFTVisualizerMachine();
    const history = new Uint8Array([7, 8, 9, 255]);
    machine.persist("source-b", {
      waveform: null,
      waterfallTextureSnapshot: history,
      waterfallTextureMeta: { width: 1, height: 1, writeRow: 0 },
      waterfallBuffer: null,
      waterfallDims: null,
    });
    const draw = (source: string) => (
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                isPaused
                visualizerSessionKey={source}
                visualizerMachine={machine}
                webGpuStreamResetEpoch={1}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>
    );
    const view = render(draw("source-a"));
    view.rerender(draw("source-b"));
    view.unmount();
    expect(machine.restore("source-b")?.waterfallTextureSnapshot).toEqual(
      history,
    );
  });

  it("clears the persisted session when waterfall reset is requested", async () => {
    const machine = createFFTVisualizerMachine();
    const onResetWaterfallCleared = jest.fn();

    machine.persist("live", {
      waveform: new Float32Array([1, 2, 3]),
      waterfallTextureSnapshot: new Uint8Array([10, 20, 30, 40]),
      waterfallTextureMeta: { width: 1, height: 1, writeRow: 0 },
      waterfallBuffer: new Uint8ClampedArray([10, 20, 30, 255]),
      waterfallDims: { width: 1, height: 1 },
    });

    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                isWaterfallCleared={true}
                onResetWaterfallCleared={onResetWaterfallCleared}
                visualizerMachine={machine}
                visualizerSessionKey="live"
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(machine.restore("live")).toBeNull();
      expect(onResetWaterfallCleared).toHaveBeenCalledTimes(1);
    });
  });

  it("uses the latest frame when live data is queued as an array", () => {
    const firstFrame = { iq_data: new Uint8Array([1, 2]) };
    const latestFrame = { iq_data: new Uint8Array([3, 4, 5]) };

    expect(getLatestLiveFrame([firstFrame, latestFrame])).toBe(latestFrame);
    expect(getLatestLiveFrame(firstFrame)).toBe(firstFrame);
    expect(getLatestLiveFrame([])).toBeNull();
  });

  it("renders a waterfall restore even before the next live frame arrives", () => {
    expect(shouldRenderWaterfallWithFrameOrRestore(true, false, true)).toBe(
      true,
    );
    expect(shouldRenderWaterfallWithFrameOrRestore(true, false, false)).toBe(
      false,
    );
    expect(shouldRenderWaterfallWithFrameOrRestore(false, false, true)).toBe(
      false,
    );
  });

  it("distinguishes live frames that share a millisecond timestamp", () => {
    const frame = {
      type: "spectrum" as const,
      iq_data: new Uint8Array([1, 2, 3]),
      data_type: "iq_raw" as const,
      timestamp: 12345,
    };
    const nextFrame = {
      type: "spectrum" as const,
      iq_data: new Uint8Array([4, 5, 6]),
      data_type: "iq_raw" as const,
      timestamp: 12345,
    };

    expect(getLiveFrameSignature(frame)).not.toBe(
      getLiveFrameSignature(nextFrame),
    );
    expect(
      getLiveFrameSignature({
        type: "spectrum",
        iq_data: new Uint8Array([1, 2, 3]),
        data_type: "iq_raw",
      }),
    ).toEqual(expect.objectContaining({ iq_data: expect.any(Uint8Array) }));
    expect(getLiveFrameSignature(null)).toBeNull();
  });

  it("distinguishes managed frames when the transport reuses the frame object", () => {
    const frame = {
      type: "spectrum" as const,
      protocol_version: 2 as const,
      source_id: "rtl-sdr-v4",
      stream_epoch: 7,
      sequence: 1,
      data_type: "iq_raw" as const,
      iq_data: new Uint8Array([1, 2, 3]),
    };

    const firstSignature = getLiveFrameSignature(frame);
    frame.sequence = 2;

    expect(getLiveFrameSignature(frame)).not.toBe(firstSignature);
  });

  it("uses route monitor props instead of mock tx frame metadata for live range placement", () => {
    expect(
      resolveLiveFrameRenderableFrequencyRange({
        currentFrame: {
          center_frequency_hz: 1_600_000,
          sample_rate: 1_000_000,
        } as any,
        requestedRange: { min: 135_500_000, max: 138_700_000 },
        propsCenterFrequencyHz: 137_100_000,
        propsHardwareSampleRateHz: 3_200_000,
        deviceKind: "mock_tx",
        backend: "mock_tx",
        deviceName: "Mock Tx SDR",
        isRtlSdr: false,
      }),
    ).toEqual({
      min: 135_500_000,
      max: 138_700_000,
    });
  });

  it("uses HackRF frame rate instead of stale source props", () => {
    expect(
      resolveLiveFrameRenderableFrequencyRange({
        currentFrame: {
          center_frequency_hz: 2_204_000,
          sample_rate: 4_372_000,
        } as any,
        requestedRange: { min: 18_000, max: 4_390_000 },
        propsCenterFrequencyHz: 1_618_000,
        propsHardwareSampleRateHz: 3_200_000,
        deviceKind: "hackrf_one",
        backend: "hackrf_one",
        deviceName: "HackRF One",
        isRtlSdr: false,
      }),
    ).toEqual({
      min: 18_000,
      max: 4_390_000,
    });
  });

  it("renders the full 3.2 MHz view from DC when the requested edge is short", () => {
    expect(
      resolveLiveFrameRenderableFrequencyRange({
        currentFrame: {
          center_frequency_hz: 1_600_000,
          sample_rate: 3_200_000,
        } as any,
        requestedRange: { min: 0, max: 3_186_300 },
        propsCenterFrequencyHz: 1_600_000,
        propsHardwareSampleRateHz: 3_200_000,
        deviceKind: "mock_apt",
        backend: "mock_apt",
        deviceName: "Mock APT SDR",
        isRtlSdr: false,
      }),
    ).toEqual({
      min: 0,
      max: 3_200_000,
    });
  });

  it("keeps the rendered VFO range aligned with fuzzed frame center and sample rate", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 10_000_000, max: 6_000_000_000 }),
        fc.integer({ min: 500_000, max: 20_000_000 }),
        fc.integer({ min: 100_000, max: 25_000_000 }),
        (centerHz, frameRateHz, stalePropsRateHz) => {
          const expected = {
            min: centerHz - frameRateHz / 2,
            max: centerHz + frameRateHz / 2,
          };
          expect(
            resolveLiveFrameRenderableFrequencyRange({
              currentFrame: {
                center_frequency_hz: centerHz,
                sample_rate: frameRateHz,
              } as any,
              requestedRange: expected,
              propsCenterFrequencyHz: centerHz + 5_000_000,
              propsHardwareSampleRateHz: stalePropsRateHz,
              deviceKind: "hackrf_one",
              backend: "hackrf_one",
              deviceName: "HackRF One",
              isRtlSdr: false,
            }),
          ).toEqual(expected);
        },
      ),
    );
  });

  it("clamps fuzzed HackRF viewports to the frame's center and sample-rate window", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 10_000_000, max: 6_000_000_000 }),
        fc.integer({ min: 500_000, max: 20_000_000 }),
        fc.integer({ min: 1, max: 20_000_000 }),
        fc.integer({ min: -2_000_000, max: 2_000_000 }),
        (centerHz, frameRateHz, requestedSpan, offsetFactor) => {
          const span = Math.min(frameRateHz, requestedSpan);
          const offsetHz = offsetFactor * frameRateHz / 1_000_000;
          const range = resolveLiveFrameRenderableFrequencyRange({
            currentFrame: {
              center_frequency_hz: centerHz,
              sample_rate: frameRateHz,
            } as any,
            requestedRange: {
              min: centerHz + offsetHz,
              max: centerHz + offsetHz + span,
            },
            propsCenterFrequencyHz: centerHz - frameRateHz,
            propsHardwareSampleRateHz: Math.max(100_000, frameRateHz / 2),
            deviceKind: "hackrf_one",
            backend: "hackrf_one",
            deviceName: "HackRF One",
            isRtlSdr: false,
          });
          expect(range.min).toBeGreaterThanOrEqual(centerHz - frameRateHz / 2 - 1e-6);
          expect(range.max).toBeLessThanOrEqual(centerHz + frameRateHz / 2 + 1e-6);
          expect(range.max - range.min).toBeCloseTo(span, 5);
        },
      ),
    );
  });

  it("uses Mock Tx dBm calibration for Mock APT receive view while Tx is active", () => {
    expect(
      resolveEffectiveDbmOffsetDb({
        powerScale: "dBm",
        deviceKind: "mock_apt",
        backend: "mock",
        deviceName: "Mock APT SDR",
        isTransmitting: true,
        tunerGainDb: 49.6,
      }),
    ).toBeCloseTo(15.0, 6);
  });

  it("uses the source-provided receive calibration for both hardware SDRs", () => {
    const powerCalibration = {
      rx: {
        base_calibration_db: 30,
        chain_loss_db: 2,
        gain_correction_db_per_db: -1,
      },
    };
    for (const deviceKind of ["rtl_sdr", "hackrf_one"]) {
      expect(
        resolveEffectiveDbmOffsetDb({
          powerScale: "dBm",
          deviceKind,
          tunerGainDb: 20,
          powerCalibration,
        }),
      ).toBe(12);
    }
  });

  it("keeps Mock Tx's digital transmit calibration independent from gain", () => {
    expect(
      resolveEffectiveDbmOffsetDb({
        powerScale: "dBm",
        deviceKind: "mock_tx",
        tunerGainDb: 40,
        powerCalibration: { tx: { base_calibration_db: 11 } },
      }),
    ).toBe(11);
  });

  it("processes non-empty live mock tx IQ instead of rendering an empty flatline", async () => {
    processIqToDbmSpectrumMock.mockClear();
    const iqData = new Uint8Array(2048);
    for (let index = 0; index < iqData.length; index += 2) {
      iqData[index] = index % 4 === 0 ? 129 : 127;
      iqData[index + 1] = 128;
    }
    const liveFrame = {
      type: "spectrum" as const,
      data_type: "iq_raw" as const,
      iq_data: iqData,
      sample_rate: 3_200_000,
      center_frequency_hz: 137_100_000,
      timestamp: 42,
    };

    render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={{ current: liveFrame }}
                frequencyRange={{ min: 135_500_000, max: 138_700_000 }}
                centerFrequencyHz={137_100_000}
                hardwareSampleRateHz={3_200_000}
                deviceProfile={{
                  kind: "mock_tx",
                  is_rtl_sdr: false,
                  supports_approx_dbm: true,
                }}
                deviceBackend="mock_tx"
                deviceName="Mock Tx SDR"
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(processIqToDbmSpectrumMock).toHaveBeenCalled();
    });

    const calls = processIqToDbmSpectrumMock.mock.calls as unknown as any[][];
    const lastCall = calls[calls.length - 1];
    const firstArg = lastCall?.[0] as Uint8Array | undefined;
    expect(firstArg).toEqual(iqData);
    expect(Array.from(firstArg ?? []).some((byte) => byte !== 128)).toBe(true);
  });

  it("reprocesses the live frame when fftWindow changes without temporal resolution changes", async () => {
    processIqToDbmSpectrumMock.mockClear();
    const liveFrame = {
      iq_data: new Uint8Array(2048).fill(128),
      sample_rate: 2_000_000,
      center_frequency_hz: 100_000_000,
    };

    const { rerender } = render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={{ current: liveFrame }}
                fftWindow="Rectangular"
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(processIqToDbmSpectrumMock).toHaveBeenCalled();
    });

    const callCountAfterRect = processIqToDbmSpectrumMock.mock.calls.length;

    rerender(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={{ current: liveFrame }}
                fftWindow="Nuttall"
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    await waitFor(() => {
      expect(processIqToDbmSpectrumMock.mock.calls.length).toBeGreaterThan(
        callCountAfterRect,
      );
    });

    const lastCall = processIqToDbmSpectrumMock.mock.calls[
      processIqToDbmSpectrumMock.mock.calls.length - 1
    ] as any[] | undefined;
    expect(lastCall?.[3]).toBe("Nuttall");
  });

  it("reprocesses a paused IQ frame when its power calibration changes", async () => {
    processIqToDbmSpectrumMock.mockClear();
    const frame = {
      iq_data: new Uint8Array(2048).fill(128),
      sample_rate: 2_000_000,
      center_frequency_hz: 100_000_000,
    };
    const dataRef = { current: frame };
    const renderCanvas = (baseCalibrationDb: number) => (
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                dataRef={dataRef}
                isPaused={true}
                powerScale="dBm"
                deviceProfile={{
                  kind: "hackrf_one",
                  is_rtl_sdr: false,
                  supports_approx_dbm: true,
                  power_calibration: {
                    rx: {
                      base_calibration_db: baseCalibrationDb,
                      gain_correction_db_per_db: -1,
                    },
                  },
                }}
                deviceBackend="hackrf_one"
                deviceName="HackRF One"
                tunerGainDb={10}
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>
    );

    const { rerender } = render(renderCanvas(30));
    await waitFor(() => {
      expect(processIqToDbmSpectrumMock).toHaveBeenCalled();
    });

    const firstCallCount = processIqToDbmSpectrumMock.mock.calls.length;
    expect(
      (processIqToDbmSpectrumMock.mock.calls[0] as unknown[] | undefined)?.[1],
    ).toBe(20);

    rerender(renderCanvas(40));

    await waitFor(() => {
      expect(processIqToDbmSpectrumMock.mock.calls.length).toBeGreaterThan(
        firstCallCount,
      );
    });
    const lastCall = processIqToDbmSpectrumMock.mock.calls[
      processIqToDbmSpectrumMock.mock.calls.length - 1
    ] as unknown[] | undefined;
    expect(lastCall?.[1]).toBe(30);
  });

  it("does not clear the waterfall or persist premature snapshot on state rerender (e.g. pause/unpause)", async () => {
    const machine = createFFTVisualizerMachine();
    const seededSnapshot = {
      waveform: new Float32Array([1, 2, 3, 4]),
      waterfallTextureSnapshot: new Uint8Array([10, 20, 30, 255]),
      waterfallTextureMeta: { width: 1, height: 1, writeRow: 0 },
      waterfallBuffer: new Uint8ClampedArray([10, 20, 30, 255]),
      waterfallDims: { width: 1, height: 1 },
    };
    machine.persist("live", seededSnapshot);

    const { rerender } = render(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                isPaused={true}
                visualizerMachine={machine}
                visualizerSessionKey="live"
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    // Verify machine has the data initially
    expect(machine.restore("live")?.waterfallBuffer).toEqual(
      seededSnapshot.waterfallBuffer,
    );

    // Rerender with isPaused=false (which triggers callback/forceRender recreation)
    rerender(
      <TestWrapper>
        <MemoryRouter>
          <SpectrumProvider>
            <ThemeProvider theme={mockTheme}>
              <FFTCanvas
                {...defaultProps}
                isPaused={false}
                visualizerMachine={machine}
                visualizerSessionKey="live"
              />
            </ThemeProvider>
          </SpectrumProvider>
        </MemoryRouter>
      </TestWrapper>,
    );

    // The machine's snapshot MUST still be intact and not reset
    expect(machine.restore("live")?.waterfallBuffer).toEqual(
      seededSnapshot.waterfallBuffer,
    );
  });

  it("does not replace an existing paused waveform with the black fallback", () => {
    expect(
      shouldCreatePausedFallbackWaveform(new Float32Array(1024).fill(-47)),
    ).toBe(false);
    expect(shouldCreatePausedFallbackWaveform(null)).toBe(true);
  });
});
