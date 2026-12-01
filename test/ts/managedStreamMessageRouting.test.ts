import { configureStore } from "@reduxjs/toolkit";
import websocketSlice, { updateDeviceState } from "@n-apt/redux/slices/websocketSlice";
import spectrumSlice from "@n-apt/redux/slices/spectrumSlice";
import websocketMiddleware, {
  buildManagedRxOptions,
  getManagedStreamDebugSnapshot,
  isCurrentManagedRxTarget,
  resetWebSocketMiddlewareState,
  resolveManagedRxDeviceOptionUpdates,
  shouldResetManagedRxStartupFrameRequest,
} from "@n-apt/redux/middleware/websocketMiddleware";
import { waitFor } from "@testing-library/react";
import { CenterFrequencyHzSchema, RxCenterFrequencyHzSchema } from "@n-apt/validation/schemas";

type TestSocket = {
  readyState: number;
  close: jest.Mock;
  send: jest.Mock;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
};

const makeSocket = (): TestSocket => ({
  readyState: WebSocket.CONNECTING,
  close: jest.fn(),
  send: jest.fn(),
  onopen: null,
  onclose: null,
  onerror: null,
  onmessage: null,
});

describe("managed stream message routing", () => {
  it("preserves app calibration when a stream reports zero hardware PPM", () => {
    const updates = resolveManagedRxDeviceOptionUpdates({
      sourceId: "rtl-sdr-0",
      options: {
        mode: "rx",
        centerFrequencyHz: 100_000_000,
        sampleRateHz: 3_200_000,
        fftSize: 1024,
        ppm: 0,
        appPpm: 12,
        useAppPpmCorrection: true,
      },
      rootState: {
        spectrum: { ppm: 12, useAppPpmCorrection: true },
        websocket: { sources: [{ id: "rtl-sdr-0", kind: "rtl_sdr", sdr: { settings: {} } }] },
      },
    });
    expect(updates.spectrum.ppm).toBe(12);
  });

  it("still hydrates non-RTL source PPM while app correction is enabled", () => {
    const updates = resolveManagedRxDeviceOptionUpdates({
      sourceId: "mock-apt",
      options: { mode: "rx", centerFrequencyHz: 100_000_000, sampleRateHz: 3_200_000, fftSize: 1024, ppm: 4 },
      rootState: {
        spectrum: { ppm: 12, useAppPpmCorrection: true },
        websocket: { sources: [{ id: "mock-apt", kind: "mock_apt", sdr: { settings: {} } }] },
      },
    });
    expect(updates.spectrum.ppm).toBe(4);
  });

  it("validates center frequency as a safe, nonnegative whole number of hertz", () => {
    expect(CenterFrequencyHzSchema.safeParse(1_618_001).success).toBe(true);
    expect(CenterFrequencyHzSchema.safeParse(1_618_000.5).success).toBe(false);
    expect(CenterFrequencyHzSchema.safeParse(-1).success).toBe(false);
    expect(CenterFrequencyHzSchema.safeParse(Number.MAX_SAFE_INTEGER + 1).success).toBe(false);
    expect(RxCenterFrequencyHzSchema.safeParse(4_294_967_295).success).toBe(true);
    expect(RxCenterFrequencyHzSchema.safeParse(4_294_967_296).success).toBe(false);
    expect(RxCenterFrequencyHzSchema.safeParse(0).success).toBe(false);
  });
  it("rearms the RX startup frame request when its source becomes stale", () => {
    expect(
      shouldResetManagedRxStartupFrameRequest({
        sourceId: "rtl-sdr-1",
        status: "stale",
        startupFrameRequestSourceId: "rtl-sdr-1",
      }),
    ).toBe(true);
  });

  let sockets: TestSocket[];
  let store: ReturnType<typeof configureStore>;

  beforeEach(() => {
    resetWebSocketMiddlewareState();
    sockets = [];
    (global.WebSocket as unknown as jest.Mock).mockImplementation(() => {
      const socket = makeSocket();
      sockets.push(socket);
      return socket;
    });
    store = configureStore({
      reducer: { websocket: websocketSlice, spectrum: spectrumSlice },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware({ serializableCheck: false }).concat(
          websocketMiddleware,
        ),
    });
    store.dispatch({
      type: "websocket/connect",
      payload: {
        url: "ws://localhost/ws",
        aesKey: {} as CryptoKey,
        enabled: true,
      },
    });
    sockets[0].readyState = WebSocket.OPEN;
    sockets[0].onopen?.();
    store.dispatch(
      updateDeviceState({
        activeSourceId: "mock-apt",
        sources: [
          {
            id: "mock-apt",
            name: "Mock APT SDR",
            kind: "mock_apt",
            capability: "rx",
            status: "receiving",
            iq_format: {
              element_type: "u8",
              layout: "interleaved_iq",
              typed_array: "Uint8Array",
            },
            sdr: {
              max_sample_rate: 20_000_000,
              sample_rate_options: [2_400_000, 5_200_000],
              fft_display: { markers: [] },
              settings: {
                center_frequency: 137_100_000,
                sample_rate: 2_400_000,
                fft_size: 1024,
                fft_window: "Rectangular",
                frame_rate: 30,
                gain: 10,
              },
            },
          },
        ],
        sourceStatuses: { "mock-apt": "receiving" },
      } as any),
    );
  });

  it("keeps the resolver-selected RX fallback when Mock Tx is active and selected", () => {
    const rootState = {
      sourceSelection: { selectedSourceId: "mock-tx" },
      websocket: {
        activeSourceId: "mock-tx",
        sources: [
          {
            id: "mock-apt",
            kind: "mock_apt",
            capability: "rx",
            status: "receiving",
            iq_format: { element_type: "u8", layout: "interleaved_iq" },
          },
          {
            id: "mock-tx",
            kind: "mock_tx",
            capability: "tx",
            status: "standby",
          },
        ],
        sourceStatuses: {
          "mock-apt": "receiving",
          "mock-tx": "standby",
        },
      },
    };

    expect(isCurrentManagedRxTarget(rootState, "mock-apt")).toBe(true);
    expect(isCurrentManagedRxTarget(rootState, "mock-tx")).toBe(false);
  });

  afterEach(() => {
    resetWebSocketMiddlewareState();
    jest.clearAllMocks();
  });

  const openManagedRxStream = async (): Promise<TestSocket> => {
    await waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2));
    const streamSocket = sockets[1];
    streamSocket.readyState = WebSocket.OPEN;
    streamSocket.onopen?.();
    let subscribe: any;
    await waitFor(() => {
      const serialized = streamSocket.send.mock.calls
        .map(([message]) => message as string)
        .find((message) => message.includes('"type":"stream_subscribe"'));
      expect(serialized).toBeDefined();
      subscribe = JSON.parse(serialized!);
    });
    expect(streamSocket.onmessage).toEqual(expect.any(Function));
    streamSocket.onmessage?.({
      data: JSON.stringify({
        type: "stream_subscribed",
        subscriptionId: subscribe.subscriptionId,
        sourceId: "mock-apt",
        mode: "rx",
        streamEpoch: 1,
        optionsRevision: 1,
        state: "ready",
        deliveryPolicy: "latest",
        streamId: "session-test--mock-apt--rx",
        streamPath: "/ws/streams/session-test--mock-apt--rx",
        streamUrl: "/ws/streams/session-test--mock-apt--rx",
        effectiveOptions: subscribe.options,
      }),
    } as MessageEvent);
    await waitFor(() =>
      expect(getManagedStreamDebugSnapshot().rx.streamEpoch).toBe(1),
    );
    streamSocket.send.mockClear();
    sockets[0].send.mockClear();
    return streamSocket;
  };

  const openManagedTxStream = async (): Promise<TestSocket> => {
    await waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2));
    const streamSocket = sockets[sockets.length - 1]!;
    streamSocket.readyState = WebSocket.OPEN;
    streamSocket.onopen?.();
    let subscribe: any;
    await waitFor(() => {
      const serialized = streamSocket.send.mock.calls
        .map(([message]) => message as string)
        .find((message) => message.includes('"type":"stream_subscribe"'));
      expect(serialized).toBeDefined();
      subscribe = JSON.parse(serialized!);
      expect(subscribe.stream.mode).toBe("tx");
    });
    streamSocket.onmessage?.({
      data: JSON.stringify({
        type: "stream_subscribed",
        subscriptionId: subscribe.subscriptionId,
        sourceId: "mock-tx",
        mode: "tx",
        streamEpoch: 1,
        optionsRevision: 1,
        state: "ready",
        deliveryPolicy: "latest",
        streamId: "session-test--mock-tx--tx",
        streamPath: "/ws/streams/session-test--mock-tx--tx",
        streamUrl: "/ws/streams/session-test--mock-tx--tx",
        effectiveOptions: subscribe.options,
      }),
    } as MessageEvent);
    await waitFor(() =>
      expect(getManagedStreamDebugSnapshot().tx.streamEpoch).toBe(1),
    );
    streamSocket.send.mockClear();
    return streamSocket;
  };


  it("builds initial RTL-SDR options at Channel A's displayed center", () => {
    const rtlSource = {
      id: "rtl-sdr-0",
      name: "RTL-SDR",
      kind: "rtl_sdr",
      capability: "rx",
      status: "receiving",
      iq_format: {
        element_type: "u8",
        layout: "interleaved_iq",
        typed_array: "Uint8Array",
      },
      sdr: {
        max_sample_rate: 3_200_000,
        sample_rate_options: [3_200_000],
        fft_display: { markers: [] },
        settings: {
          center_frequency: 1_600_000,
          sample_rate: 3_200_000,
          fft_size: 1024,
          fft_window: "Rectangular",
          frame_rate: 30,
          gain: 46.9,
        },
      },
    };
    const state = {
      spectrum: {
        frequencyRange: { min: 18_000, max: 3_218_000 },
        sampleRateHz: 3_200_000,
        fftSize: 1024,
        fftFrameRate: 30,
        ppm: 1,
        useAppPpmCorrection: true,
        activeSignalArea: "A",
        vizZoom: 1,
        vizPanOffset: 0,
      },
      settings: { mirrorIqBasebandBelowZero: false },
    };
    const options = buildManagedRxOptions(state, rtlSource as any);
    const zeroCenterOptions = buildManagedRxOptions(
      state,
      {
        ...rtlSource,
        sdr: {
          ...rtlSource.sdr,
          settings: { ...rtlSource.sdr.settings, center_frequency: 0 },
        },
      } as any,
    );

    for (const initialOptions of [options, zeroCenterOptions]) {
      expect(initialOptions).toEqual(
        expect.objectContaining({
          centerFrequencyHz: 1_618_000,
          sampleRateHz: 3_200_000,
          fftSize: 1024,
          ppm: 0,
          appPpm: 1,
          useAppPpmCorrection: true,
        }),
      );
    }

    const scrolledOptions = buildManagedRxOptions(
      {
        ...state,
        spectrum: { ...state.spectrum, vizZoom: 4, vizPanOffset: 400_000 },
      },
      rtlSource as any,
    );
    expect(scrolledOptions.centerFrequencyHz).toBe(2_018_000);

    const mirrorOffClampedOptions = buildManagedRxOptions(
      {
        ...state,
        spectrum: { ...state.spectrum, vizZoom: 4, vizPanOffset: -2_000_000 },
      },
      rtlSource as any,
    );
    expect(mirrorOffClampedOptions.centerFrequencyHz).toBe(418_000);

    const mirroredNegativeOptions = buildManagedRxOptions(
      {
        ...state,
        spectrum: { ...state.spectrum, vizZoom: 4, vizPanOffset: -2_000_000 },
        settings: { mirrorIqBasebandBelowZero: true },
      },
      rtlSource as any,
    );
    expect(mirroredNegativeOptions.centerFrequencyHz).toBe(382_000);
  });

  it("sends whole hertz when the displayed center is fractional", () => {
    const source = {
      id: "rtl-sdr-1",
      kind: "rtl_sdr",
      capability: "rx",
      sdr: { settings: { sample_rate: 3_200_000, fft_size: 2048 } },
    } as any;
    const options = buildManagedRxOptions({
      spectrum: { frequencyRange: { min: 18_000, max: 3_218_001 }, vizZoom: 1 },
      settings: {},
    }, source);
    expect(options.centerFrequencyHz).toBe(1_618_001);
  });

  it("sends RX option changes on the managed stream socket", async () => {
    const streamSocket = await openManagedRxStream();

    store.dispatch({
      type: "websocket/updateRxStreamOptions",
      payload: {
        options: {
          centerFrequencyHz: 137_500_000,
          sampleRateHz: 3_200_000,
          fftSize: 4096,
        },
        publishMode: "immediate",
      },
    });

    await waitFor(() =>
      expect(streamSocket.send).toHaveBeenCalledWith(
        expect.stringContaining('"type":"stream_update_options"'),
      ),
    );
    expect(sockets[0].send).not.toHaveBeenCalledWith(
      expect.stringContaining('"type":"settings"'),
    );
    expect(sockets[0].send).not.toHaveBeenCalledWith(
      expect.stringContaining('"type":"frequency_range"'),
    );
  });

  it("releases a pending half-duplex Rx subscription before opening its Tx preview", async () => {
    resetWebSocketMiddlewareState();
    sockets = [];
    store = configureStore({
      reducer: {
        websocket: websocketSlice,
        spectrum: spectrumSlice,
        sourceRouting: (state = { bindings: { "tx-suite:tx": "hackrf-1" } }) =>
          state,
        sourceSelection: (state = { selectedSourceId: "hackrf-1" }) => state,
      },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware({ serializableCheck: false }).concat(websocketMiddleware),
    }) as any;
    store.dispatch({
      type: "websocket/connect",
      payload: { url: "ws://localhost/ws", aesKey: {} as CryptoKey, enabled: true },
    });
    sockets[0].readyState = WebSocket.OPEN;
    sockets[0].onopen?.();
    const source = {
      id: "hackrf-1",
      kind: "hackrf_one",
      name: "HackRF One",
      capability: "tx_rx",
      duplex_mode: "half_duplex",
      status: "receiving",
      iq_format: { element_type: "u8", layout: "interleaved_iq", typed_array: "Uint8Array" },
    };
    store.dispatch(updateDeviceState({
      activeSourceId: source.id,
      sources: [source],
      sourceStatuses: { [source.id]: "receiving" },
    } as any));
    const streamSocket = sockets[1];
    streamSocket.readyState = WebSocket.OPEN;
    streamSocket.onopen?.();
    store.dispatch({ type: "txSuite/requestPreview" });

    let txSubscribe: any;
    await waitFor(() => {
      const messages = streamSocket.send.mock.calls.map(([message]) =>
        JSON.parse(message as string),
      );
      const rxClose = messages.findIndex(
        (message) => message.type === "stream_unsubscribe" && message.stream.mode === "rx",
      );
      const txOpen = messages.findIndex(
        (message) => message.type === "stream_subscribe" && message.stream.mode === "tx",
      );
      expect(rxClose).toBeGreaterThanOrEqual(0);
      expect(txOpen).toBeGreaterThan(rxClose);
      txSubscribe = messages[txOpen];
    });

    streamSocket.onmessage?.({
      data: JSON.stringify({
        type: "stream_subscribed",
        subscriptionId: txSubscribe.subscriptionId,
        sourceId: "hackrf-1",
        mode: "tx",
        streamEpoch: 1,
        optionsRevision: 1,
        state: "ready",
        deliveryPolicy: "latest",
        effectiveOptions: txSubscribe.options,
      }),
    } as MessageEvent);

    await waitFor(() => {
      const messages = streamSocket.send.mock.calls.map(([message]) =>
        JSON.parse(message as string),
      );
      expect(messages.some(
        (message) => message.type === "stream_request_frame" && message.stream.mode === "tx",
      )).toBe(true);
    });
  });

  it("requests a paused frame with the managed subscriber identity", async () => {
    const streamSocket = await openManagedRxStream();

    store.dispatch({
      type: "websocket/requestManagedStreamFrame",
      payload: {
        sourceId: "mock-apt",
        mode: "rx",
        options: {},
      },
    });

    await waitFor(() =>
      expect(streamSocket.send).toHaveBeenCalledWith(
        expect.stringContaining('"type":"stream_request_frame"'),
      ),
    );
    expect(sockets[0].send).not.toHaveBeenCalledWith(
      expect.stringContaining('"type":"request_next_frame"'),
    );
  });

  it("waits for Mock Tx preview options before requesting the frame", async () => {
    store.dispatch(
      updateDeviceState({
        activeSourceId: "mock-tx",
        sources: [
          {
            id: "mock-tx",
            name: "Mock Tx SDR",
            kind: "mock_tx",
            capability: "tx",
            status: "standby",
            iq_format: {
              element_type: "u8",
              layout: "interleaved_iq",
              typed_array: "Uint8Array",
            },
          },
        ],
        sourceStatuses: { "mock-tx": "standby" },
      } as any),
    );
    const streamSocket = await openManagedTxStream();

    const options = {
      centerFrequencyHz: 138_000_000,
      sampleRateHz: 2_400_000,
      bandwidthHz: 2_400_000,
      viewCenterHz: 138_000_000,
      viewSampleRateHz: 3_200_000,
      signal: "wifi",
      powerDbm: -18,
      ifftSize: 1024,
    };
    store.dispatch({
      type: "websocket/requestManagedStreamFrame",
      payload: {
        sourceId: "mock-tx",
        mode: "tx",
        options,
      },
    });

    let updateOptions: unknown;
    await waitFor(() => {
      const serialized = streamSocket.send.mock.calls
        .map(([message]) => message as string)
        .find((message) => message.includes('"type":"stream_update_options"'));
      expect(serialized).toBeDefined();
      updateOptions = (JSON.parse(serialized!) as { options: unknown }).options;
    });
    expect(streamSocket.send).not.toHaveBeenCalledWith(
      expect.stringContaining('"type":"stream_request_frame"'),
    );

    streamSocket.onmessage?.({
      data: JSON.stringify({
        type: "stream_options_applied",
        sourceId: "mock-tx",
        mode: "tx",
        streamEpoch: 1,
        optionsRevision: 2,
        options: updateOptions,
      }),
    } as MessageEvent);

    await waitFor(() =>
      expect(streamSocket.send).toHaveBeenCalledWith(
        expect.stringContaining('"type":"stream_request_frame"'),
      ),
    );
    const updateCall = streamSocket.send.mock.calls.findIndex(([message]) =>
      (message as string).includes('"type":"stream_update_options"'),
    );
    const requestCall = streamSocket.send.mock.calls.findIndex(([message]) =>
      (message as string).includes('"type":"stream_request_frame"'),
    );
    expect(requestCall).toBeGreaterThan(updateCall);
  });

  it("waits for settled viewport options before requesting the paused frame", async () => {
    const streamSocket = await openManagedRxStream();

    store.dispatch({
      type: "websocket/updateRxStreamOptions",
      payload: {
        options: { centerFrequencyHz: 137_400_000 },
        publishMode: "immediate",
      },
    });

    let firstUpdate: any;
    await waitFor(() => {
      const serialized = streamSocket.send.mock.calls
        .map(([message]) => message as string)
        .find((message) => message.includes('"type":"stream_update_options"'));
      expect(serialized).toBeDefined();
      firstUpdate = JSON.parse(serialized!);
    });

    store.dispatch({
      type: "websocket/requestManagedStreamFrame",
      payload: {
        sourceId: "mock-apt",
        mode: "rx",
        options: {
          centerFrequencyHz: 137_500_000,
          sampleRateHz: 2_400_000,
          fftSize: 4096,
          minFrequencyHz: 136_300_000,
          maxFrequencyHz: 138_700_000,
        },
      },
    });

    expect(streamSocket.send).not.toHaveBeenCalledWith(
      expect.stringContaining('"type":"stream_request_frame"'),
    );

    streamSocket.onmessage?.({
      data: JSON.stringify({
        type: "stream_options_applied",
        sourceId: "mock-apt",
        mode: "rx",
        streamEpoch: 2,
        optionsRevision: 2,
        options: firstUpdate.options,
      }),
    } as MessageEvent);

    let settledUpdate: any;
    await waitFor(() => {
      const updates = streamSocket.send.mock.calls
        .map(([message]) => message as string)
        .filter((message) => message.includes('"type":"stream_update_options"'));
      expect(updates).toHaveLength(2);
      settledUpdate = JSON.parse(updates[1]!);
    });
    expect(settledUpdate.options).toMatchObject({
      centerFrequencyHz: 137_500_000,
      minFrequencyHz: 136_300_000,
      maxFrequencyHz: 138_700_000,
    });

    expect(streamSocket.send).not.toHaveBeenCalledWith(
      expect.stringContaining('"type":"stream_request_frame"'),
    );

    streamSocket.onmessage?.({
      data: JSON.stringify({
        type: "stream_options_applied",
        sourceId: "mock-apt",
        mode: "rx",
        streamEpoch: 3,
        optionsRevision: 3,
        options: settledUpdate.options,
      }),
    } as MessageEvent);

    await waitFor(() =>
      expect(streamSocket.send).toHaveBeenCalledWith(
        expect.stringContaining('"type":"stream_request_frame"'),
      ),
    );
    const updateCalls = streamSocket.send.mock.calls
      .map(([message], index) =>
        (message as string).includes('"type":"stream_update_options"')
          ? index
          : -1,
      )
      .filter((index) => index >= 0);
    const requestCall = streamSocket.send.mock.calls.findIndex(([message]) =>
      (message as string).includes('"type":"stream_request_frame"'),
    );
    expect(updateCalls).toHaveLength(2);
    expect(requestCall).toBeGreaterThan(updateCalls[1]!);
  });

  it("drops legacy control-socket option and one-shot messages", () => {
    store.dispatch({
      type: "websocket/sendMessage",
      payload: { type: "settings", data: { fftSize: 4096 } },
    });
    store.dispatch({
      type: "websocket/sendMessage",
      payload: {
        type: "frequency_range",
        data: { min_hz: 136_000_000, max_hz: 139_000_000 },
      },
    });
    store.dispatch({
      type: "websocket/sendMessage",
      payload: { type: "request_next_frame", data: { source_id: "mock-apt" } },
    });

    expect(sockets[0].send).not.toHaveBeenCalledWith(
      expect.stringContaining('"type":"settings"'),
    );
    expect(sockets[0].send).not.toHaveBeenCalledWith(
      expect.stringContaining('"type":"frequency_range"'),
    );
    expect(sockets[0].send).not.toHaveBeenCalledWith(
      expect.stringContaining('"type":"request_next_frame"'),
    );
    expect((store.getState() as any).websocket.queuedMessages).toEqual([]);
  });
});
