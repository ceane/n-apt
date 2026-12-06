import { act, renderHook } from "@testing-library/react";
import { useVfoTuner } from "@n-apt/demodulation/react-flow/nodes/useVfoTuner";

jest.mock("@n-apt/redux", () => ({
  useAppDispatch: () => jest.fn(),
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({
      spectrum: {
        maxVizZoom: 32_768,
        vizZoomLimitMode: "fft-bin",
        fftSize: 32_768,
      },
    }),
}));

it("keeps zoom and pan local when nodes use the same source", () => {
  const tuneHardware = jest.fn();
  const options = {
    frequencyRange: { min: 0, max: 3_200_000 },
    allowNegativeFrequencies: false,
    zoomPanEnabled: true,
    sessionKey: "shared-source",
    tuneHardware,
  };
  const { result } = renderHook(() => ({
    first: useVfoTuner({ ...options, vfoTestId: "first" }),
    second: useVfoTuner({ ...options, vfoTestId: "second" }),
  }));

  act(() => {
    result.current.first.setZoom(4);
    result.current.first.setPanHz(-1_000_000);
  });

  expect(result.current.first.visibleRange).toEqual({
    min: 200_000,
    max: 1_000_000,
  });
  expect(result.current.second.zoom).toBe(1);
  expect(result.current.second.visibleRange).toEqual(options.frequencyRange);
  expect(tuneHardware).not.toHaveBeenCalled();
});

it.each([
  { min: 0, max: 3_200_000, retuned: false, expectedMin: 0, expectedMax: 712_000 },
  { min: 18_000, max: 3_218_000, retuned: false, expectedMin: 18_000, expectedMax: 694_000 },
  { min: 500_000, max: 3_700_000, retuned: true, expectedMin: 0, expectedMax: 712_000 },
])("keeps a typed 356 kHz center with a source floor of $min Hz", (scenario) => {
  const { min, max, retuned, expectedMin, expectedMax } = scenario;
  const tuneHardware = jest.fn();
  const options = {
    allowNegativeFrequencies: false,
    zoomPanEnabled: true,
    sessionKey: "shared-source",
    tuneHardware,
  };
  const { result, rerender } = renderHook(
    ({ frequencyRange }) => ({
      first: useVfoTuner({ ...options, frequencyRange, vfoTestId: "first" }),
      second: useVfoTuner({ ...options, frequencyRange, vfoTestId: "second" }),
    }),
    { initialProps: { frequencyRange: { min, max } } },
  );

  act(() => result.current.first.tuneCenterFrequency(356_000));
  if (retuned) {
    expect(tuneHardware).toHaveBeenCalledWith({ min: 0, max: 3_200_000 });
    rerender({ frequencyRange: { min: 0, max: 3_200_000 } });
    expect(result.current.second.displayCenterFrequencyHz).toBe(1_600_000);
    expect(result.current.second.zoom).toBe(1);
  } else {
    expect(tuneHardware).not.toHaveBeenCalled();
    expect(result.current.second.displayCenterFrequencyHz).toBe((min + max) / 2);
    expect(result.current.second.zoom).toBe(1);
  }

  expect(result.current.first.displayCenterFrequencyHz).toBeCloseTo(356_000);
  expect(result.current.first.visibleRange.min).toBeCloseTo(expectedMin);
  expect(result.current.first.visibleRange.max).toBeCloseTo(expectedMax);
});

describe("VFO drag tuning cadence", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("coalesces continuous retunes and flushes the last position on release", () => {
    const tuneHardware = jest.fn();
    const { result } = renderHook(() => useVfoTuner({
      frequencyRange: { min: 1_000_000, max: 2_000_000 },
      allowNegativeFrequencies: false,
      zoomPanEnabled: true,
      retuneWhenUnzoomed: true,
      sessionKey: "source",
      vfoTestId: "vfo",
      tuneHardware,
    }));
    const currentTarget = {
      getBoundingClientRect: () => ({ width: 100 }),
      setPointerCapture: jest.fn(),
    };
    const event = (clientX: number) => ({ clientX, currentTarget, pointerId: 1, stopPropagation: jest.fn() }) as any;
    act(() => result.current.vfoHandlers.onPointerDown(event(50)));
    act(() => result.current.vfoHandlers.onPointerMove(event(49)));
    act(() => { jest.advanceTimersByTime(50); result.current.vfoHandlers.onPointerMove(event(48)); });
    act(() => { jest.advanceTimersByTime(50); result.current.vfoHandlers.onPointerMove(event(47)); });
    expect(tuneHardware).toHaveBeenCalledTimes(1);
    act(() => result.current.vfoHandlers.onPointerUp(event(47)));
    expect(tuneHardware).toHaveBeenCalledTimes(2);
    expect(tuneHardware).toHaveBeenLastCalledWith({ min: 1_030_000, max: 2_030_000 });
  });
});
