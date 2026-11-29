import {
  createSourceModeStreamManager,
  type StreamEvent,
  type StreamKey,
  type StreamMessage,
  type StreamOptions,
  type StreamTransport,
} from "@n-apt/app/infrastructure/streams/sourceModeStreamManager";

const rxOptions = (centerFrequencyHz = 100_000_000): StreamOptions => ({
  mode: "rx",
  centerFrequencyHz,
  sampleRateHz: 2_400_000,
  fftSize: 1024,
});

const txOptions = (): StreamOptions => ({
  mode: "tx",
  centerFrequencyHz: 100_000_000,
  sampleRateHz: 2_400_000,
  bandwidthHz: 1_000_000,
  signal: "wifi",
  powerDbm: -18,
  ifftSize: 1024,
});

const streamFrame = (
  sourceId: string,
  mode: "rx" | "tx",
  sequence: number,
  iqData: Uint8Array,
): StreamEvent => ({
  type: "stream_frame",
  sourceId,
  mode,
  streamEpoch: 1,
  optionsRevision: 1,
  sequence,
  timestamp: sequence,
  sampleRateHz: 2_400_000,
  iqData,
  frame: {
    type: "spectrum",
    data_type: "iq_raw",
    iq_data: iqData,
    protocol_version: 2,
    source_id: sourceId,
    stream_epoch: 1,
    sequence,
  },
});

type TestTransport = StreamTransport & {
  events: Array<StreamEvent>;
  sent: Array<StreamMessage>;
  closed: boolean;
};

const createTransportFactory = () => {
  const transports: TestTransport[] = [];
  const factory = (key: StreamKey, onEvent: (event: StreamEvent) => void) => {
    const transport: TestTransport = {
      key,
      events: [],
      sent: [],
      closed: false,
      send(event) {
        transport.sent.push(event);
      },
      close() {
        transport.closed = true;
      },
      onEvent(event) {
        transport.events.push(event);
        onEvent(event);
      },
    };
    transports.push(transport);
    return transport;
  };
  return { factory, transports };
};

describe("SourceModeStreamManager", () => {
  it("deduplicates one physical stream and fans each frame to multiple subscribers", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const first: StreamEvent[] = [];
    const second: StreamEvent[] = [];
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };

    const firstSubscription = await manager.subscribe(
      key,
      rxOptions(),
      (event) => first.push(event),
    );
    const secondSubscription = await manager.subscribe(
      key,
      rxOptions(),
      (event) => second.push(event),
    );

    expect(transports).toHaveLength(1);
    expect(firstSubscription.stream).toEqual(key);
    expect(secondSubscription.stream).toEqual(key);

    transports[0].onEvent(
      streamFrame("source-a", "rx", 7, new Uint8Array([128, 129])),
    );

    expect(first[first.length - 1]).toEqual(second[second.length - 1]);
    expect(first[first.length - 1]).toEqual(
      expect.objectContaining({ sequence: 7, streamEpoch: 1 }),
    );

    firstSubscription.unsubscribe();
    expect(transports[0].closed).toBe(false);
    secondSubscription.unsubscribe();
    expect(transports[0].closed).toBe(false);
    manager.dispose();
    expect(transports[0].closed).toBe(true);
  });

  it("does not let a late subscriber overwrite device-owned options", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };

    const firstSubscription = await manager.subscribe(key, rxOptions(), () => {
      // no-op
    });
    const secondSubscription = await manager.subscribe(
      key,
      rxOptions(101_000_000),
      () => {
        // no-op
      },
    );

    expect(transports[0].sent).toHaveLength(1);
    expect(secondSubscription.effectiveOptions).toEqual(rxOptions());
    expect(firstSubscription.effectiveOptions).toEqual(rxOptions());
  });

  it("publishes the authoritative revision for a locally requested live correction", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const events: StreamEvent[] = [];
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    const subscription = await manager.subscribe(key, rxOptions(), (event) => events.push(event));

    transports[0].onEvent({
      type: "stream_opened",
      sourceId: "source-a",
      mode: "rx",
      streamEpoch: 4,
      optionsRevision: 12,
      state: "ready",
      options: rxOptions(),
    });
    const corrected = rxOptions(101_000_000);
    const update = subscription.updateOptions(corrected);
    expect(events[events.length - 1]).toEqual(expect.objectContaining({
      type: "stream_options_applied",
      origin: "local",
      optionsRevision: 13,
      options: corrected,
    }));

    transports[0].onEvent({
      type: "stream_options_applied",
      sourceId: "source-a",
      mode: "rx",
      streamEpoch: 4,
      optionsRevision: 15,
      options: corrected,
    });

    await expect(update).resolves.toBeUndefined();
    expect(events[events.length - 1]).toEqual(expect.objectContaining({
      type: "stream_options_applied",
      origin: "acknowledgement",
      optionsRevision: 15,
      options: corrected,
    }));
    subscription.unsubscribe({ immediate: true });
    manager.dispose();
  });

  it("closes the old mode immediately for a half-duplex handoff", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({
      transportFactory: factory,
      noSubscriberGraceMs: 10_000,
    });
    const rxSubscription = await manager.subscribe(
      { sourceId: "hackrf-one", mode: "rx" },
      rxOptions(),
      () => {
        // no-op
      },
    );

    rxSubscription.unsubscribe({ immediate: true });

    expect(transports[0].sent).toContainEqual(
      expect.objectContaining({
        type: "stream_unsubscribe",
        stream: { sourceId: "hackrf-one", mode: "rx" },
      }),
    );
    expect(transports[0].closed).toBe(true);

    await manager.subscribe(
      { sourceId: "hackrf-one", mode: "tx" },
      txOptions(),
      () => {
        // no-op
      },
    );

    expect(transports).toHaveLength(2);
    expect(transports[1].sent[0]).toEqual(
      expect.objectContaining({
        type: "stream_subscribe",
        stream: { sourceId: "hackrf-one", mode: "tx" },
      }),
    );
  });

  it("closes the Tx mode immediately when returning to Rx", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({
      transportFactory: factory,
      noSubscriberGraceMs: 10_000,
    });
    const txSubscription = await manager.subscribe(
      { sourceId: "hackrf-one", mode: "tx" },
      txOptions(),
      () => {
        // no-op
      },
    );

    txSubscription.unsubscribe({ immediate: true });

    expect(transports[0].sent).toContainEqual(
      expect.objectContaining({
        type: "stream_unsubscribe",
        stream: { sourceId: "hackrf-one", mode: "tx" },
      }),
    );
    expect(transports[0].closed).toBe(true);

    await manager.subscribe(
      { sourceId: "hackrf-one", mode: "rx" },
      rxOptions(),
      () => {
        // no-op
      },
    );

    expect(transports).toHaveLength(2);
    expect(transports[1].sent[0]).toEqual(
      expect.objectContaining({
        type: "stream_subscribe",
        stream: { sourceId: "hackrf-one", mode: "rx" },
      }),
    );
  });

  it("requests latest delivery and can upgrade only one logical subscriber", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };

    const firstSubscription = await manager.subscribe(
      key,
      rxOptions(),
      () => {
        // no-op
      },
      { deliveryPolicy: "latest" },
    );
    const secondSubscription = await manager.subscribe(
      key,
      rxOptions(),
      () => {
        // no-op
      },
      { deliveryPolicy: "latest" },
    );

    expect(transports[0].sent[0]).toEqual(
      expect.objectContaining({
        type: "stream_subscribe",
        deliveryPolicy: "latest",
      }),
    );
    expect(firstSubscription.deliveryPolicy).toBe("latest");
    expect(secondSubscription.deliveryPolicy).toBe("latest");

    secondSubscription.setDeliveryPolicy("lossless");

    expect(transports[0].sent).toContainEqual(
      expect.objectContaining({
        type: "stream_set_delivery",
        subscriptionId: "transport-subscription-1",
        deliveryPolicy: "lossless",
      }),
    );
    expect(firstSubscription.deliveryPolicy).toBe("latest");
    expect(secondSubscription.deliveryPolicy).toBe("lossless");
  });

  it("updates options before acknowledgement without resubscribing", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const key: StreamKey = { sourceId: "mock-tx", mode: "tx" };
    const subscription = await manager.subscribe(
      key,
      txOptions(),
      () => {
        // no-op
      },
      { deliveryPolicy: "latest" },
    );

    await subscription.updateOptions({
      ...txOptions(),
      centerFrequencyHz: 101_000_000,
    });

    expect(
      transports[0].sent.filter((message) => message.type === "stream_subscribe"),
    ).toHaveLength(1);
    expect(transports[0].sent[0]).toEqual(
      expect.objectContaining({
        type: "stream_subscribe",
        deliveryPolicy: "latest",
      }),
    );
    expect(transports[0].sent[1]).toEqual(
      expect.objectContaining({
        type: "stream_update_options",
        scope: "device",
        options: expect.objectContaining({ centerFrequencyHz: 101_000_000 }),
      }),
    );
  });

  it("pauses one subscriber without pausing another subscriber", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const first: StreamEvent[] = [];
    const second: StreamEvent[] = [];
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };

    const firstSubscription = await manager.subscribe(
      key,
      rxOptions(),
      (event) => first.push(event),
    );
    await manager.subscribe(key, rxOptions(), (event) => second.push(event));

    firstSubscription.setPaused(true);
    transports[0].onEvent(
      streamFrame("source-a", "rx", 8, new Uint8Array([130, 131])),
    );

    expect(first).toHaveLength(0);
    expect(second).toHaveLength(1);
    expect(second[0]).toEqual(expect.objectContaining({ sequence: 8 }));
  });

  it("delivers one requested retune frame to a paused subscriber", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const pausedEvents: StreamEvent[] = [];
    const activeEvents: StreamEvent[] = [];
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };

    const pausedSubscription = await manager.subscribe(
      key,
      rxOptions(),
      (event) => pausedEvents.push(event),
      { paused: true },
    );
    await manager.subscribe(key, rxOptions(), (event) => activeEvents.push(event));

    pausedSubscription.requestNextFrame();
    expect(transports[0].sent).toContainEqual(
      expect.objectContaining({ type: "stream_request_frame", stream: key }),
    );

    transports[0].onEvent(
      streamFrame("source-a", "rx", 9, new Uint8Array([140, 141])),
    );
    transports[0].onEvent(
      streamFrame("source-a", "rx", 10, new Uint8Array([142, 143])),
    );

    expect(pausedEvents).toHaveLength(1);
    expect(pausedEvents[0]).toEqual(
      expect.objectContaining({ sequence: 9, oneShot: true }),
    );
    expect(activeEvents).toHaveLength(2);
    expect(activeEvents[0]).toEqual(expect.objectContaining({ sequence: 9 }));
    expect(activeEvents[0]).not.toHaveProperty("oneShot");
  });

  it("starts a subscriber paused when the user pauses during stream opening", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const received: StreamEvent[] = [];

    await manager.subscribe(
      { sourceId: "source-a", mode: "rx" },
      rxOptions(),
      (event) => received.push(event),
      { paused: true },
    );

    transports[0].onEvent(
      streamFrame("source-a", "rx", 1, new Uint8Array([128, 129])),
    );

    expect(received).toHaveLength(0);
    expect(transports[0].sent).toContainEqual(
      expect.objectContaining({ type: "stream_set_paused", paused: true }),
    );
  });

  it("pauses the physical stream only when every logical subscriber is paused", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };

    const firstSubscription = await manager.subscribe(key, rxOptions(), () => {
      // no-op
    });
    const secondSubscription = await manager.subscribe(key, rxOptions(), () => {
      // no-op
    });

    firstSubscription.setPaused(true);
    expect(transports[0].sent).not.toContainEqual(
      expect.objectContaining({ type: "stream_set_paused", paused: true }),
    );

    secondSubscription.setPaused(true);
    expect(transports[0].sent).toContainEqual({
      type: "stream_set_paused",
      scope: "subscriber",
      subscriptionId: "transport-subscription-1",
      stream: key,
      paused: true,
    });

    firstSubscription.setPaused(false);
    expect(transports[0].sent).toContainEqual(
      expect.objectContaining({ type: "stream_set_paused", paused: false }),
    );
  });

  it("resumes a retained paused stream when a playing subscriber returns", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const key: StreamKey = { sourceId: "rtl-sdr", mode: "rx" };
    const first = await manager.subscribe(key, rxOptions(), () => {}, { paused: true });
    first.unsubscribe();

    await manager.subscribe(key, rxOptions(), () => {});

    expect(transports).toHaveLength(1);
    expect(transports[0].sent[transports[0].sent.length - 1]).toEqual(
      expect.objectContaining({ type: "stream_set_paused", paused: false }),
    );
  });

  it("retains the stable backend stream identity after hydration", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    const subscription = await manager.subscribe(key, rxOptions(), () => {
      // no-op
    });

    expect(subscription.streamId).toBeNull();
    transports[0].onEvent({
      type: "stream_opened",
      sourceId: key.sourceId,
      mode: key.mode,
      streamEpoch: 1,
      optionsRevision: 1,
      state: "ready",
      streamId: "session-abc--source-def--rx",
      streamPath: "/ws/streams/session-abc--source-def--rx",
    });

    expect(subscription.streamId).toBe("session-abc--source-def--rx");
    expect(subscription.streamPath).toBe(
      "/ws/streams/session-abc--source-def--rx",
    );
    subscription.unsubscribe();
    manager.dispose();
  });

  it("reconfigures the shared stream and notifies all subscribers", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const first: StreamEvent[] = [];
    const second: StreamEvent[] = [];
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };

    const firstSubscription = await manager.subscribe(
      key,
      rxOptions(),
      (event) => first.push(event),
    );
    await manager.subscribe(key, rxOptions(), (event) => second.push(event));

    transports[0].onEvent({
      type: "stream_opened",
      sourceId: key.sourceId,
      mode: key.mode,
      streamEpoch: 1,
      optionsRevision: 1,
      state: "ready",
    });

    const updatePromise = firstSubscription.updateOptions(rxOptions(101_000_000));

    expect(transports[0].sent).toContainEqual(
      expect.objectContaining({
        type: "stream_update_options",
        scope: "device",
        options: expect.objectContaining({ centerFrequencyHz: 101_000_000 }),
      }),
    );
    expect(first).toContainEqual(
      expect.objectContaining({
        type: "stream_options_applied",
        origin: "local",
        optionsRevision: 2,
        options: expect.objectContaining({ centerFrequencyHz: 101_000_000 }),
      }),
    );
    expect(second).toContainEqual(
      expect.objectContaining({
        type: "stream_options_applied",
        optionsRevision: 2,
      }),
    );

    let updateSettled = false;
    void updatePromise.finally(() => {
      updateSettled = true;
    });
    await Promise.resolve();
    expect(updateSettled).toBe(false);
    transports[0].onEvent({
      type: "stream_options_applied",
      sourceId: key.sourceId,
      mode: key.mode,
      streamEpoch: 2,
      optionsRevision: 2,
      options: rxOptions(101_000_000),
    });
    await updatePromise;
    expect(updateSettled).toBe(true);
  });

  it("keeps an identical option update pending until its backend acknowledgement", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    const subscription = await manager.subscribe(key, rxOptions(), () => {
      // no-op
    });

    transports[0].onEvent({
      type: "stream_opened",
      sourceId: key.sourceId,
      mode: key.mode,
      streamEpoch: 1,
      optionsRevision: 1,
      state: "ready",
    });

    const nextOptions = rxOptions(101_000_000);
    const updatePromise = subscription.updateOptions(nextOptions);
    let identicalUpdateSettled = false;
    const identicalUpdatePromise = subscription
      .updateOptions(nextOptions)
      .then(() => {
        identicalUpdateSettled = true;
      });

    await Promise.resolve();
    expect(identicalUpdateSettled).toBe(false);
    transports[0].onEvent({
      type: "stream_options_applied",
      sourceId: key.sourceId,
      mode: key.mode,
      streamEpoch: 2,
      optionsRevision: 2,
      options: nextOptions,
    });

    await Promise.all([updatePromise, identicalUpdatePromise]);
    expect(identicalUpdateSettled).toBe(true);
    subscription.unsubscribe();
    manager.dispose();
  });

  it("does not re-emit its own options acknowledgement when the backend revision has advanced", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const events: StreamEvent[] = [];
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    const subscription = await manager.subscribe(key, rxOptions(), (event) =>
      events.push(event),
    );

    transports[0].onEvent({
      type: "stream_opened",
      sourceId: key.sourceId,
      mode: key.mode,
      streamEpoch: 3,
      optionsRevision: 7,
      state: "ready",
      options: rxOptions(),
    });
    events.length = 0;

    const updatePromise = subscription.updateOptions(rxOptions(101_000_000));
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(
      expect.objectContaining({ origin: "local", optionsRevision: 8 }),
    );

    transports[0].onEvent({
      type: "stream_options_applied",
      sourceId: key.sourceId,
      mode: key.mode,
      streamEpoch: 12,
      optionsRevision: 12,
      options: rxOptions(101_000_000),
    });
    await updatePromise;

    events.length = 0;

    expect(events).toHaveLength(0);
    expect(subscription.effectiveOptions).toEqual(rxOptions(101_000_000));
  });

  it("does not let a same-revision stale options event overwrite a local tune", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const events: StreamEvent[] = [];
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    const subscription = await manager.subscribe(key, rxOptions(), (event) =>
      events.push(event),
    );

    transports[0].onEvent({
      type: "stream_opened",
      sourceId: key.sourceId,
      mode: key.mode,
      streamEpoch: 3,
      optionsRevision: 1,
      state: "ready",
      options: rxOptions(),
    });
    events.length = 0;

    const updatePromise = subscription.updateOptions(rxOptions(196_000_000));
    const rejectedUpdate = expect(updatePromise).rejects.toThrow("superseded");
    expect(subscription.effectiveOptions).toEqual(rxOptions(196_000_000));

    transports[0].onEvent({
      type: "stream_options_applied",
      sourceId: key.sourceId,
      mode: key.mode,
      streamEpoch: 4,
      optionsRevision: 2,
      options: rxOptions(28_874_000),
    });
    await rejectedUpdate;

    expect(events).toEqual([
      expect.objectContaining({
        type: "stream_options_applied",
        origin: "local",
        options: rxOptions(196_000_000),
      }),
    ]);
    expect(subscription.effectiveOptions).toEqual(rxOptions(196_000_000));

    manager.dispose();
  });

  it("hydrates a late subscriber from the device-owned effective options", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const events: StreamEvent[] = [];
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    const subscription = await manager.subscribe(key, rxOptions(), (event) =>
      events.push(event),
    );
    const effectiveOptions = rxOptions(101_000_000);

    transports[0].onEvent({
      type: "stream_opened",
      sourceId: key.sourceId,
      mode: key.mode,
      streamEpoch: 7,
      optionsRevision: 4,
      state: "ready",
      options: effectiveOptions,
    });

    expect(subscription.effectiveOptions).toEqual(effectiveOptions);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "stream_opened",
        options: effectiveOptions,
        optionsRevision: 4,
      }),
    );
  });

  it("coalesces an option change made before the transport opens", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const events: StreamEvent[] = [];
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };

    const subscription = await manager.subscribe(
      key,
      rxOptions(),
      (event) => events.push(event),
    );

    await subscription.updateOptions(rxOptions(101_000_000));

    expect(
      transports[0].sent.filter((message) => message.type === "stream_subscribe"),
    ).toHaveLength(1);
    expect(transports[0].sent).toContainEqual(
      expect.objectContaining({
        type: "stream_update_options",
        options: expect.objectContaining({ centerFrequencyHz: 101_000_000 }),
      }),
    );
    expect(subscription.effectiveOptions).toEqual(
      expect.objectContaining({ centerFrequencyHz: 101_000_000 }),
    );

    transports[0].onEvent({
      type: "stream_opened",
      sourceId: key.sourceId,
      mode: key.mode,
      streamEpoch: 0,
      optionsRevision: 1,
      state: "ready",
    });
    transports[0].onEvent(
      streamFrame("source-a", "rx", 1, new Uint8Array([128, 129])),
    );

    expect(events).toContainEqual(
      expect.objectContaining({ type: "stream_frame", sequence: 1 }),
    );
  });

  it("keeps source and mode streams independent", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const rxEvents: StreamEvent[] = [];
    const txEvents: StreamEvent[] = [];

    await manager.subscribe(
      { sourceId: "source-a", mode: "rx" },
      rxOptions(),
      (event) => rxEvents.push(event),
    );
    await manager.subscribe(
      { sourceId: "source-b", mode: "rx" },
      rxOptions(200_000_000),
      () => undefined,
    );
    await manager.subscribe(
      { sourceId: "source-a", mode: "tx" },
      txOptions(),
      (event) => txEvents.push(event),
    );

    expect(transports).toHaveLength(3);
    transports[0].onEvent(
      streamFrame("source-a", "rx", 1, new Uint8Array([1, 2])),
    );
    transports[2].onEvent(
      streamFrame("source-a", "tx", 1, new Uint8Array([3, 4])),
    );

    expect(rxEvents).toHaveLength(1);
    expect(txEvents).toHaveLength(1);
    expect(rxEvents[0]).toEqual(expect.objectContaining({ mode: "rx" }));
    expect(txEvents[0]).toEqual(expect.objectContaining({ mode: "tx" }));
  });

  it("resets ordering on revision or epoch advances without adopting stale metadata", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const events: StreamEvent[] = [];
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    const subscription = await manager.subscribe(key, rxOptions(), (event) =>
      events.push(event),
    );
    const send = (streamEpoch: number, optionsRevision: number, sequence: number) => {
      transports[0].onEvent({
        ...streamFrame(key.sourceId, key.mode, sequence, new Uint8Array([1, 2])),
        streamEpoch,
        optionsRevision,
      });
    };

    send(3, 2, 10);
    send(2, 9, 1);
    send(9, 1, 1);
    expect(subscription.streamEpoch).toBe(3);
    send(3, 2, 12);
    send(3, 3, 1);
    send(4, 3, 1);
    send(4, 3, 1);
    send(4, 3, 0);
    send(4, 3, 3);

    expect(events).toHaveLength(5);
    expect(subscription.streamEpoch).toBe(4);
    expect(manager.getMetrics(key)).toEqual({
      accepted: 5,
      rejected: 2,
      sequenceGaps: 2,
      subscribers: 1,
    });
    manager.dispose();
  });

  it("resets the sequence cursor for local options and their acknowledgement", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const events: StreamEvent[] = [];
    const key: StreamKey = { sourceId: "source-a", mode: "rx" };
    const subscription = await manager.subscribe(key, rxOptions(), (event) =>
      events.push(event),
    );
    transports[0].onEvent({
      type: "stream_opened",
      ...key,
      streamEpoch: 1,
      optionsRevision: 1,
    });
    transports[0].onEvent(streamFrame(key.sourceId, key.mode, 10, new Uint8Array()));
    const update = subscription.updateOptions(rxOptions(101_000_000));
    const frame = {
      ...streamFrame(key.sourceId, key.mode, 1, new Uint8Array()),
      optionsRevision: 2,
    };
    transports[0].onEvent(frame);
    transports[0].onEvent({
      type: "stream_options_applied",
      ...key,
      streamEpoch: 1,
      optionsRevision: 2,
      options: rxOptions(101_000_000),
    });
    await update;
    transports[0].onEvent(frame);

    expect(events.filter((event) => event.type === "stream_frame")).toHaveLength(3);
    expect(manager.getMetrics(key)).toMatchObject({
      accepted: 3,
      rejected: 0,
      sequenceGaps: 0,
    });
    manager.dispose();
  });

  it("rejects stale frames and records sequence gaps", async () => {
    const { factory, transports } = createTransportFactory();
    const manager = createSourceModeStreamManager({ transportFactory: factory });
    const events: StreamEvent[] = [];
    await manager.subscribe(
      { sourceId: "source-a", mode: "rx" },
      rxOptions(),
      (event) => events.push(event),
    );

    transports[0].onEvent(streamFrame("source-a", "rx", 1, new Uint8Array([1, 2])));
    transports[0].onEvent(streamFrame("source-a", "rx", 4, new Uint8Array([3, 4])));
    transports[0].onEvent(streamFrame("source-a", "rx", 2, new Uint8Array([5, 6])));

    expect(events).toHaveLength(2);
    expect(manager.getMetrics({ sourceId: "source-a", mode: "rx" })).toEqual(
      expect.objectContaining({ accepted: 2, rejected: 1, sequenceGaps: 2 }),
    );
  });
});
