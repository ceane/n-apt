import {
  composeIqPlaneSnapshotCanvas,
  configureCanvasForDpr,
  formatSampleRate,
  projectIqSamples,
  resolveIqPlaneMetadata,
} from "@n-apt/demodulation/react-flow/nodes/iqPlanePlot";
import { drawVfoAxis } from "@n-apt/layout/rendering/vfoAxis";

jest.mock("@n-apt/layout/rendering/vfoAxis", () => ({
  createCanvasVfoAxisContext: (context: unknown) => context,
  drawVfoAxis: jest.fn(),
}));

describe("I/Q plane plotting", () => {
  it("auto-scales low-amplitude samples into a visible cloud", () => {
    const points = projectIqSamples(
      new Uint8Array([129, 127, 127, 129, 128, 128]),
    );

    expect(points).toHaveLength(3);
    expect(Math.hypot(points[0]!.i, points[0]!.q)).toBeCloseTo(0.82);
    expect(Math.hypot(points[1]!.i, points[1]!.q)).toBeCloseTo(0.82);
    expect(
      points.every(({ i, q }) => Number.isFinite(i) && Number.isFinite(q)),
    ).toBe(true);
  });

  it("allocates a device-pixel-ratio canvas and draws in CSS pixels", () => {
    const canvas = { width: 0, height: 0 };
    const setTransform = jest.fn();

    configureCanvasForDpr(canvas, { setTransform }, 240, 180, 2);

    expect(canvas).toEqual({ width: 480, height: 360 });
    expect(setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
  });

  it("prefers current frame metadata over source defaults", () => {
    expect(
      resolveIqPlaneMetadata(
        { sample_rate: 2_400_000, center_frequency_hz: 137_100_000 },
        { sampleRateHz: 3_200_000, centerFrequencyHz: 144_000_000 },
      ),
    ).toEqual({
      sampleRateHz: 2_400_000,
      centerFrequencyHz: 137_100_000,
    });
  });

  it("formats sample rate with samples-per-second units", () => {
    expect(formatSampleRate(3_200_000)).toBe("3.2 MS/s");
    expect(formatSampleRate(256_000)).toBe("256 kS/s");
    expect(formatSampleRate(null)).toBe("—");
  });

  it("composes an opaque I/Q snapshot with a VFO readout and only edge ticks", () => {
    const context = {
      setTransform: jest.fn(),
      fillRect: jest.fn(),
      fillText: jest.fn(),
      drawImage: jest.fn(),
      fillStyle: "",
    };
    jest
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(context as any);
    const sourceCanvas = document.createElement("canvas");
    Object.defineProperties(sourceCanvas, {
      width: { value: 800, writable: true },
      height: { value: 600, writable: true },
      clientWidth: { value: 400 },
    });
    const outputCanvas = document.createElement("canvas");
    Object.defineProperties(outputCanvas, {
      width: { value: 300, writable: true },
      height: { value: 150, writable: true },
    });
    const frequencyRange = { min: 1_428_000, max: 1_772_000 };

    const snapshot = composeIqPlaneSnapshotCanvas({
      sourceCanvas,
      frequencyRange,
      centerFrequencyHz: 1_600_000,
      outputCanvas,
      devicePixelRatio: 2,
      theme: {
        background: "#ffffff",
        surface: "#f8fafc",
        border: "#dbe4ef",
        primary: "#00c7ee",
        textPrimary: "#1e293b",
        textSecondary: "#64748b",
      },
    });

    expect(snapshot).not.toBeNull();
    expect(snapshot?.width).toBe(800);
    expect(snapshot?.height).toBe(656);
    expect(context.fillRect).toHaveBeenCalledWith(0, 0, 800, 656);
    expect(context.drawImage).toHaveBeenCalledWith(sourceCanvas, 0, 56);
    expect(context.fillText).toHaveBeenCalledWith("○  1.6MHz", 400, 28);
    expect(context.fillText).toHaveBeenCalledWith("1.428MHz", 16, 28);
    expect(context.fillText).toHaveBeenCalledWith("1.772MHz", 784, 28);
    expect(context.fillText).toHaveBeenCalledTimes(3);
    expect(context).toHaveProperty("font", '16px "JetBrains Mono", monospace');
    expect(context.fillRect).toHaveBeenCalledWith(16, 47, 1, 9);
    expect(context.fillRect).toHaveBeenCalledWith(784, 47, 1, 9);
    expect(context.fillRect).toHaveBeenCalledTimes(3);
    expect(drawVfoAxis).not.toHaveBeenCalled();
  });
});
