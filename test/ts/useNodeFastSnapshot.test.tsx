/** @jest-environment jsdom */
import React from "react";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { useNodeFastSnapshot } from "@n-apt/demodulation/react-flow/nodes/useNodeFastSnapshot";
import { TestWrapper } from "./testUtils";

const mockTakeFastSnapshot = jest.fn();
const mockStartFastRecording = jest.fn();
const mockStopFastRecording = jest.fn();

jest.mock("@n-apt/capture/public/useSnapshot", () => ({
  useSnapshot: () => ({
    isRecording: null,
    recordingCountdown: null,
    supportedVideoFormat: "webm",
    startFastRecording: mockStartFastRecording,
    stopFastRecording: mockStopFastRecording,
    takeFastSnapshot: mockTakeFastSnapshot,
  }),
}));

describe("useNodeFastSnapshot custom canvas capture", () => {
  beforeEach(() => {
    mockTakeFastSnapshot.mockClear();
    mockStartFastRecording.mockClear();
    mockStopFastRecording.mockClear();
  });

  it("sends the live view canvas to image and video capture", () => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 240;
    const captureCanvasRef = { current: canvas };
    const { result } = renderHook(
      () =>
        useNodeFastSnapshot({
          frequencyRange: { min: 0, max: 3_200_000 },
          dbMin: 0,
          dbMax: 0,
          waterfallScaleUnit: "I/Q",
          spectrogramType: "I/Q plane",
          filenamePrefix: "iq-plane",
          sourceName: "Mock SDR",
          fftSize: 0,
          isDeviceConnected: true,
          captureCanvasRef,
          persistNodeData: jest.fn(),
        }),
    );

    render(result.current.snapshotControl, { wrapper: TestWrapper });
    act(() => fireEvent.click(screen.getByRole("button", { name: "Image" })));
    expect(mockTakeFastSnapshot).toHaveBeenCalledWith(
      "canvas",
      expect.any(Function),
      expect.any(Number),
      expect.any(Number),
      expect.any(Function),
      expect.objectContaining({ filenamePrefix: "fast-iq-plane-snapshot" }),
    );
    expect(mockTakeFastSnapshot.mock.calls[0][4]().customCanvas).toBe(canvas);

    act(() => fireEvent.click(screen.getByRole("button", { name: "Video" })));
    expect(mockStartFastRecording).toHaveBeenCalledWith(
      "canvas",
      expect.any(Function),
      expect.any(Function),
      "fast-iq-plane-recording",
      expect.any(Function),
      expect.any(Object),
    );
    expect(mockStartFastRecording.mock.calls[0][4]().customCanvas).toBe(canvas);
  });

  it("refreshes a composed canvas for each still and video frame", () => {
    const composedCanvas = document.createElement("canvas");
    Object.defineProperties(composedCanvas, {
      width: { value: 800, writable: true },
      height: { value: 712, writable: true },
    });
    const getCaptureCanvas = jest.fn(() => composedCanvas);
    const options = {
      frequencyRange: { min: 1_428_000, max: 1_772_000 },
      dbMin: 0,
      dbMax: 0,
      waterfallScaleUnit: "I/Q",
      spectrogramType: "I/Q plane",
      filenamePrefix: "iq-plane",
      sourceName: "Mock SDR",
      fftSize: 0,
      isDeviceConnected: true,
      getCaptureCanvas,
      persistNodeData: jest.fn(),
    } as any;
    const { result } = renderHook(() => useNodeFastSnapshot(options));

    render(result.current.snapshotControl, { wrapper: TestWrapper });
    act(() => fireEvent.click(screen.getByRole("button", { name: "Image" })));
    expect(getCaptureCanvas).toHaveBeenCalled();
    expect(mockTakeFastSnapshot.mock.calls[0][0]).toBe("canvas");
    expect(mockTakeFastSnapshot.mock.calls[0][2]).toBe(800);
    expect(mockTakeFastSnapshot.mock.calls[0][3]).toBe(712);
    expect(mockTakeFastSnapshot.mock.calls[0][4]().customCanvas).toBe(
      composedCanvas,
    );

    act(() => fireEvent.click(screen.getByRole("button", { name: "Video" })));
    expect(mockStartFastRecording.mock.calls[0][2]()).toEqual({
      width: 800,
      height: 712,
    });
    expect(mockStartFastRecording.mock.calls[0][4]().customCanvas).toBe(
      composedCanvas,
    );
    expect(getCaptureCanvas.mock.calls.length).toBeGreaterThanOrEqual(4);
  });
});
