import {
  createWaterfallSourceFeed,
  cropAccretiveWaterfallRow,
} from "@n-apt/demodulation/react-flow/nodes/waterfallSourceBuffer";
import { notifyFrameArrival } from "@n-apt/app/infrastructure/visualization/frameArrivalRuntime";

describe("shared waterfall history", () => {
  it("collects before a node opens and lets nodes read different points in the same timeline", () => {
    const frame = {
      iq_data: new Uint8Array(8192).fill(128),
      sequence: 1,
      timestamp: 1000,
      center_frequency_hz: 356000,
      sample_rate: 200000,
    };
    const ref = { current: frame };
    const source = createWaterfallSourceFeed("timeline-reader-test", ref, "level");
    const stop = source.retainTimeline();
    frame.sequence++;
    frame.timestamp += 100;
    notifyFrameArrival();
    const phase = createWaterfallSourceFeed("timeline-reader-test", ref, "phase");
    const readHistory = jest.fn();
    const readLive = jest.fn();
    const stopHistory = phase.subscribe(readHistory, { endGeneration: 1 });
    const stopLive = source.subscribe(readLive);
    try {
      frame.sequence++;
      frame.timestamp += 400;
      notifyFrameArrival();
      expect(readHistory.mock.calls.map(([, row]) => row.generation)).toEqual([1]);
      expect(readLive.mock.calls.map(([, row]) => row.generation)).toEqual([1, 2, 3]);
      const variance = createWaterfallSourceFeed(
        "timeline-reader-test",
        ref,
        "variance",
      );
      const readAfterCursor = jest.fn();
      const stopCursor = variance.subscribe(readAfterCursor, {
        afterGeneration: 2,
        endGeneration: 3,
      });
      stopCursor();
      expect(readAfterCursor).toHaveBeenCalledWith(
        source.getTimeline().rows[2].varianceDb,
        source.getTimeline().rows[2],
      );
      expect(phase.getTimeline()).toBe(source.getTimeline());
      expect(source.getTimeline().rows.map(({ generation }) => generation)).toEqual([1, 2, 3]);
      expect(source.getTimeline()).toMatchObject({
        startTimeMs: 1000,
        endTimeMs: 1500,
      });
      const { histogram } = source.getTimeline();
      expect(histogram[0]).toBe(1);
      expect(histogram[16]).toBe(0);
      expect(histogram[31]).toBe(1);
      expect(histogram.reduce((sum, count) => sum + count, 0)).toBe(3);
    } finally {
      stopHistory();
      stopLive();
      stop();
    }
  });

  it("retains the frame frequency and detects a retune with unchanged samples", () => {
    const request = jest
      .spyOn(window, "requestAnimationFrame")
      .mockReturnValue(1);
    const cancel = jest
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation(() => {});
    const frame = {
      iq_data: new Uint8Array(8192).fill(128),
      timestamp: 1,
      center_frequency_hz: 356000,
      sample_rate: 200000,
    };
    const frameRef = { current: frame };
    const feed = createWaterfallSourceFeed(
      "accretive-retune-test",
      frameRef,
      "level",
    );
    const phaseFeed = createWaterfallSourceFeed(
      "accretive-retune-test",
      frameRef,
      "phase",
    );
    const centers: Array<number | null> = [];
    const phaseCenters: Array<number | null> = [];
    const unsubscribe = feed.subscribe((_row, metadata) => {
      if (metadata) {
        centers.push(metadata.centerFrequencyHz);
        expect(metadata.sampleRateHz).toBe(200000);
      }
    });
    frame.center_frequency_hz = 357000;
    const unsubscribePhase = phaseFeed.subscribe((_row, metadata) => {
      if (metadata) phaseCenters.push(metadata.centerFrequencyHz);
    });
    feed.getCurrent();
    phaseFeed.getCurrent();
    expect(centers).toEqual([356000]);
    expect(phaseCenters).toEqual([356000]);
    notifyFrameArrival();
    unsubscribe();
    unsubscribePhase();
    request.mockRestore();
    cancel.mockRestore();
    expect(centers).toEqual([356000, 357000]);
    expect(phaseCenters).toEqual(centers);
  });

  it("crops around the panned center", () => {
    expect(
      Array.from(
        cropAccretiveWaterfallRow(
          Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7]),
          2,
          2,
          8,
        ),
      ),
    ).toEqual([4, 5, 6, 7]);
  });

  it("leaves uncovered frequencies empty while a retune is in flight", () => {
    expect(
      Array.from(
        cropAccretiveWaterfallRow(
          Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7]),
          2,
          4,
          8,
        ),
      ),
    ).toEqual([6, 7, -Infinity, -Infinity]);
  });

  it("leaves both edges empty when a frame is narrower than the view", () => {
    expect(
      Array.from(
        cropAccretiveWaterfallRow(Float32Array.from([0, 1, 2, 3]), 0.5, 0, 4),
      ),
    ).toEqual([-Infinity, 0, 2, -Infinity]);
  });
});
