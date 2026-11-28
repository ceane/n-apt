import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { resolveBackendBinaryPath } from "../../../scripts/build/backendBinaryPath";
import type { RootState } from "@n-apt/redux/store";
import type { SourceInfo } from "@n-apt/consts/schemas/websocket";
import {
  importAesKey,
  base64ToBytes,
  computeHmac,
} from "@n-apt/crypto/webcrypto";
import { setFrequencyRange } from "@n-apt/redux";
import type { RequestNextLiveFrameOptions } from "@n-apt/redux/thunks/websocketThunks";
import {
  setSelectedSourceId,
  setSelectionIntentSourceId,
} from "@n-apt/redux/slices/sourceSelectionSlice";
import { resolveInitialSourceSelection } from "@n-apt/spectrum/hooks/useSpectrumStore";
import {
  isControlPlaneUnavailable,
  isCurrentSourceFrameReady,
  resolveLiveSourceLifecycle,
  selectSourceFrameReadinessForMode,
  selectSourceTransportForMode,
  type LiveSourceLifecyclePhase,
} from "@n-apt/spectrum/public/liveSourceLifecycle";
import type { SourcePresentationPhase } from "@n-apt/app/infrastructure/streams/sourcePresentationController";

// The repository has the runtime `ws` dependency but intentionally does not
// require its optional type package for the browser build.
const wsModule: any = require(
  resolve(process.cwd(), "node_modules/ws/index.js"),
);
const NodeWebSocket: any = [
  wsModule,
  wsModule.default,
  wsModule.WebSocket,
].find((candidate) => typeof candidate === "function");
const { renderRedisAcl } = require(
  resolve(process.cwd(), "scripts/setup/redis_acl.cjs"),
);

type AppStore = typeof import("@n-apt/redux/store").store;
type AppDispatch = AppStore["dispatch"];
type DebugSnapshot = ReturnType<
  typeof import("@n-apt/redux/middleware/websocketMiddleware").getManagedStreamDebugSnapshot
>;

export type LiveReduxStreamHarnessOptions = {
  backendUrl?: string;
  redisUrl?: string;
  password?: string;
  startBackend?: boolean;
  backendBinary?: string;
  pollIntervalMs?: number;
  hardwareSimulation?: "rtl-sdr";
  autoSelectInitialSource?: boolean;
};

export type LiveFrameSnapshot = {
  hasFrame: boolean;
  sourceId: string | null;
  streamEpoch: number | null;
  sequence: number | null;
  frameStatus: string | null;
  centerFrequencyHz: number | null;
  sampleRateHz: number | null;
  iqByteLength: number | null;
  isTxPreview: boolean;
};

export type LiveReduxStreamPresentationPhase = {
  sourceId: string;
  mode: "rx" | "tx";
  phase: SourcePresentationPhase;
};

export type LiveReduxStreamLifecycleSnapshot = {
  phase: LiveSourceLifecyclePhase;
  controlPlaneUnavailable: boolean;
  placeholderReason: string | null;
  placeholderKind: string | null;
};

export type LiveReduxStreamSnapshot = {
  hasConnectedOnce: boolean;
  sourcePause: Record<string, boolean>;
  presentationTarget: {
    sourceId: string;
    mode: "rx" | "tx";
    pendingSourceId: string | null;
  };
  presentationPhase: LiveReduxStreamPresentationPhase | null;
  lifecycle: LiveReduxStreamLifecycleSnapshot;
  redux: Pick<
    RootState["websocket"],
    | "isConnected"
    | "connectionStatus"
    | "hasConnectedOnce"
    | "isPaused"
    | "activeSourceId"
    | "activeSourceMode"
    | "deviceState"
    | "sourceTransportByMode"
    | "sourceFrameReadinessByMode"
    | "sources"
    | "sourceStatuses"
    | "error"
  >;
  selectedSourceId: string | null;
  managed: DebugSnapshot;
  liveFrame: LiveFrameSnapshot;
  rxPresentation: LiveFrameSnapshot;
  rxPresentationPhase: SourcePresentationPhase | null;
  txPresentation: LiveFrameSnapshot;
};

export type LiveReduxStreamHarness = {
  connect(): Promise<void>;
  selectSource(sourceId: string): Promise<void>;
  viewSource(sourceId: string): Promise<void>;
  setPaused(paused: boolean, sourceId?: string): Promise<void>;
  requestNextStandbyFrame(options?: RequestNextLiveFrameOptions): Promise<void>;
  setTransmit(enabled: boolean, sourceId?: string): Promise<void>;
  simulateHardwarePresence(present: boolean): Promise<void>;
  setFftSize(fftSize: number, timeoutMs?: number): Promise<void>;
  retuneCenterFrequency(centerHz: number): Promise<number>;
  /**
   * Block until the managed stream topology stops changing: both mode
   * subscriptions are open and the stream epochs, presentation target and
   * lifecycle phase have held steady across consecutive polls. Tests use this
   * as a barrier so a late transition from one scenario cannot land in the
   * middle of the next one.
   */
  quiesce(timeoutMs?: number): Promise<void>;
  waitFor<T>(
    read: () => T | Promise<T>,
    predicate: (value: T) => boolean,
    timeoutMs?: number,
  ): Promise<T>;
  snapshot(): LiveReduxStreamSnapshot;
  close(): void;
};

const resolvePausePresentationMode = (
  source: SourceInfo | null | undefined,
): "rx" | "tx" =>
  source?.id === "mock-tx" ||
  source?.kind === "mock_tx" ||
  source?.status === "transmitting" ||
  source?.status === "standby"
    ? "tx"
    : "rx";

const buildPauseDispatchPayload = (
  state: RootState["websocket"],
  paused: boolean,
  sourceId?: string,
) => {
  const pauseSourceId = sourceId ?? state.activeSourceId;
  if (!pauseSourceId) {
    throw new Error("setPaused() requires an active or explicit source id");
  }
  const pauseTargetSource = state.sources.find(
    (source) => source.id === pauseSourceId,
  );
  const duplexMode =
    pauseTargetSource?.duplex_mode?.toLowerCase?.() === "half-duplex"
      ? "half_duplex"
      : undefined;
  const activeMode = resolvePausePresentationMode(pauseTargetSource);
  return {
    type: "websocket/setPaused" as const,
    payload: {
      isPaused: paused,
      sourceId: pauseSourceId,
      duplexMode,
      activeMode,
    },
  };
};

const sleep = (milliseconds: number) =>
  new Promise<void>((resolveSleep) => setTimeout(resolveSleep, milliseconds));

const findFreePort = async (): Promise<number> =>
  new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        rejectPort(new Error("Failed to allocate a free TCP port"));
        return;
      }
      server.close((error) => {
        if (error) rejectPort(error);
        else resolvePort(address.port);
      });
    });
  });

const waitForTcpPort = async (
  port: number,
  timeoutMs = 5_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      await new Promise<void>((resolveConnect, rejectConnect) => {
        const socket = createConnection({ host: "127.0.0.1", port }, () => {
          socket.destroy();
          resolveConnect();
        });
        socket.once("error", rejectConnect);
      });
      return;
    } catch (error) {
      lastError = error;
      await sleep(25);
    }
  }
  throw new Error(
    `Timed out waiting for Redis on port ${port}: ${String(lastError)}`,
  );
};

const requestJson = async (
  url: string,
  method = "GET",
  body?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: any }> => {
  const parsedUrl = new URL(url);
  const serializedBody = body === undefined ? undefined : JSON.stringify(body);
  const request = parsedUrl.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolveRequest, rejectRequest) => {
    const requestHandle = request(
      parsedUrl,
      {
        method,
        headers: {
          ...extraHeaders,
          ...(serializedBody
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(serializedBody),
              }
            : {}),
        },
      },
      (response) => {
        let responseBody = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          responseBody += chunk;
        });
        response.on("end", () => {
          let json: any = null;
          try {
            json = responseBody ? JSON.parse(responseBody) : null;
          } catch {
            json = null;
          }
          resolveRequest({ status: response.statusCode ?? 0, json });
        });
      },
    );
    requestHandle.on("error", rejectRequest);
    if (serializedBody) requestHandle.write(serializedBody);
    requestHandle.end();
  });
};

const latestFrame = (value: unknown): any => {
  if (Array.isArray(value)) return value[value.length - 1] ?? null;
  return value ?? null;
};

const frameSnapshot = (value: unknown): LiveFrameSnapshot => {
  const frame = latestFrame(value);
  return {
    hasFrame: !!frame,
    sourceId: typeof frame?.source_id === "string" ? frame.source_id : null,
    streamEpoch:
      typeof frame?.stream_epoch === "number" ? frame.stream_epoch : null,
    sequence: typeof frame?.sequence === "number" ? frame.sequence : null,
    frameStatus:
      typeof frame?.frame_status === "string" ? frame.frame_status : null,
    centerFrequencyHz:
      typeof frame?.center_frequency_hz === "number"
        ? frame.center_frequency_hz
        : null,
    sampleRateHz:
      typeof frame?.sample_rate === "number" ? frame.sample_rate : null,
    iqByteLength:
      typeof frame?.iq_data?.byteLength === "number"
        ? frame.iq_data.byteLength
        : null,
    isTxPreview:
      frame?.is_tx_preview === true || frame?.is_mock_tx_preview === true,
  };
};

const waitForHttp = async (url: string, timeoutMs = 20_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const response = await requestJson(`${url}/status`);
      if (response.status >= 200 && response.status < 300) return;
      lastError = new Error(`backend status ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastError)}`);
};

const authenticate = async (
  backendUrl: string,
  password: string,
): Promise<{ token: string; aesKey: CryptoKey }> => {
  const challengeResponse = await requestJson(
    `${backendUrl}/auth/challenge`,
    "POST",
    {},
  );
  if (challengeResponse.status < 200 || challengeResponse.status >= 300) {
    throw new Error(`auth challenge failed: ${challengeResponse.status}`);
  }
  const challenge = challengeResponse.json as {
    challenge_id: string;
    nonce: string;
  };
  const hmac = await computeHmac(password, challenge.nonce);
  const verifyResponse = await requestJson(
    `${backendUrl}/auth/verify`,
    "POST",
    {
      challenge_id: challenge.challenge_id,
      hmac,
    },
  );
  if (verifyResponse.status < 200 || verifyResponse.status >= 300) {
    throw new Error(`auth verify failed: ${verifyResponse.status}`);
  }
  const { token } = verifyResponse.json as { token: string };
  const vaultResponse = await requestJson(
    `${backendUrl}/auth/vault-key`,
    "GET",
    undefined,
    { Authorization: `Bearer ${token}` },
  );
  if (vaultResponse.status < 200 || vaultResponse.status >= 300) {
    throw new Error(`vault key failed: ${vaultResponse.status}`);
  }
  const { vault_key: vaultKey } = vaultResponse.json as {
    vault_key: string;
  };
  const aesKey = await importAesKey(
    base64ToBytes(vaultKey).buffer as ArrayBuffer,
  );
  return { token, aesKey };
};

export const createLiveReduxStreamHarness = async (
  options: LiveReduxStreamHarnessOptions = {},
): Promise<LiveReduxStreamHarness> => {
  const explicitBackendUrl =
    options.backendUrl ?? process.env.LIVE_BACKEND_URL ?? null;
  const password =
    options.password ??
    process.env.LIVE_STREAM_PASSWORD ??
    process.env.UNSAFE_LOCAL_USER_PASSWORD ??
    "test-password-123";
  const pollIntervalMs = options.pollIntervalMs ?? 25;
  const shouldStartBackend = options.startBackend ?? true;
  const backendBinary =
    options.backendBinary ??
    process.env.BACKEND_BINARY_PATH ??
    resolveBackendBinaryPath(resolve(process.cwd()));
  let backendProcess: ChildProcess | null = null;
  let redisProcess: ChildProcess | null = null;
  let temporaryRedisDirectory: string | null = null;
  let sessionToken: string | null = null;

  const spawnBackend = async (backendUrl: string) => {
    try {
      const redisUrl = options.redisUrl ?? process.env.REDIS_URL;
      let effectiveRedisUrl =
        redisUrl ?? `redis://127.0.0.1:${await findFreePort()}`;
      if (!redisUrl) {
        const redisPort = Number(new URL(effectiveRedisUrl).port);
        temporaryRedisDirectory = mkdtempSync(
          join(tmpdir(), "napt-live-test-redis-"),
        );
        const dataDirectory = join(temporaryRedisDirectory, "data");
        mkdirSync(dataDirectory, { mode: 0o700 });
        const appPassword = randomBytes(32).toString("hex");
        const operatorPassword = randomBytes(32).toString("hex");
        const aclFile = join(temporaryRedisDirectory, "users.acl");
        writeFileSync(
          aclFile,
          renderRedisAcl({
            appUsername: "napt-app",
            appPassword,
            operatorPassword,
          }),
          { mode: 0o600 },
        );
        effectiveRedisUrl = `redis://napt-app:${appPassword}@127.0.0.1:${redisPort}/0`;
        redisProcess = spawn(
          "redis-server",
          [
            "--port",
            String(redisPort),
            "--bind",
            "127.0.0.1",
            "--protected-mode",
            "yes",
            "--aclfile",
            aclFile,
            "--dir",
            dataDirectory,
            "--save",
            "",
            "--appendonly",
            "no",
            "--loglevel",
            "warning",
          ],
          { stdio: "ignore" },
        );
        await waitForTcpPort(redisPort);
      }
      backendProcess = spawn(backendBinary, [], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          WEBSOCKETS_URL: backendUrl,
          REDIS_URL: effectiveRedisUrl,
          UNSAFE_LOCAL_USER_PASSWORD: password,
          ...(options.hardwareSimulation
            ? { N_APT_TEST_HARDWARE_SIMULATION: options.hardwareSimulation }
            : {}),
        },
        stdio: "ignore",
      });
      await waitForHttp(backendUrl);
    } catch (error) {
      backendProcess?.kill("SIGKILL");
      redisProcess?.kill("SIGKILL");
      if (temporaryRedisDirectory) {
        rmSync(temporaryRedisDirectory, { recursive: true, force: true });
        temporaryRedisDirectory = null;
      }
      throw error;
    }
  };

  const backendUrl = (
    explicitBackendUrl ?? `http://127.0.0.1:${await findFreePort()}`
  ).replace(/\/$/, "");

  if (!explicitBackendUrl && shouldStartBackend) {
    if (!existsSync(backendBinary)) {
      throw new Error(`Backend binary not found at ${backendBinary}`);
    }
    await spawnBackend(backendUrl);
  } else {
    try {
      await waitForHttp(backendUrl, 1_000);
    } catch (error) {
      if (!shouldStartBackend || !existsSync(backendBinary)) throw error;
      await spawnBackend(backendUrl);
    }
  }

  const originalWebSocket = (globalThis as any).WebSocket;
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: NodeWebSocket,
  });
  if (typeof window !== "undefined") {
    Object.defineProperty(window, "WebSocket", {
      configurable: true,
      writable: true,
      value: NodeWebSocket,
    });
    if (!window.requestAnimationFrame) {
      window.requestAnimationFrame = (callback) =>
        window.setTimeout(() => callback(Date.now()), 0);
    }
  }

  const [
    { store },
    {
      connectWebSocket,
      disconnectWebSocket,
      sendSelectSource,
      sendViewSource,
      sendFrequencyRange,
      sendSettings,
      requestNextPausedFrame,
    },
    middleware,
    { presentationController },
  ] = await Promise.all([
    import("@n-apt/redux/store"),
    import("@n-apt/redux/thunks/websocketThunks"),
    import("@n-apt/redux/middleware/websocketMiddleware"),
    import("@n-apt/app/infrastructure/streams/sourcePresentationController"),
  ]);
  const { getManagedStreamDebugSnapshot } = middleware;
  const dispatch = store.dispatch as AppDispatch;
  let connected = false;

  const autoSelectCurrentSource = async () => {
    const state = store.getState();
    const initialSelection = resolveInitialSourceSelection({
      activeSourceId: state.websocket.activeSourceId ?? "",
      storedSourceId: null,
      sources: state.websocket.sources,
    });
    if (!initialSelection.selectedSourceId) return;
    dispatch(setSelectedSourceId(initialSelection.selectedSourceId));
    dispatch(
      setSelectionIntentSourceId(initialSelection.selectionIntentSourceId),
    );
    if (initialSelection.selectedSourceId !== state.websocket.activeSourceId) {
      await dispatch(sendSelectSource(initialSelection.selectedSourceId));
    }
    // Keep the integration client’s presentation controller aligned with the
    // initial tab-local selection. Selecting the backend source alone does not
    // issue the subscriber-scoped view handoff used by the live UI.
    await dispatch(sendViewSource(initialSelection.selectedSourceId));
  };

  const harness: LiveReduxStreamHarness = {
    async connect() {
      const { token, aesKey } = await authenticate(backendUrl, password);
      sessionToken = token;
      const wsUrl = `${backendUrl.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(token)}`;
      await dispatch(connectWebSocket({ url: wsUrl, aesKey }));
      await harness.waitFor(
        () => store.getState().websocket,
        (state) =>
          state.isConnected &&
          state.sources.length > 0 &&
          (!options.hardwareSimulation ||
            state.sources.some((source) => source.id === "rtl-sdr-00000001")),
      );
      if (options.autoSelectInitialSource !== false) {
        await autoSelectCurrentSource();
      }
      connected = true;
    },

    async selectSource(sourceId) {
      if (!connected)
        throw new Error("connect() must run before selectSource()");
      await dispatch(sendSelectSource(sourceId));
      await harness.waitFor(
        () => store.getState().websocket,
        (state) => {
          const source = state.sources.find(
            (candidate) => candidate.id === sourceId,
          );
          const isTx =
            source?.id === "mock-tx" ||
            source?.kind === "mock_tx" ||
            source?.capability === "tx";
          const modeTransport =
            state.sourceTransportByMode?.[isTx ? "tx" : "rx"];
          return (
            state.activeSourceId === sourceId &&
            (state.sourceStatuses[sourceId] === "standby" ||
              state.sourceStatuses[sourceId] === "receiving" ||
              state.sourceStatuses[sourceId] === "transmitting" ||
              modeTransport?.sourceId === sourceId)
          );
        },
      );
    },

    async viewSource(sourceId) {
      if (!connected) throw new Error("connect() must run before viewSource()");
      dispatch(setSelectedSourceId(sourceId));
      await dispatch(sendViewSource(sourceId));
      await harness.waitFor(
        () => harness.snapshot(),
        (snapshot) =>
          snapshot.selectedSourceId === sourceId &&
          snapshot.presentationTarget.sourceId === sourceId,
      );
    },

    async setPaused(paused, sourceId) {
      if (!connected) throw new Error("connect() must run before setPaused()");
      const websocketState = store.getState().websocket;
      const pauseAction = buildPauseDispatchPayload(
        websocketState,
        paused,
        sourceId,
      );
      const effectiveSourceId = pauseAction.payload.sourceId;
      if (effectiveSourceId === "mock-tx") {
        throw new Error(
          "Tx transmit/stop is global; use setTransmit() instead of local pause",
        );
      }
      dispatch(pauseAction);
      const pauseMode = "rx" as const;
      await harness.waitFor(
        () => harness.snapshot(),
        () =>
          paused
            ? presentationController.getSlot(effectiveSourceId, pauseMode)
                ?.phase === "paused"
            : presentationController.getSlot(effectiveSourceId, pauseMode)
                ?.phase !== "paused",
      );
    },

    async requestNextStandbyFrame(requestOptions) {
      if (!connected) {
        throw new Error("connect() must run before requestNextStandbyFrame()");
      }
      const state = store.getState();
      await dispatch(
        requestNextPausedFrame(
          requestOptions ?? {
            sourceId: "mock-tx",
            txSettings: {
              centerFrequencyHz: state.spectrum?.txCenterFrequencyHz ?? null,
              bandwidthHz: state.spectrum?.txSampleRateHz ?? null,
              sampleRateHz: state.spectrum?.txSampleRateHz ?? null,
              powerDbm: state.spectrum?.txPowerDbm ?? null,
              txSignal: state.spectrum?.txSignal ?? null,
              txIfftSize: state.spectrum?.txIfftSize ?? null,
            },
          },
        ),
      );
    },

    async setTransmit(enabled, sourceId = "mock-tx") {
      if (!connected)
        throw new Error("connect() must run before setTransmit()");
      dispatch({
        type: "websocket/sendMessage",
        payload: {
          type: "status",
          data: {
            status: enabled ? "transmitting" : "standby",
            txDevice: sourceId,
            serialNumber: sourceId,
            txSignal: "wifi",
            txSafetyEnabled: false,
            txIfftSize: 1024,
          },
        },
      });
      await harness.waitFor(
        () => store.getState().websocket,
        (state) =>
          enabled
            ? state.sourceStatuses[sourceId] === "transmitting"
            : state.sourceStatuses[sourceId] === "standby" ||
              state.sourceStatuses[sourceId] === "receiving",
      );
      if (!enabled) {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const response = await requestJson(`${backendUrl}/status`);
          const source = response.json?.status?.sources?.find(
            (candidate: SourceInfo) => candidate.id === sourceId,
          );
          if (
            response.status === 200 &&
            (source?.status === "standby" || source?.status === "connected")
          ) {
            return;
          }
          await sleep(50);
        }
        throw new Error(`Backend did not confirm Tx stopped for ${sourceId}`);
      }
    },

    async simulateHardwarePresence(present) {
      if (!options.hardwareSimulation) {
        throw new Error("hardware simulation is not enabled for this harness");
      }
      const response = await requestJson(
        `${backendUrl}/api/debug/hardware-simulation?token=${encodeURIComponent(sessionToken ?? "")}`,
        "POST",
        { present },
      );
      if (response.status < 200 || response.status >= 300) {
        throw new Error(
          `hardware simulation request failed: ${response.status}`,
        );
      }
      await harness.waitFor(
        () => store.getState().websocket,
        (state) =>
          state.activeSourceId === (present ? "rtl-sdr-00000001" : "mock-apt"),
        30_000,
      );
      if (options.autoSelectInitialSource !== false) {
        await autoSelectCurrentSource();
      }
    },

    async setFftSize(fftSize, timeoutMs = 15_000) {
      await dispatch(sendSettings({ fftSize }));
      await harness.waitFor(
        () => store.getState(),
        (state) =>
          state.spectrum?.fftSize === fftSize ||
          state.websocket.sdrSettings?.fft?.default_size === fftSize ||
          state.websocket.sources.some(
            (source) =>
              source.id === state.websocket.activeSourceId &&
              source.sdr.settings.fft_size === fftSize,
          ),
        timeoutMs,
      );
    },

    async retuneCenterFrequency(centerHz) {
      const state = store.getState();
      const activeSource = state.websocket.sources.find(
        (source) => source.id === state.websocket.activeSourceId,
      );
      const sampleRateHz = activeSource?.sdr.settings.sample_rate ?? 3_200_000;
      const range = {
        min: Math.round(centerHz - sampleRateHz / 2),
        max: Math.round(centerHz + sampleRateHz / 2),
      };
      const previousSequence = harness.snapshot().rxPresentation.sequence ?? 0;
      const startedAt = performance.now();

      // This is the same UI -> Redux -> transport boundary used by the VFO
      // route: update the local view immediately, then send the tuned range.
      dispatch(setFrequencyRange(range));
      await dispatch(sendFrequencyRange(range));
      await harness.waitFor(
        () => harness.snapshot(),
        (snapshot) =>
          snapshot.rxPresentation.sourceId === state.websocket.activeSourceId &&
          snapshot.rxPresentation.sequence !== null &&
          snapshot.rxPresentation.sequence > previousSequence &&
          snapshot.rxPresentation.frameStatus !== "stale" &&
          snapshot.rxPresentation.hasFrame &&
          snapshot.rxPresentation.centerFrequencyHz !== null &&
          Math.abs(snapshot.rxPresentation.centerFrequencyHz - centerHz) <= 10,
      );

      return performance.now() - startedAt;
    },

    async quiesce(timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      // A request_next_frame answer is a whole epoch away: the backend opens a
      // stream, publishes one frame and can be superseded by the next request.
      // Requiring a sustained quiet window rather than two adjacent polls keeps
      // a straggler from that request out of the next scenario.
      const requiredStableMs = 300;
      let previousTopology: string | null = null;
      let stableSince = 0;
      while (Date.now() < deadline) {
        const snapshot = harness.snapshot();
        const subscriptionsOpen =
          !snapshot.managed.rx.subscribePending &&
          !snapshot.managed.tx.subscribePending;
        // Deliberately excludes frame sequences: a streaming source advances
        // them forever without the topology changing.
        const topology = JSON.stringify({
          rxEpoch: snapshot.managed.rx.streamEpoch,
          txEpoch: snapshot.managed.tx.streamEpoch,
          target: snapshot.presentationTarget,
          phase: snapshot.lifecycle.phase,
        });
        const now = Date.now();
        if (subscriptionsOpen && topology === previousTopology) {
          if (now - stableSince >= requiredStableMs) return;
        } else {
          stableSince = now;
        }
        previousTopology = topology;
        await sleep(pollIntervalMs);
      }
      throw new Error(
        "Timed out waiting for the live stream harness to quiesce",
      );
    },

    async waitFor(read, predicate, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      let value = await read();
      while (!predicate(value) && Date.now() < deadline) {
        await sleep(pollIntervalMs);
        value = await read();
      }
      if (!predicate(value)) {
        throw new Error(
          `Timed out waiting for live Redux state: ${JSON.stringify(value)}`,
        );
      }
      return value;
    },

    snapshot() {
      const state = store.getState().websocket;
      const managed = getManagedStreamDebugSnapshot();
      const slotFrameSnapshot = (
        sourceId: string | null,
        mode: "rx" | "tx",
      ): LiveFrameSnapshot => {
        const slot = sourceId
          ? presentationController.getSlot(sourceId, mode)
          : null;
        return frameSnapshot(
          slot?.liveFrameRef.current ?? slot?.frozenFrame?.frame ?? null,
        );
      };
      const lastPresentedTxSourceId =
        managed.tx.sourceId ??
        Array.from(presentationController.getAllSlots().values())
          .reverse()
          .find(
            (slot) =>
              slot.key.mode === "tx" &&
              (slot.liveFrameRef.current !== null || slot.frozenFrame !== null),
          )?.key.sourceId ??
        null;

      const globalActiveSourceId = state.activeSourceId;
      const globalActiveSource = state.sources.find(
        (source) => source.id === globalActiveSourceId,
      );
      const rxPresentationSourceId =
        managed.rx.sourceId ?? state.activeSourceId ?? null;
      const presentation = presentationController.getActivePresentation();
      const presentationSourceId =
        presentation.sourceId || rxPresentationSourceId || globalActiveSourceId;
      const presentationSource = state.sources.find(
        (source) => source.id === presentationSourceId,
      );
      const presentationMode = presentation.sourceId
        ? presentation.mode
        : resolvePausePresentationMode(
            presentationSource ?? globalActiveSource,
          );
      const activeSlot = presentationSourceId
        ? presentationController.getSlot(presentationSourceId, presentationMode)
        : null;
      const trackedSourceIds = [
        ...new Set(
          [
            ...state.sources.map((source) => source.id),
            globalActiveSourceId,
            managed.rx.sourceId,
            managed.tx.sourceId,
          ].filter(
            (value): value is string =>
              typeof value === "string" && value.length > 0,
          ),
        ),
      ];
      const sourcePause = Object.fromEntries(
        trackedSourceIds.map((sourceKey) => {
          const source = state.sources.find(
            (candidate) => candidate.id === sourceKey,
          );
          return [
            sourceKey,
            source?.paused === true ||
              (state.isPaused && globalActiveSourceId === sourceKey),
          ];
        }),
      );
      const hasTargetFrozenFrame =
        !!presentationSourceId &&
        (presentationController.getFrozenFrame(presentationSourceId, "rx") !==
          null ||
          presentationController.getFrozenFrame(presentationSourceId, "tx") !==
            null ||
          presentationController.getSlot(presentationSourceId, "rx")?.phase ===
            "paused" ||
          presentationController.getSlot(presentationSourceId, "tx")?.phase ===
            "paused");
      const deviceStatus = presentationSourceId
        ? (state.sourceStatuses[presentationSourceId] ??
          presentationSource?.status ??
          null)
        : null;
      const liveFrameSnapshot = frameSnapshot(
        activeSlot?.liveFrameRef.current ??
          activeSlot?.frozenFrame?.frame ??
          null,
      );
      const isPresentedTxStandby =
        presentationMode === "tx" &&
        (deviceStatus === "standby" ||
          activeSlot?.phase === "standby" ||
          liveFrameSnapshot.frameStatus === "standby" ||
          liveFrameSnapshot.isTxPreview);
      const sourceTransport = selectSourceTransportForMode(
        presentationMode,
        state.sourceTransportByMode,
      );
      const sourceReadiness = selectSourceFrameReadinessForMode(
        presentationMode,
        state.sourceFrameReadinessByMode,
      );
      const lifecycleResult = resolveLiveSourceLifecycle({
        selectedSourceId: presentationSourceId,
        activeSourceId: presentationSourceId,
        transportSourceId: sourceTransport?.sourceId ?? null,
        transportPhase: sourceTransport?.phase ?? "idle",
        transportError: sourceTransport?.error ?? null,
        hasValidFrame:
          hasTargetFrozenFrame ||
          isCurrentSourceFrameReady({
            selectedSourceId: presentationSourceId,
            activeSourceId: presentationSourceId,
            readiness: sourceReadiness,
          }) ||
          liveFrameSnapshot.hasFrame,
        deviceStatus,
        isLive: true,
        isConnected: state.isConnected,
        connectionStatus: state.connectionStatus,
        hasConnectedOnce: state.hasConnectedOnce,
        isStandby:
          isPresentedTxStandby ||
          (presentationMode === "tx" && activeSlot?.phase === "paused"),
        readinessSequence: sourceReadiness?.sequence ?? null,
        readiness: sourceReadiness,
        presentedSourceId: liveFrameSnapshot.sourceId,
      });
      const controlPlaneUnavailable = isControlPlaneUnavailable({
        isConnected: state.isConnected,
        connectionStatus: state.connectionStatus,
        hasConnectedOnce: state.hasConnectedOnce,
        transportPhase: sourceTransport?.phase,
      });

      return {
        hasConnectedOnce: state.hasConnectedOnce,
        sourcePause,
        presentationTarget: {
          ...presentationController.getActivePresentation(),
        },
        presentationPhase:
          presentationSourceId && activeSlot
            ? {
                sourceId: presentationSourceId,
                mode: presentationMode,
                phase: activeSlot.phase,
              }
            : null,
        lifecycle: {
          phase: lifecycleResult.phase,
          controlPlaneUnavailable,
          placeholderReason:
            lifecycleResult.placeholder?.kind === "error"
              ? lifecycleResult.placeholder.reason
              : null,
          placeholderKind: lifecycleResult.placeholder?.kind ?? null,
        },
        redux: {
          isConnected: state.isConnected,
          connectionStatus: state.connectionStatus,
          hasConnectedOnce: state.hasConnectedOnce,
          isPaused: state.isPaused,
          activeSourceId: state.activeSourceId,
          activeSourceMode: state.activeSourceMode,
          deviceState: state.deviceState,
          sourceTransportByMode: state.sourceTransportByMode,
          sourceFrameReadinessByMode: state.sourceFrameReadinessByMode,
          sources: state.sources,
          sourceStatuses: state.sourceStatuses,
          error: state.error,
        },
        selectedSourceId:
          store.getState().sourceSelection.selectedSourceId || null,
        managed,
        liveFrame: liveFrameSnapshot,
        rxPresentation: slotFrameSnapshot(rxPresentationSourceId, "rx"),
        rxPresentationPhase: rxPresentationSourceId
          ? (presentationController.getSlot(rxPresentationSourceId, "rx")
              ?.phase ?? null)
          : null,
        txPresentation: slotFrameSnapshot(lastPresentedTxSourceId, "tx"),
      };
    },

    close() {
      // Graceful disconnect first: routes through the middleware's cleanup
      // path (control socket close + multiplexed-transport dispose) instead
      // of leaving sockets open that keep the jest event loop alive after
      // the suite finishes.
      try {
        store.dispatch(disconnectWebSocket());
        // Block past the middleware's DISCONNECT_GRACE_MS (150 ms) so
        // cleanupSocket() has run before we tear down child processes.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      } catch {
        // Store may already be torn down in double-invoked test lifecycles.
      }
      middleware.resetWebSocketMiddlewareState();
      (globalThis as any).WebSocket = originalWebSocket;
      if (typeof window !== "undefined") {
        (window as any).WebSocket = originalWebSocket;
      }
      // These are throwaway per-test processes: terminate deterministically
      // so a slow SIGTERM shutdown can never strand a backend holding real
      // USB handles (which stalls the next run's device enumeration).
      backendProcess?.kill("SIGKILL");
      redisProcess?.kill("SIGKILL");
      if (temporaryRedisDirectory) {
        rmSync(temporaryRedisDirectory, { recursive: true, force: true });
      }
    },
  };

  return harness;
};
