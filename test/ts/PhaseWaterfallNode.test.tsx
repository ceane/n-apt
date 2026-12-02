/** @jest-environment jsdom */
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ThemeProvider } from "styled-components";
import { Provider } from "react-redux";
import { PhaseWaterfallNode } from "@n-apt/demodulation/react-flow/nodes/PhaseWaterfallNode";
import { fileFrameRuntime } from "@n-apt/app/infrastructure/visualization/frameRuntime";
import spectrumSlice from "@n-apt/redux/slices/spectrumSlice";
import websocketSlice from "@n-apt/redux/slices/websocketSlice";
import { buildAppTheme } from "@n-apt/ui/Theme";
import { THEME_TOKENS } from "@n-apt/consts";
import { createTestStore } from "./testUtils";
import { WATERFALL_SOURCE_FFT_SIZE } from "@n-apt/demodulation/react-flow/nodes/waterfallLayout";
import {
  makeLiveFrame,
  resetLiveFrames,
  setLiveFrame,
} from "./liveFrameTestUtils";

const mockFifoProps: any[] = [];

jest.mock("@n-apt/spectrum/public/FIFOWaterfall", () => ({
  // The barrel also re-exports newestIqWindow, which the node needs for real.
  ...jest.requireActual("@n-apt/spectrum/public/FIFOWaterfall"),
  FIFOWaterfall: (props: any) => {
    mockFifoProps.push(props);
    return null;
  },
}));

const theme = buildAppTheme({
  accentColor: THEME_TOKENS.colors.dark.primary,
  fftColor: THEME_TOKENS.colors.dark.fftLine,
  appMode: "system",
  resolvedMode: "dark",
  waterfallTheme: "classic",
});

const FFT_SIZE = 64;
const FREQUENCY_RANGE = { min: 100_000_000, max: 101_000_000 };

let pendingFrames: FrameRequestCallback[] = [];
let frameTime = 1_000_000;

const installRafMock = () => {
  pendingFrames = [];
  frameTime = 1_000_000;
  jest
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((cb: FrameRequestCallback) => {
      pendingFrames.push(cb);
      return pendingFrames.length;
    });
  jest
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation(() => undefined);
};

const fireFrames = () => {
  let guard = 0;
  while (pendingFrames.length > 0 && guard < 16) {
    const callback = pendingFrames.shift()!;
    frameTime += 1000 / 60;
    callback(frameTime);
    guard += 1;
  }
};

const buildFrame = (fill: number) => ({
  iq_data: new Uint8Array(FFT_SIZE * 2).fill(fill),
});

const buildToneFrame = (cycles: number, phaseOffset: number) => {
  const iq = new Uint8Array(FFT_SIZE * 2);
  for (let sample = 0; sample < FFT_SIZE; sample++) {
    const phase = (2 * Math.PI * cycles * sample) / FFT_SIZE + phaseOffset;
    iq[sample * 2] = Math.round(128 + 90 * Math.cos(phase));
    iq[sample * 2 + 1] = Math.round(128 + 90 * Math.sin(phase));
  }
  return { iq_data: iq };
};

const renderNode = (
  props: {
    data?: any;
    frequencyRange?: { min: number; max: number } | null;
  } = {},
  spectrumOverrides: Record<string, unknown> = {},
  waterfallOverrides: Record<string, unknown> = {},
  websocketOverrides: Record<string, unknown> = {},
) => {
  const spectrumState = spectrumSlice(undefined, { type: "@@INIT" } as any);
  const websocketState = websocketSlice(undefined, { type: "@@INIT" } as any);
  const store = createTestStore({
    spectrum: { ...spectrumState, fftSize: FFT_SIZE, ...spectrumOverrides },
    waterfall: { sourceMode: "live", ...waterfallOverrides },
    websocket: {
      ...websocketState,
      activeSourceId: "test-source",
      ...websocketOverrides,
    },
  });

  return render(
    <Provider store={store}>
      <ThemeProvider theme={theme}>
        <PhaseWaterfallNode {...props} />
      </ThemeProvider>
    </Provider>,
  );
};

const latestProps = () => mockFifoProps[mockFifoProps.length - 1];

describe("PhaseWaterfallNode", () => {
  beforeEach(() => {
    mockFifoProps.length = 0;
    installRafMock();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    act(() => resetLiveFrames());
    fileFrameRuntime.ref.current = null;
  });

  it("shows the device name and FFT size in the header", () => {
    renderNode({ frequencyRange: FREQUENCY_RANGE });

    expect(screen.getByText("SDR Device")).toBeInTheDocument();
    expect(screen.getByText("FFT SIZE:").parentElement).toHaveTextContent(
      `${WATERFALL_SOURCE_FFT_SIZE}`,
    );
  });

  it("zooms the VFO to a typed 356k against the full source span", () => {
    renderNode(
      { frequencyRange: { min: 1_400_000, max: 1_800_000 } },
      { frequencyRange: { min: 0, max: 3_200_000 } },
    );

    fireEvent.doubleClick(screen.getByTestId("phase-waterfall-vfo"));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "356k" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(latestProps().frequencyRange.min).toBeCloseTo(0);
    expect(latestProps().frequencyRange.max).toBeCloseTo(712_000);
  });

  it("drives the waterfall on the cyclic phase scale", () => {
    renderNode({
      data: { label: "Phase Probe" },
      frequencyRange: FREQUENCY_RANGE,
    });

    expect(screen.getByTestId("phase-waterfall-node")).toBeInTheDocument();
    expect(screen.getByText("Phase Probe")).toBeInTheDocument();

    const props = latestProps();
    expect(props.fftMin).toBe(-180);
    expect(props.fftMax).toBe(180);
    expect(props.colormapName).toBe("phase");
    // The VFO starts at the full 3.2 MS/s source range even when the parent
    // passes a different visible range.
    expect(props.frequencyRange).toEqual({ min: 18_000, max: 3_218_000 });
    // The renderer takes the feed path; no state-driven waveform is needed.
    expect(props.waveform).toBeNull();
    expect(typeof props.waveformFeed.getCurrent).toBe("function");
  });

  it("patterns the phase waterfall for a mock source", () => {
    renderNode(
      { frequencyRange: FREQUENCY_RANGE },
      {},
      {},
      {
        activeSourceId: "mock-apt",
        sources: [
          {
            id: "mock-apt",
            name: "Mock APT SDR",
            kind: "mock_apt",
            capability: "rx",
            status: "connected",
            sdr: {
              max_sample_rate: 3_200_000,
              sample_rate_options: [],
              settings: { sample_rate: 3_200_000 },
            },
            capabilities: { fft: { sizes: [] } },
          },
        ],
      },
    );

    expect(latestProps().nonHardwareSourcePattern).toBe(true);
  });

  it("uses a cycling hue wheel so both phase poles share a color", () => {
    renderNode({ frequencyRange: FREQUENCY_RANGE });

    const { colormap } = latestProps();
    expect(colormap).toHaveLength(256);
    expect(colormap[0]).toEqual([255, 0, 0]);
    expect(colormap[colormap.length - 1]).toEqual([255, 0, 0]);
    // A quarter turn in is green.
    expect(colormap[Math.round(255 / 3)]).toEqual([0, 255, 0]);
  });

  it("emits one history row per new frame and skips unchanged frames", () => {
    renderNode({ frequencyRange: FREQUENCY_RANGE });

    const received: Float32Array[] = [];
    act(() => {
      setLiveFrame(makeLiveFrame(buildFrame(128).iq_data, 1));
    });

    const feed = latestProps().waveformFeed;
    const unsubscribe = feed.subscribe((waveform: Float32Array) =>
      received.push(waveform),
    );

    expect(feed.getCurrent()).toBe(received[0]);

    act(() => {
      fireFrames();
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toHaveLength(FFT_SIZE);
    expect(feed.getCurrent()).toBe(received[0]);

    // Same frame reference again: the history must not advance.
    act(() => {
      fireFrames();
    });
    expect(received).toHaveLength(1);

    act(() => {
      setLiveFrame(makeLiveFrame(buildFrame(0).iq_data, 2));
      fireFrames();
    });
    expect(received).toHaveLength(2);

    unsubscribe();
  });

  it("feeds a deterministic file-IQ phase row to the renderer at the aligned bin", () => {
    renderNode({ frequencyRange: FREQUENCY_RANGE }, {}, { sourceMode: "file" });

    const props = latestProps();
    const received: Float32Array[] = [];
    const unsubscribe = props.waveformFeed.subscribe((row: Float32Array) =>
      received.push(row),
    );

    // A bin-5 tone with a 90° offset lands at fftshifted index 37.
    fileFrameRuntime.ref.current = buildToneFrame(5, Math.PI / 2) as any;
    act(() => {
      fireFrames();
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toHaveLength(FFT_SIZE);
    expect(received[0][37]).toBeCloseTo(90, 0);

    // The exact-size renderer handoff preserves that phase row and bin index.
    const rendered = props.performScalarResampling(received[0], FFT_SIZE);
    expect(rendered[37]).toBeCloseTo(90, 0);
    expect(props.fftMin).toBe(-180);
    expect(props.fftMax).toBe(180);
    expect(props.waterfallHistoryFill).toBe("immutable");
    expect(props.nonHardwareSourcePattern).toBe(true);

    unsubscribe();
  });

  it("falls back to the store range, then to a safe default", () => {
    const firstRender = renderNode(
      {},
      { frequencyRange: { min: 88_000_000, max: 108_000_000 } },
    );
    expect(latestProps().frequencyRange).toEqual({
      min: 88_000_000,
      max: 108_000_000,
    });

    firstRender.unmount();
    mockFifoProps.length = 0;
    renderNode({ frequencyRange: null }, { frequencyRange: null });
    expect(latestProps().frequencyRange).toEqual({ min: 0, max: 1 });
  });
});
