import {
  createMultiplexedStreamTransport,
  makeFrame,
} from "@n-apt/app/infrastructure/streams/multiplexedStreamTransport";
import type { StreamKey } from "@n-apt/app/infrastructure/streams/sourceModeStreamManager";
import { decryptPayloadBytes, decryptBinaryPayload } from "@n-apt/crypto/webcrypto";
import { browserPipelineMetrics } from "@n-apt/app/infrastructure/performance/pipelineMetrics";

jest.mock("@n-apt/crypto/webcrypto", () => ({
  decryptPayloadBytes: jest.fn(),
  decryptBinaryPayload: jest.fn(),
}));

describe("multiplexed stream transport", () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it("sends an early Mock Tx preview request after subscribing on open", () => {
    const socket = {
      readyState: WebSocket.CONNECTING as number,
      send: jest.fn(),
      close: jest.fn(),
      onopen: null as (() => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
    };
    const transport = createMultiplexedStreamTransport({
      url: "ws://localhost/ws",
      aesKey: {} as CryptoKey,
      webSocketFactory: () => socket as unknown as WebSocket,
    });
    const stream: StreamKey = { sourceId: "mock-tx", mode: "tx" };
    const subscription = transport.transportFactory(stream, () => undefined);
    const scope = "subscriber" as const;
    const subscriptionId = "mock-tx-preview";
    subscription.send({
      type: "stream_subscribe",
      scope,
      subscriptionId,
      stream,
      options: {
        mode: "tx",
        centerFrequencyHz: 137_100_000,
        sampleRateHz: 3_200_000,
        bandwidthHz: 1_000_000,
        signal: "wifi",
        powerDbm: -18,
        ifftSize: 1024,
      },
    });
    subscription.send({ type: "stream_request_frame", scope, subscriptionId, stream });

    expect(socket.send).not.toHaveBeenCalled();
    socket.readyState = WebSocket.OPEN;
    socket.onopen?.();
    expect(socket.send.mock.calls.map(([message]) => JSON.parse(message).type))
      .toEqual(["stream_subscribe"]);

    socket.onmessage?.({
      data: JSON.stringify({
        type: "stream_subscribed",
        sourceId: stream.sourceId,
        mode: stream.mode,
        streamEpoch: 1,
        optionsRevision: 1,
        state: "ready",
        effectiveOptions: {
          mode: "tx",
          centerFrequencyHz: 137_100_000,
          sampleRateHz: 3_200_000,
        },
      }),
    } as MessageEvent);
    expect(socket.send.mock.calls.map(([message]) => JSON.parse(message).type))
      .toEqual(["stream_subscribe", "stream_request_frame"]);
    transport.dispose();
  });

  it("folds an options change into the initial subscribe while connecting", () => {
    const socket = {
      readyState: WebSocket.CONNECTING as number,
      send: jest.fn(),
      close: jest.fn(),
      onopen: null as (() => void) | null,
    };
    const transport = createMultiplexedStreamTransport({
      url: "ws://localhost/ws",
      aesKey: {} as CryptoKey,
      webSocketFactory: () => socket as unknown as WebSocket,
    });
    const stream: StreamKey = { sourceId: "mock-tx", mode: "tx" };
    const subscription = transport.transportFactory(stream, () => undefined);
    const options = {
      mode: "tx" as const,
      centerFrequencyHz: 137_100_000,
      sampleRateHz: 3_200_000,
      bandwidthHz: 1_000_000,
      signal: "wifi",
      powerDbm: -18,
      ifftSize: 1024,
    };
    const updatedOptions = { ...options, centerFrequencyHz: 141_100_000 };
    const command = {
      scope: "subscriber" as const,
      subscriptionId: "mock-tx-preview",
      stream,
    };

    subscription.send({ type: "stream_subscribe", ...command, options });
    subscription.send({
      type: "stream_update_options",
      ...command,
      scope: "device",
      options: updatedOptions,
    });

    expect(socket.send).not.toHaveBeenCalled();
    socket.readyState = WebSocket.OPEN;
    socket.onopen?.();
    const messages = socket.send.mock.calls.map(([message]) =>
      JSON.parse(message),
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: "stream_subscribe",
      options: updatedOptions,
    });
    transport.dispose();
  });

  it("updates an open but unacknowledged subscription without resubscribing", () => {
    const socket = {
      readyState: WebSocket.CONNECTING as number,
      send: jest.fn(),
      close: jest.fn(),
      onopen: null as (() => void) | null,
    };
    const transport = createMultiplexedStreamTransport({
      url: "ws://localhost/ws",
      aesKey: {} as CryptoKey,
      webSocketFactory: () => socket as unknown as WebSocket,
    });
    const stream: StreamKey = { sourceId: "mock-tx", mode: "tx" };
    const subscription = transport.transportFactory(stream, () => undefined);
    const options = {
      mode: "tx" as const,
      centerFrequencyHz: 137_100_000,
      sampleRateHz: 3_200_000,
      bandwidthHz: 1_000_000,
      signal: "wifi",
      powerDbm: -18,
      ifftSize: 1024,
    };
    const updatedOptions = { ...options, centerFrequencyHz: 141_100_000 };
    const command = {
      scope: "subscriber" as const,
      subscriptionId: "mock-tx-preview",
      stream,
    };

    subscription.send({ type: "stream_subscribe", ...command, options });
    socket.readyState = WebSocket.OPEN;
    socket.onopen?.();
    subscription.send({
      type: "stream_update_options",
      ...command,
      scope: "device",
      options: updatedOptions,
    });

    const messages = socket.send.mock.calls.map(([message]) =>
      JSON.parse(message),
    );
    expect(messages.map((message) => message.type)).toEqual([
      "stream_subscribe",
      "stream_update_options",
    ]);
    expect(messages[1]).toMatchObject({ options: updatedOptions });
    transport.dispose();
  });

  it("sends a paused startup frame request after the socket opens", () => {
    const socket = {
      readyState: WebSocket.CONNECTING as number,
      send: jest.fn(),
      close: jest.fn(),
      onopen: null as (() => void) | null,
    };
    const transport = createMultiplexedStreamTransport({
      url: "ws://localhost/ws",
      aesKey: {} as CryptoKey,
      webSocketFactory: () => socket as unknown as WebSocket,
    });
    const stream = { sourceId: "rtl-sdr-v4", mode: "rx" } as const;
    const connection = transport.transportFactory(stream, () => undefined);
    const subscriber = { scope: "subscriber", subscriptionId: "rtl", stream } as const;
    connection.send({
      ...subscriber,
      type: "stream_subscribe",
      options: { mode: "rx", centerFrequencyHz: 27_235_000, sampleRateHz: 3_200_000, fftSize: 2048 },
    });
    connection.send({ ...subscriber, type: "stream_set_paused", paused: true });
    connection.send({ ...subscriber, type: "stream_request_frame" });

    expect(socket.send).not.toHaveBeenCalled();
    socket.readyState = WebSocket.OPEN;
    socket.onopen?.();
    expect(socket.send.mock.calls.map(([value]) => JSON.parse(value).type)).toEqual([
      "stream_subscribe",
      "stream_set_paused",
      "stream_request_frame",
    ]);
    transport.dispose();
  });

  it("preserves the applied options revision on the raw frame", async () => {
    (decryptPayloadBytes as jest.Mock).mockResolvedValueOnce(Uint8Array.from([1, 2]));
    const options = { mode: "rx", centerFrequencyHz: 1_610_000, sampleRateHz: 3_200_000, fftSize: 4096, fftWindow: "hann", frameRate: 25 };
    const event = await makeFrame({ sourceId: "rtl-1", mode: "rx", streamEpoch: 9, optionsRevision: 7, sequence: 0,
      timestamp: 123, centerFrequencyHz: options.centerFrequencyHz, sampleRateHz: options.sampleRateHz, options, iqData: "encoded" }, {} as CryptoKey);
    expect(event.type).toBe("stream_frame");
    if (event.type !== "stream_frame") throw new Error("expected frame");
    expect(event.optionsRevision).toBe(7);
    expect(event.frame).toMatchObject({ options_revision: 7, stream_epoch: 9, sequence: 0 });
  });

  it("decrypts the raw spectrum sibling and maps its correction model", async () => {
    const correctedIq = Uint8Array.from([1, 2, 3, 4]);
    const rawSpectrumIq = Uint8Array.from([5, 6, 7, 8, 9, 10]);
    (decryptPayloadBytes as jest.Mock)
      .mockResolvedValueOnce(correctedIq)
      .mockResolvedValueOnce(rawSpectrumIq);

    const event = await makeFrame(
      {
        sourceId: "rtl-sdr-v4",
        mode: "rx",
        streamEpoch: 3,
        sequence: 4,
        optionsRevision: 5,
        timestamp: 6,
        centerFrequencyHz: 1_618_000,
        sampleRateHz: 3_200_000,
        iqData: "corrected",
        spectrumIqData: "raw-spectrum",
        spectrumPpmCorrection: {
          correctionHz: 41.2,
          inputPerOutput: 1.000_001,
          sourceOffset: 0.25,
        },
      },
      {} as CryptoKey,
    );

    expect(event.type).toBe("stream_frame");
    if (event.type !== "stream_frame") throw new Error("expected frame");
    expect(event.frame.iq_data).toBe(correctedIq);
    expect(event.frame.spectrum_iq_data).toBe(rawSpectrumIq);
    expect(event.frame.spectrum_ppm_correction).toEqual({
      correction_hz: 41.2,
      input_per_output: 1.000_001,
      source_offset: 0.25,
    });
  });

  it.each([
    ["source identity", { sourceId: "" }],
    ["stream epoch", { streamEpoch: undefined }],
    ["sequence", { sequence: undefined }],
    ["safe stream epoch", { streamEpoch: -1 }],
    ["safe sequence", { sequence: 1.5 }],
  ])("rejects a live frame without valid %s metadata", async (_name, override) => {
    const message = {
      sourceId: "rtl-1",
      mode: "rx",
      streamEpoch: 9,
      sequence: 1,
      optionsRevision: 1,
      timestamp: 1,
      iqData: "encoded",
      ...override,
    };

    await expect(makeFrame(message, {} as CryptoKey)).rejects.toThrow(
      /source identity|stream epoch|sequence/i,
    );
    expect(decryptPayloadBytes).not.toHaveBeenCalled();
  });

  it("carries held acquisition freshness through the multiplexed frame", async () => {
    (decryptPayloadBytes as jest.Mock).mockResolvedValueOnce(Uint8Array.from([1, 2]));
    const event = await makeFrame({ sourceId: "rtl-1", mode: "rx", streamEpoch: 9, optionsRevision: 7, sequence: 1,
      timestamp: 124, centerFrequencyHz: 1_610_000, sampleRateHz: 3_200_000, isFresh: false, iqData: "encoded" }, {} as CryptoKey);

    expect(event.type).toBe("stream_frame");
    if (event.type !== "stream_frame") throw new Error("expected frame");
    expect(event.frame).toMatchObject({ frame_status: "receiving", is_fresh: false });
  });

  it("decodes binary IQ and authenticates its metadata as additional data", async () => {
    const events: any[] = [];
    const socket: any = { readyState: WebSocket.OPEN, send: jest.fn(), close: jest.fn() };
    const transport = createMultiplexedStreamTransport({ url: "ws://localhost/ws", aesKey: {} as CryptoKey,
      webSocketFactory: () => socket });
    transport.transportFactory({ sourceId: "source-a", mode: "rx" }, event => events.push(event));
    const metadata = new TextEncoder().encode(JSON.stringify({ type: "stream_frame", sourceId: "source-a", mode: "rx",
      streamEpoch: 1, optionsRevision: 1, sequence: 1, sampleRateHz: 3200000 }));
    const bytes = new Uint8Array(8 + metadata.length + 30);
    bytes.set([78, 65, 80, 83]);
    new DataView(bytes.buffer).setUint32(4, metadata.length, true);
    bytes.set(metadata, 8);
    (decryptBinaryPayload as jest.Mock).mockResolvedValueOnce(Uint8Array.from([128, 129]));
    socket.onmessage({ data: bytes.buffer });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(decryptBinaryPayload).toHaveBeenCalledWith(expect.anything(), bytes.subarray(8 + metadata.length), bytes.buffer.slice(0, 8 + metadata.length));
    expect(events.find(event => event.type === "stream_frame")?.iqData).toEqual(Uint8Array.from([128, 129]));
    transport.dispose();
  });

  it("uses one socket for independent source/mode subscriptions", () => {
    const sockets: Array<{
      readyState: number;
      send: jest.Mock;
      close: jest.Mock;
      onopen: (() => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      onmessage: ((event: MessageEvent) => void) | null;
    }> = [];
    const webSocketFactory = jest.fn(() => {
      const socket = {
        readyState: WebSocket.OPEN,
        send: jest.fn(),
        close: jest.fn(),
        onopen: null,
        onclose: null,
        onerror: null,
        onmessage: null,
      };
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    const transport = createMultiplexedStreamTransport({
      url: "ws://localhost/ws?token=test",
      aesKey: {} as CryptoKey,
      webSocketFactory: webSocketFactory as unknown as (
        url: string,
      ) => WebSocket,
    });
    const keyA: StreamKey = { sourceId: "source-a", mode: "rx" };
    const keyB: StreamKey = { sourceId: "source-b", mode: "rx" };
    const first = transport.transportFactory(keyA, () => undefined);
    const second = transport.transportFactory(keyB, () => undefined);

    first.send({
      type: "stream_subscribe",
      scope: "subscriber",
      subscriptionId: "a",
      stream: keyA,
      options: {
        mode: "rx",
        centerFrequencyHz: 1,
        sampleRateHz: 2,
        fftSize: 4,
      },
    });
    second.send({
      type: "stream_subscribe",
      scope: "subscriber",
      subscriptionId: "b",
      stream: keyB,
      options: {
        mode: "rx",
        centerFrequencyHz: 3,
        sampleRateHz: 4,
        fftSize: 8,
      },
    });

    expect(webSocketFactory).toHaveBeenCalledTimes(1);
    expect(sockets[0].send).toHaveBeenCalledTimes(2);
    first.close();
    expect(sockets[0].close).not.toHaveBeenCalled();
    transport.dispose();
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
  });

  it("waits for the server subscription acknowledgement before reporting ready", () => {
    const socket = {
      readyState: WebSocket.OPEN,
      send: jest.fn(),
      close: jest.fn(),
      onopen: null as (() => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
    };
    const events: any[] = [];
    const transport = createMultiplexedStreamTransport({
      url: "ws://localhost/ws?token=test",
      aesKey: {} as CryptoKey,
      webSocketFactory: jest.fn(() => socket as unknown as WebSocket) as unknown as (
        url: string,
      ) => WebSocket,
    });
    const key: StreamKey = { sourceId: "mock-tx", mode: "tx" };
    const stream = transport.transportFactory(key, (event) => events.push(event));
    stream.send({
      type: "stream_subscribe",
      scope: "subscriber",
      subscriptionId: "mock-tx-subscription",
      stream: key,
      options: {
        mode: "tx",
        centerFrequencyHz: 137_100_000,
        sampleRateHz: 2_400_000,
        bandwidthHz: 2_000_000,
        ifftSize: 2048,
        signal: "wifi",
        powerDbm: -18,
      },
    });

    socket.onopen?.();

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "stream_state",
        sourceId: "mock-tx",
        mode: "tx",
        streamEpoch: 0,
        state: "opening",
      }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({
        type: "stream_opened",
        streamEpoch: 0,
        state: "ready",
      }),
    );

    socket.onmessage?.({
      data: JSON.stringify({
        type: "stream_subscribed",
        sourceId: "mock-tx",
        mode: "tx",
        streamEpoch: 7,
        optionsRevision: 1,
        state: "ready",
        effectiveOptions: {
          mode: "tx",
          centerFrequencyHz: 137_100_000,
          sampleRateHz: 2_400_000,
          bandwidthHz: 2_000_000,
          ifftSize: 2048,
          signal: "wifi",
          powerDbm: -18,
        },
      }),
    } as MessageEvent);

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "stream_opened",
        sourceId: "mock-tx",
        mode: "tx",
        streamEpoch: 7,
        state: "ready",
      }),
    );
    transport.dispose();
  });

  it("accepts a new stream revision after reconnect and ignores old decryptions", async () => {
    jest.useFakeTimers();
    const sockets: any[] = [];
    const events: any[] = [];
    let finishOld!: (bytes: Uint8Array) => void;
    (decryptPayloadBytes as jest.Mock)
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockResolvedValue(Uint8Array.from([3, 4]));
    const transport = createMultiplexedStreamTransport({
      url: "ws://localhost/ws", aesKey: {} as CryptoKey, reconnectDelayMs: 10,
      webSocketFactory: () => {
        const socket = { readyState: WebSocket.OPEN, send: jest.fn(), close: jest.fn() };
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    transport.transportFactory({ sourceId: "source-a", mode: "rx" }, event => events.push(event));
    const receive = (socket: any, message: any) => socket.onmessage({ data: JSON.stringify({ sourceId: "source-a", mode: "rx", ...message }) });
    receive(sockets[0], { type: "stream_subscribed", streamEpoch: 1, optionsRevision: 5, deliveryPolicy: "latest" });
    receive(sockets[0], { type: "stream_frame", streamEpoch: 1, optionsRevision: 5, sequence: 1, iqData: "old" });
    sockets[0].onclose();
    jest.advanceTimersByTime(10);
    sockets[1].onopen();
    receive(sockets[1], { type: "stream_subscribed", streamEpoch: 2, optionsRevision: 1, deliveryPolicy: "latest" });
    receive(sockets[1], { type: "stream_frame", streamEpoch: 2, optionsRevision: 1, sequence: 1, iqData: "new" });
    finishOld(Uint8Array.from([1, 2]));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(events.filter(event => event.type === "stream_frame").map(event => event.streamEpoch)).toEqual([2]);
    transport.dispose();
    jest.useRealTimers();
  });

  it("restores desired subscriptions after reconnect", () => {
    jest.useFakeTimers();
    try {
      const sockets: any[] = [];
      const webSocketFactory = jest.fn(() => {
        const socket = {
          readyState: WebSocket.OPEN,
          send: jest.fn(),
          close: jest.fn(),
          onopen: null,
          onclose: null,
          onerror: null,
          onmessage: null,
        };
        sockets.push(socket);
        return socket;
      });
      const transport = createMultiplexedStreamTransport({
        url: "ws://localhost/ws?token=test",
        aesKey: {} as CryptoKey,
        reconnectDelayMs: 10,
        webSocketFactory: webSocketFactory as unknown as (
          url: string,
        ) => WebSocket,
      });
      const key: StreamKey = { sourceId: "source-a", mode: "rx" };
      const stream = transport.transportFactory(key, () => undefined);
      stream.send({
        type: "stream_subscribe",
        scope: "subscriber",
        subscriptionId: "a",
        stream: key,
        options: {
          mode: "rx",
          centerFrequencyHz: 1,
          sampleRateHz: 2,
          fftSize: 4,
        },
      });
      sockets[0].onclose();
      jest.advanceTimersByTime(10);
      expect(webSocketFactory).toHaveBeenCalledTimes(2);
      sockets[1].onopen();
      expect(sockets[1].send).toHaveBeenCalledWith(
        expect.stringContaining('"subscriptionId":"a"'),
      );
      transport.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  it("restores the unanimous RX pause contract after reconnect", () => {
    jest.useFakeTimers();
    try {
    const sockets: any[] = [];
    const webSocketFactory = jest.fn(() => {
      const socket = {
        readyState: WebSocket.OPEN,
        send: jest.fn(),
        close: jest.fn(),
        onopen: null,
        onclose: null,
        onerror: null,
        onmessage: null,
      };
      sockets.push(socket);
      return socket;
    });
    const transport = createMultiplexedStreamTransport({
      url: "ws://localhost/ws?token=test",
      aesKey: {} as CryptoKey,
      webSocketFactory: webSocketFactory as unknown as (
        url: string,
      ) => WebSocket,
    });
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    const stream = transport.transportFactory(key, () => undefined);

    stream.send({
      type: "stream_subscribe",
      scope: "subscriber",
      subscriptionId: "a",
      stream: key,
      options: {
        mode: "rx",
        centerFrequencyHz: 1,
        sampleRateHz: 2,
        fftSize: 4,
      },
    });
    stream.send({
      type: "stream_set_paused",
      scope: "subscriber",
      subscriptionId: "a",
      stream: key,
      paused: true,
    });

    sockets[0].onclose();
    jest.advanceTimersByTime(250);
    sockets[1].onopen?.();

    expect(sockets[1].send).toHaveBeenLastCalledWith(
      expect.stringContaining('"paused":true'),
    );
    transport.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  it("forwards the device-owned effective options from subscribe hydration", () => {
    const socket = {
      readyState: WebSocket.OPEN,
      send: jest.fn(),
      close: jest.fn(),
      onopen: null as (() => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
    };
    const webSocketFactory = jest.fn(() => socket as unknown as WebSocket);
    const events: any[] = [];
    const transport = createMultiplexedStreamTransport({
      url: "ws://localhost/ws?token=test",
      aesKey: {} as CryptoKey,
      webSocketFactory: webSocketFactory as unknown as (
        url: string,
      ) => WebSocket,
    });
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    transport.transportFactory(key, (event) => events.push(event));
    socket.onopen?.();
    socket.onmessage?.({
      data: JSON.stringify({
        type: "stream_subscribed",
        sourceId: key.sourceId,
        mode: key.mode,
        streamEpoch: 7,
        optionsRevision: 4,
        state: "ready",
        streamId: "session-abc--source-def--rx",
        streamPath: "/ws/streams/session-abc--source-def--rx",
        streamUrl: "/ws/streams/session-abc--source-def--rx",
        effectiveOptions: {
          mode: "rx",
          centerFrequencyHz: 101_000_000,
          sampleRateHz: 2_400_000,
          fftSize: 4096,
        },
      }),
    } as MessageEvent);

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "stream_opened",
        optionsRevision: 4,
        options: expect.objectContaining({
          centerFrequencyHz: 101_000_000,
          fftSize: 4096,
        }),
        deliveryPolicy: "lossless",
        streamId: "session-abc--source-def--rx",
        streamPath: "/ws/streams/session-abc--source-def--rx",
        streamUrl: "/ws/streams/session-abc--source-def--rx",
      }),
    );
    transport.dispose();
  });

  it("coalesces slow latest-frame decryption to the newest pending frame", async () => {
    const replacements = jest.spyOn(browserPipelineMetrics, "frameReplaced");
    let releaseDecrypt: (() => void) | null = null;
    const decryptStarted = jest.fn();
    (decryptPayloadBytes as jest.Mock).mockImplementation(
      async (_key: CryptoKey, payload: string) => {
        decryptStarted(payload);
        if (payload === "1") {
          await new Promise<void>((resolve) => {
            releaseDecrypt = resolve;
          });
        }
        return new Uint8Array([Number(payload)]);
      },
    );

    const socket = {
      readyState: WebSocket.OPEN,
      send: jest.fn(),
      close: jest.fn(),
      onopen: null as (() => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
    };
    const webSocketFactory = jest.fn(() => socket as unknown as WebSocket);
    const events: any[] = [];
    const transport = createMultiplexedStreamTransport({
      url: "ws://localhost/ws?token=test",
      aesKey: {} as CryptoKey,
      webSocketFactory: webSocketFactory as unknown as (
        url: string,
      ) => WebSocket,
    });
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    const stream = transport.transportFactory(key, (event) => events.push(event));
    stream.send({
      type: "stream_subscribe",
      scope: "subscriber",
      subscriptionId: "a",
      stream: key,
      options: {
        mode: "rx",
        centerFrequencyHz: 1,
        sampleRateHz: 2,
        fftSize: 4,
      },
      deliveryPolicy: "latest",
    });

    socket.onmessage?.({
      data: JSON.stringify({
        type: "stream_frame",
        sourceId: key.sourceId,
        mode: key.mode,
        streamEpoch: 1,
        optionsRevision: 1,
        sequence: 1,
        timestamp: 1,
        sampleRateHz: 2,
        iqData: "1",
      }),
    } as MessageEvent);
    socket.onmessage?.({
      data: JSON.stringify({
        type: "stream_frame",
        sourceId: key.sourceId,
        mode: key.mode,
        streamEpoch: 1,
        optionsRevision: 1,
        sequence: 2,
        timestamp: 2,
        sampleRateHz: 2,
        iqData: "2",
      }),
    } as MessageEvent);
    socket.onmessage?.({
      data: JSON.stringify({
        type: "stream_frame",
        sourceId: key.sourceId,
        mode: key.mode,
        streamEpoch: 1,
        optionsRevision: 1,
        sequence: 3,
        timestamp: 3,
        sampleRateHz: 2,
        iqData: "3",
      }),
    } as MessageEvent);

    expect(decryptStarted).toHaveBeenCalledTimes(1);
    const release = releaseDecrypt as (() => void) | null;
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(decryptStarted.mock.calls.map(([payload]) => payload)).toEqual([
      "1",
      "3",
    ]);
    expect(events.map((event) => event.sequence)).toEqual([1, 3]);
    expect(replacements).toHaveBeenCalledTimes(1);
    transport.dispose();
    replacements.mockRestore();
  });

  it("keeps every frame on the lossless delivery path", async () => {
    (decryptPayloadBytes as jest.Mock).mockImplementation(
      async (_key: CryptoKey, payload: string) =>
        new Uint8Array([Number(payload)]),
    );

    const socket = {
      readyState: WebSocket.OPEN,
      send: jest.fn(),
      close: jest.fn(),
      onopen: null as (() => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
    };
    const transport = createMultiplexedStreamTransport({
      url: "ws://localhost/ws?token=test",
      aesKey: {} as CryptoKey,
      webSocketFactory: (() => socket) as unknown as (
        url: string,
      ) => WebSocket,
    });
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    const events: any[] = [];
    const stream = transport.transportFactory(key, (event) => events.push(event));
    stream.send({
      type: "stream_subscribe",
      scope: "subscriber",
      subscriptionId: "a",
      stream: key,
      options: {
        mode: "rx",
        centerFrequencyHz: 1,
        sampleRateHz: 2,
        fftSize: 4,
      },
      deliveryPolicy: "lossless",
    });

    for (const sequence of [1, 2, 3]) {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "stream_frame",
          sourceId: key.sourceId,
          mode: key.mode,
          streamEpoch: 1,
          optionsRevision: 1,
          sequence,
          timestamp: sequence,
          sampleRateHz: 2,
          iqData: String(sequence),
        }),
      } as MessageEvent);
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3]);
    transport.dispose();
  });

  it("drops the previous lossless revision when a retune is requested", async () => {
    let releaseDecrypt: (() => void) | null = null;
    const decryptStarted = jest.fn();
    (decryptPayloadBytes as jest.Mock).mockImplementation(
      async (_key: CryptoKey, payload: string) => {
        decryptStarted(payload);
        if (payload === "1") {
          await new Promise<void>((resolve) => {
            releaseDecrypt = resolve;
          });
        }
        return new Uint8Array([Number(payload)]);
      },
    );

    const socket = {
      readyState: WebSocket.OPEN,
      send: jest.fn(),
      close: jest.fn(),
      onopen: null as (() => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
    };
    const transport = createMultiplexedStreamTransport({
      url: "ws://localhost/ws?token=test",
      aesKey: {} as CryptoKey,
      webSocketFactory: (() => socket) as unknown as (
        url: string,
      ) => WebSocket,
    });
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    const events: any[] = [];
    const stream = transport.transportFactory(key, (event) => events.push(event));
    const options = {
      mode: "rx" as const,
      centerFrequencyHz: 1,
      sampleRateHz: 2,
      fftSize: 4,
    };
    stream.send({
      type: "stream_subscribe",
      scope: "subscriber",
      subscriptionId: "a",
      stream: key,
      options,
      deliveryPolicy: "lossless",
    });

    for (const sequence of [1, 2]) {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "stream_frame",
          sourceId: key.sourceId,
          mode: key.mode,
          streamEpoch: 1,
          optionsRevision: 1,
          sequence,
          timestamp: sequence,
          sampleRateHz: 2,
          iqData: String(sequence),
        }),
      } as MessageEvent);
    }

    stream.send({
      type: "stream_update_options",
      scope: "device",
      subscriptionId: "a",
      stream: key,
      options: { ...options, centerFrequencyHz: 5 },
    });
    socket.onmessage?.({
      data: JSON.stringify({
        type: "stream_frame",
        sourceId: key.sourceId,
        mode: key.mode,
        streamEpoch: 1,
        optionsRevision: 2,
        sequence: 3,
        timestamp: 3,
        centerFrequencyHz: 5,
        sampleRateHz: 2,
        iqData: "3",
      }),
    } as MessageEvent);

    const release = releaseDecrypt as (() => void) | null;
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Revision 1 was the resident DC window. Once the retune is requested,
    // neither its in-flight frame nor its queued frame may delay presentation
    // of the first frame for revision 2.
    expect(decryptStarted.mock.calls.map(([payload]) => payload)).toEqual([
      "1",
      "3",
    ]);
    expect(
      events
        .filter((event) => event.type === "stream_frame")
        .map((event) => [event.optionsRevision, event.sequence]),
    ).toEqual([[2, 3]]);
    transport.dispose();
  });
});
