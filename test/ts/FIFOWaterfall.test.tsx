import {
  act,
  render as renderWithoutStore,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import "@testing-library/jest-dom";
import { ThemeProvider } from "styled-components";
import { Provider } from "react-redux";
import { THEME_TOKENS } from "@n-apt/consts/theme";
import { FIFOWaterfall } from "@n-apt/spectrum/FIFOWaterfall";
import { createTestStore } from "./testUtils";

const render = (ui: ReactNode) => {
  const store = createTestStore();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  return renderWithoutStore(ui, { wrapper });
};

jest.mock("@n-apt/spectrum/hooks/useDrawWebGPUFIFOWaterfall", () => {
  const drawWebGPUFIFOWaterfall = jest.fn(() => false);
  const cleanup = jest.fn();
  const getLastError = () => "mock WebGPU failure";
  return {
    __mockDrawWebGPUFIFOWaterfall: drawWebGPUFIFOWaterfall,
    useDrawWebGPUFIFOWaterfall: () => ({
      drawWebGPUFIFOWaterfall,
      cleanup,
      getLastError,
    }),
  };
});

const mockTheme = {
  mode: "dark" as const,
  requestedMode: "system" as const,
  waterfallTheme: "classic",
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

describe("FIFOWaterfall", () => {
  it("renders a non-hardware source pattern overlay when requested", () => {
    render(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={new Float32Array([-60])}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          performScalarResampling={(data) => data}
          forceCanvas2D
          nonHardwareSourcePattern
        />
      </ThemeProvider>,
    );

    expect(screen.getByTestId("fifo-waterfall-pattern-overlay")).toHaveStyle({
      mixBlendMode: "difference",
    });
  });

  it.each(["immutable", "accretive"] as const)(
    "advances %s history for a new live frame even when the source reuses its row buffer",
    async (waterfallHistoryFill) => {
      const listenerRef: {
        current: ((waveform: Float32Array) => void) | null;
      } = { current: null };
      const resampler = jest.fn(
        (
          data: ArrayLike<number>,
          targetLength: number,
          output?: Float32Array,
        ) => {
          const target = output ?? new Float32Array(targetLength);
          target.fill(Number(data[0] ?? 0));
          return target;
        },
      );
      const waveform = new Float32Array([-90, -70]);

      render(
        <ThemeProvider theme={mockTheme}>
          <FIFOWaterfall
            width={320}
            height={180}
            waveform={null}
            waveformFeed={{
              getCurrent: () => null,
              subscribe: (listener) => {
                listenerRef.current = listener;
                return () => {
                  listenerRef.current = null;
                };
              },
            }}
            frequencyRange={{ min: 0, max: 1 }}
            retuneSmear={0}
            isPaused={false}
            isVisible
            forceCanvas2D
            waterfallHistoryFill={waterfallHistoryFill}
            historyZoom={waterfallHistoryFill === "immutable" ? 8 : 1}
            performScalarResampling={resampler}
          />
        </ThemeProvider>,
      );

      act(() => listenerRef.current?.(waveform));
      await waitFor(() =>
        expect(resampler.mock.calls.length).toBeGreaterThanOrEqual(1),
      );
      const firstFrameCallCount = resampler.mock.calls.length;

      act(() => {
        waveform[0] = -55;
        listenerRef.current?.(waveform);
      });

      await waitFor(() =>
        expect(resampler.mock.calls.length).toBeGreaterThan(
          firstFrameCallCount,
        ),
      );
    },
  );

  it("does not append the current row again for immutable zoom-only redraws", async () => {
    const resampler = jest.fn(
      (_data: ArrayLike<number>, targetLength: number, output?: Float32Array) =>
        output ?? new Float32Array(targetLength),
    );
    const waveform = new Float32Array([-90, -70]);
    const view = render(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={waveform}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          forceCanvas2D
          waterfallHistoryFill="immutable"
          historyZoom={1}
          performScalarResampling={resampler}
        />
      </ThemeProvider>,
    );
    await waitFor(() => expect(resampler).toHaveBeenCalledTimes(1));

    view.rerender(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={waveform}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          forceCanvas2D
          waterfallHistoryFill="immutable"
          historyZoom={10}
          performScalarResampling={resampler}
        />
      </ThemeProvider>,
    );

    await waitFor(() =>
      expect(document.querySelector("canvas")).toHaveAttribute(
        "data-renderer-mode",
        "2d",
      ),
    );
    expect(resampler).toHaveBeenCalledTimes(1);
  });

  it("advances immutable prop-driven history when a reused row buffer changes", async () => {
    const resampler = jest.fn(
      (_data: ArrayLike<number>, targetLength: number, output?: Float32Array) =>
        output ?? new Float32Array(targetLength),
    );
    const waveform = new Float32Array([-90, -70]);
    const view = render(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={waveform}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          forceCanvas2D
          waterfallHistoryFill="immutable"
          historyZoom={1}
          performScalarResampling={resampler}
        />
      </ThemeProvider>,
    );
    await waitFor(() => expect(resampler).toHaveBeenCalledTimes(1));

    waveform[0] = -55;
    view.rerender(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={waveform}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          forceCanvas2D
          waterfallHistoryFill="immutable"
          historyZoom={8}
          performScalarResampling={resampler}
        />
      </ThemeProvider>,
    );

    await waitFor(() => expect(resampler).toHaveBeenCalledTimes(2));
  });

  it("draws one standby preview frame before freezing a paused feed", async () => {
    const listenerRef: {
      current: ((waveform: Float32Array) => void) | null;
    } = { current: null };
    const resampler = jest.fn(
      (
        data: ArrayLike<number>,
        targetLength: number,
        output?: Float32Array,
      ) => {
        const target = output ?? new Float32Array(targetLength);
        target.fill(Number(data[0] ?? 0));
        return target;
      },
    );

    render(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={null}
          waveformFeed={{
            getCurrent: () => null,
            subscribe: (next) => {
              listenerRef.current = next;
              return () => {
                listenerRef.current = null;
              };
            },
          }}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused
          isVisible
          forceCanvas2D
          performScalarResampling={resampler}
        />
      </ThemeProvider>,
    );

    act(() => listenerRef.current?.(new Float32Array([-82, -61])));
    await waitFor(() => expect(resampler).toHaveBeenCalledTimes(1));

    act(() => listenerRef.current?.(new Float32Array([-70, -55])));
    expect(resampler).toHaveBeenCalledTimes(1);
  });

  it("draws external live frames without requiring a React prop update", async () => {
    const listenerRef: {
      current: ((waveform: Float32Array) => void) | null;
    } = { current: null };
    const resampler = jest.fn(
      (
        data: ArrayLike<number>,
        targetLength: number,
        output?: Float32Array,
      ) => {
        const target = output ?? new Float32Array(targetLength);
        target.fill(Number(data[0] ?? 0));
        return target;
      },
    );

    render(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={null}
          waveformFeed={{
            getCurrent: () => null,
            subscribe: (next) => {
              listenerRef.current = next;
              return () => {
                listenerRef.current = null;
              };
            },
          }}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          forceCanvas2D
          performScalarResampling={resampler}
        />
      </ThemeProvider>,
    );

    const liveFrame = new Float32Array([-82, -61]);
    act(() => listenerRef.current?.(liveFrame));

    await waitFor(() => expect(resampler).toHaveBeenCalled());
    expect(resampler.mock.calls[resampler.mock.calls.length - 1]?.[0]).toBe(
      liveFrame,
    );
  });

  it.each(["immutable", "accretive"] as const)(
    "continues appending %s frames while the frequency view moves",
    (waterfallHistoryFill) => {
      let deliver: ((row: Float32Array) => void) | undefined;
      const feed = {
        getCurrent: () => null,
        subscribe: (listener: (row: Float32Array) => void) => {
          deliver = listener;
          return () => {
            deliver = undefined;
          };
        },
      };
      const resampler = jest.fn((data: ArrayLike<number>, width: number) =>
        new Float32Array(width).fill(Number(data[0])),
      );
      const view = (offset: number) => (
        <ThemeProvider theme={mockTheme}>
          <FIFOWaterfall
            width={320}
            height={180}
            waveform={null}
            waveformFeed={feed}
            frequencyRange={{ min: offset, max: offset + 100 }}
            historyPan={offset / 1000}
            historyZoom={2}
            waterfallHistoryFill={waterfallHistoryFill}
            retuneSmear={0}
            isPaused={false}
            isVisible
            forceCanvas2D
            performScalarResampling={resampler}
          />
        </ThemeProvider>
      );
      const { rerender } = render(view(0));
      for (let offset = 1; offset <= 3; offset++) {
        rerender(view(offset));
        act(() => deliver?.(new Float32Array([-80 + offset])));
      }
      expect(resampler).toHaveBeenCalledTimes(3);
    },
  );

  it("does not redraw the live history for frequency-only React updates", () => {
    const putImageData = jest.fn();
    const contextSpy = jest.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      return {
        canvas: this,
        createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
        putImageData,
        fillRect: jest.fn(),
        setTransform: jest.fn(),
      } as unknown as CanvasRenderingContext2D;
    } as unknown as typeof HTMLCanvasElement.prototype.getContext);
    let deliver: ((row: Float32Array) => void) | undefined;
    const feed = {
      getCurrent: () => new Float32Array([-80]),
      subscribe: (listener: (row: Float32Array) => void) => { deliver = listener; return () => { deliver = undefined; }; },
    };
    const resample = (data: ArrayLike<number>, width: number) => new Float32Array(width).fill(Number(data[0]));
    const view = (offset: number) => (
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall width={320} height={180} waveform={new Float32Array([-80])} waveformFeed={feed} frequencyRange={{min:offset,max:offset+100}} retuneSmear={0} isPaused={false} isVisible forceCanvas2D performScalarResampling={resample} />
      </ThemeProvider>
    );
    const { rerender, unmount } = render(view(0));
    putImageData.mockClear();
    rerender(view(1));
    rerender(view(2));
    expect(putImageData).not.toHaveBeenCalled();
    act(() => deliver?.(new Float32Array([-60])));
    expect(putImageData).toHaveBeenCalledTimes(1);
    unmount();
    contextSpy.mockRestore();
  });

  it("provides reusable typed output storage to optimized resamplers", async () => {
    const resampler = jest.fn(
      (
        _data: ArrayLike<number>,
        _targetLength: number,
        output?: Float32Array,
      ) => output ?? new Float32Array(0),
    );

    render(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={new Float32Array([-90, -70])}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          forceCanvas2D
          performScalarResampling={resampler}
        />
      </ThemeProvider>,
    );

    await waitFor(() => expect(resampler).toHaveBeenCalled());
    expect(resampler.mock.calls[0][2]).toBeInstanceOf(Float32Array);
    expect(resampler.mock.calls[0][2]?.length).toBeGreaterThan(0);
  });

  it("can force the Canvas2D renderer for embedded flow nodes", async () => {
    const { __mockDrawWebGPUFIFOWaterfall: drawWebGPU } = jest.requireMock(
      "@n-apt/spectrum/hooks/useDrawWebGPUFIFOWaterfall",
    ) as { __mockDrawWebGPUFIFOWaterfall: jest.Mock };
    drawWebGPU.mockClear();

    render(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={new Float32Array([-90, -70])}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          forceCanvas2D
          performScalarResampling={(data, targetLength) =>
            Array.from({ length: targetLength }, (_, index) => data[index] ?? 0)
          }
        />
      </ThemeProvider>,
    );

    await waitFor(() =>
      expect(document.querySelector("canvas")).toHaveAttribute(
        "data-renderer-mode",
        "2d",
      ),
    );
    expect(drawWebGPU).not.toHaveBeenCalled();
  });

  it("replays retained rows after the WebGPU pipeline becomes ready", async () => {
    const { __mockDrawWebGPUFIFOWaterfall: drawWebGPU } = jest.requireMock(
      "@n-apt/spectrum/hooks/useDrawWebGPUFIFOWaterfall",
    ) as { __mockDrawWebGPUFIFOWaterfall: jest.Mock };
    const previousGpu = Object.getOwnPropertyDescriptor(navigator, "gpu");
    Object.defineProperty(navigator, "gpu", {
      configurable: true,
      value: {
        requestAdapter: async () => ({ requestDevice: async () => ({}) }),
        getPreferredCanvasFormat: () => "bgra8unorm",
      },
    });
    const rows = [Float32Array.of(-80), Float32Array.of(-60)];
    const waveformFeed = {
      getCurrent: () => rows[1],
      replayHistory: true,
      subscribe: (listener: (row: Float32Array) => void) => {
        rows.forEach(listener);
        return () => {};
      },
    };
    drawWebGPU.mockClear().mockReturnValue(true);
    try {
      render(
        <ThemeProvider theme={mockTheme}>
          <FIFOWaterfall
            width={320}
            height={180}
            waveform={null}
            waveformFeed={waveformFeed}
            frequencyRange={{ min: 0, max: 1 }}
            retuneSmear={1}
            isPaused={false}
            isVisible
            performScalarResampling={(data) => data}
          />
        </ThemeProvider>,
      );
      await waitFor(() => expect(drawWebGPU).toHaveBeenCalled());
      const onReady = drawWebGPU.mock.lastCall?.[0].onReady;
      drawWebGPU.mockClear();
      act(() => onReady());
      expect(drawWebGPU.mock.calls.map(([options]) => options.fftData)).toEqual(rows);
    } finally {
      drawWebGPU.mockReturnValue(false);
      if (previousGpu) Object.defineProperty(navigator, "gpu", previousGpu);
      else Reflect.deleteProperty(navigator, "gpu");
    }
  });

  it("waits for WebGPU initialization before acquiring a 2D fallback context", async () => {
    const { __mockDrawWebGPUFIFOWaterfall: drawWebGPU } = jest.requireMock(
      "@n-apt/spectrum/hooks/useDrawWebGPUFIFOWaterfall",
    ) as { __mockDrawWebGPUFIFOWaterfall: jest.Mock };
    drawWebGPU.mockClear();

    const originalGpu = navigator.gpu;
    Object.defineProperty(navigator, "gpu", {
      configurable: true,
      value: {
        requestAdapter: jest.fn(async () => ({
          requestDevice: jest.fn(async () => ({})),
        })),
        getPreferredCanvasFormat: jest.fn(() => "bgra8unorm"),
      },
    });
    const getContextSpy = jest.spyOn(HTMLCanvasElement.prototype, "getContext");
    const waveform = new Float32Array([-90, -70]);

    const view = render(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={waveform}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          waterfallHistoryFill="immutable"
          historyPan={0.25}
          performScalarResampling={(data, targetLength) =>
            Array.from({ length: targetLength }, (_, index) => data[index] ?? 0)
          }
        />
      </ThemeProvider>,
    );
    const initializingCanvas = view.container.querySelector("canvas");

    await waitFor(() => expect(drawWebGPU).toHaveBeenCalled());
    expect(view.container.querySelector("canvas")).not.toBe(initializingCanvas);
    expect(drawWebGPU.mock.calls[0][0].colormap.length).toBeGreaterThanOrEqual(
      2,
    );
    expect(drawWebGPU.mock.calls[0][0].plotMargin).toEqual({ x: 0, y: 0 });
    expect(drawWebGPU.mock.calls[0][0].fftData).toBe(waveform);
    expect(drawWebGPU.mock.calls[0][0].historyPan).toBe(0.25);
    expect(drawWebGPU.mock.calls[0][0].backgroundColor).toBe("#0a0a0a");
    await waitFor(() => expect(getContextSpy).toHaveBeenCalledWith("2d"));
    expect(view.container.querySelector("canvas")).toHaveAttribute(
      "data-renderer-error",
      "mock WebGPU failure",
    );

    const first2dCall = getContextSpy.mock.calls.findIndex(
      ([contextId]) => String(contextId) === "2d",
    );
    expect(drawWebGPU.mock.invocationCallOrder[0]).toBeLessThan(
      getContextSpy.mock.invocationCallOrder[first2dCall],
    );

    getContextSpy.mockRestore();
    Object.defineProperty(navigator, "gpu", {
      configurable: true,
      value: originalGpu,
    });
  });

  it("shows a loading placeholder while awaiting data", () => {
    render(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={null}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          awaitingDeviceData
          placeholderSourceLabel="Live SDR"
          performScalarResampling={(data, targetLength) =>
            Array.from({ length: targetLength }, (_, index) => data[index] ?? 0)
          }
        />
      </ThemeProvider>,
    );

    expect(
      screen.getAllByText(
        (_, node) => node?.textContent === "Loading Waterfall...",
      ),
    ).toHaveLength(2);
    expect(screen.getByText("from Live SDR")).toBeInTheDocument();
  });

  it("shows a playback error placeholder with the provided reason", () => {
    render(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={null}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          placeholderSourceLabel="Playback file"
          placeholderErrorReason="missing channel metadata"
          performScalarResampling={(data, targetLength) =>
            Array.from({ length: targetLength }, (_, index) => data[index] ?? 0)
          }
        />
      </ThemeProvider>,
    );

    expect(
      screen.getByText("Error / missing channel metadata"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Can't playback from Playback file. Reason: missing channel metadata",
      ),
    ).toBeInTheDocument();
  });

  it("shows a server down placeholder when the control plane reports Server down", () => {
    render(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={null}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          isDeviceConnected={false}
          placeholderErrorReason="Server down"
          placeholderSourceLabel="Live SDR"
          performScalarResampling={(data, targetLength) =>
            Array.from({ length: targetLength }, (_, index) => data[index] ?? 0)
          }
        />
      </ThemeProvider>,
    );

    expect(screen.getByText("Server Down")).toBeInTheDocument();
    expect(
      screen.getByText(
        "The server was disconnected due to being manually exited or an error.",
      ),
    ).toBeInTheDocument();
  });

  it("keeps Loading when presentation is not ready during a healthy handoff", () => {
    render(
      <ThemeProvider theme={mockTheme}>
        <FIFOWaterfall
          width={320}
          height={180}
          waveform={null}
          frequencyRange={{ min: 0, max: 1 }}
          retuneSmear={0}
          isPaused={false}
          isVisible
          isDeviceConnected={false}
          placeholderSourceLabel="Mock APT SDR"
          performScalarResampling={(data, targetLength) =>
            Array.from({ length: targetLength }, (_, index) => data[index] ?? 0)
          }
        />
      </ThemeProvider>,
    );

    expect(screen.getByText(/Loading/i)).toBeInTheDocument();
    expect(screen.queryByText("Server Down")).not.toBeInTheDocument();
  });
});
