/**
 * The single source of truth for source duplex capabilities and the status the
 * visualizer is currently presenting. Rx and Tx are represented by explicit
 * backend statuses; capability and UI binding must not invent a second mode.
 */
export type SourceDuplexMode = "simplex" | "half_duplex" | "duplex";
export type ActiveDuplexMode = "rx" | "tx" | "rx_tx";
export type SourceViewMode = "rx" | "tx";

export type SourceModeAction =
  | "clear_tx_binding"
  | "pause_rx"
  | "bind_tx"
  | "enter_tx_standby"
  | "request_rx_mode"
  | "request_rx_frame"
  | "request_tx_frame"
  | "request_tx_preview";

export interface SourceModeSource {
  id?: string | null;
  capability?: string | null;
  kind?: string | null;
  duplex_mode?: string | null;
  active_duplex_mode?: string | null;
  active_duplex_modes?: string | string[] | null;
  status?: string | null;
  paused?: boolean | null;
}

export interface SourceModeManagementInput {
  source?: SourceModeSource | null;
  txBindingSourceId?: string | null;
  txPreviewSourceId?: string | null;
}

export interface SourceModeManagement {
  sourceId: string | null;
  duplexMode: SourceDuplexMode;
  activeDuplexMode: ActiveDuplexMode;
  viewMode: SourceViewMode;
  isRxMode: boolean;
  isTxMode: boolean;
  isRxPaused: boolean;
  isTxStandby: boolean;
  canReceive: boolean;
  canTransmit: boolean;
  shouldShowTxControls: boolean;
  shouldRequestRxFrame: boolean;
  shouldRequestTxPreview: boolean;
}

/** Starting TX requires an active Tx-suite binding; stopping is always allowed. */
export const canToggleTransmitMode = ({
  nextEnabled,
  sourceId,
  txBindingSourceId,
  txPreviewSourceId,
}: {
  nextEnabled: boolean;
  sourceId: string;
  txBindingSourceId?: string | null;
  txPreviewSourceId?: string | null;
}): boolean =>
  !nextEnabled ||
  txBindingSourceId === sourceId ||
  txPreviewSourceId === sourceId;

const normalizeToken = (value: unknown): string =>
  typeof value === "string"
    ? value.trim().toLowerCase().replace(/-/g, "_")
    : "";

/** A source can continue feeding the stream while the control socket catches up. */
export const isSourceStreamAvailable = (status: unknown): boolean =>
  ["connected", "loading", "receiving", "streaming", "transmitting", "standby", "paused"].includes(
    normalizeToken(status),
  );

/**
 * Whether the managed Rx transport must stay subscribed for a source.
 *
 * Deliberately wider than `isSourceStreamAvailable`: backend acquisition is
 * subscriber-driven, so dropping the last subscriber on a `stale` device idles
 * acquisition and the device can never produce the fresh frame that would clear
 * the stale state — a livelock the UI reports as a permanent Loading
 * placeholder. Hold the transport open instead and let the lifecycle placeholder
 * cover the canvas until the backend recovers.
 *
 * `isSourceStreamAvailable` itself must NOT treat `stale` as available: its
 * callers use it to mean "a usable stream exists right now", and a stale device
 * flipping that to true would suppress the loading placeholder over a dead
 * canvas.
 */
export const shouldHoldSourceSubscription = (status: unknown): boolean =>
  isSourceStreamAvailable(status) || normalizeToken(status) === "stale";

/**
 * A disconnected source can reappear with the same serial-derived id. Drop
 * its subscriber-local pause bit when the backend removes it, so reconnect is
 * an automatic resume rather than a hidden paused subscription.
 */
export const pruneRemovedSourcePauseState = (
  previousSources: ReadonlyArray<{ id: string }>,
  nextSources: ReadonlyArray<{ id: string }>,
  pauseState: Map<string, boolean>,
): void => {
  const nextIds = new Set(nextSources.map((source) => source.id));
  for (const source of previousSources) {
    if (!nextIds.has(source.id)) pauseState.delete(source.id);
  }
};

export const isSourcePresentationConnected = ({
  controlConnected,
  sourceStatus,
  sourceTransportReady,
  hasFrame,
}: {
  controlConnected: boolean;
  sourceStatus?: unknown;
  sourceTransportReady?: boolean;
  hasFrame?: boolean;
}): boolean =>
  controlConnected ||
  isSourceStreamAvailable(sourceStatus) ||
  sourceTransportReady === true ||
  hasFrame === true;

export const normalizeSourceDuplexMode = (
  value: unknown,
): SourceDuplexMode => {
  const normalized = normalizeToken(value);
  if (normalized === "half_duplex" || normalized === "half") {
    return "half_duplex";
  }
  if (
    normalized === "duplex" ||
    normalized === "full_duplex" ||
    normalized === "full"
  ) {
    return "duplex";
  }
  return "simplex";
};

const isTxOnlySource = (source: SourceModeSource): boolean => {
  const capability = normalizeToken(source.capability);
  const kind = normalizeToken(source.kind);
  return (
    capability === "tx" ||
    kind === "mock_tx" ||
    (capability === "mock" && kind.includes("tx"))
  );
};

const sourceCanReceive = (source: SourceModeSource): boolean => {
  const capability = normalizeToken(source.capability);
  return capability === "rx" || capability === "tx_rx" || capability === "mock";
};

const sourceCanTransmit = (source: SourceModeSource): boolean => {
  const capability = normalizeToken(source.capability);
  return capability === "tx" || capability === "tx_rx" || isTxOnlySource(source);
};

const normalizeActiveDuplexMode = (
  value: unknown,
): ActiveDuplexMode | null => {
  const normalized = normalizeToken(value).replace(/\s*\+\s*/g, "_");
  if (normalized === "rx" || normalized === "receive") return "rx";
  if (normalized === "tx" || normalized === "transmit") return "tx";
  if (
    normalized === "rx_tx" ||
    normalized === "tx_rx" ||
    normalized === "receive_transmit" ||
    normalized === "transmit_receive"
  ) {
    return "rx_tx";
  }
  return null;
};

const resolveExplicitActiveDuplexMode = (
  source: SourceModeSource,
): ActiveDuplexMode | null => {
  const explicit = normalizeActiveDuplexMode(source.active_duplex_mode);
  if (explicit) return explicit;

  const modes = Array.isArray(source.active_duplex_modes)
    ? source.active_duplex_modes
    : typeof source.active_duplex_modes === "string"
      ? source.active_duplex_modes.split(/[\s,]+/)
      : [];
  const normalizedModes = new Set(
    modes
      .map((mode) => normalizeActiveDuplexMode(mode))
      .filter((mode): mode is ActiveDuplexMode => mode !== null),
  );
  if (normalizedModes.has("rx_tx")) return "rx_tx";
  if (normalizedModes.has("tx")) return "tx";
  if (normalizedModes.has("rx")) return "rx";
  return null;
};

export const resolveSourceModeManagement = ({
  source,
  txBindingSourceId,
  txPreviewSourceId,
}: SourceModeManagementInput): SourceModeManagement => {
  const resolvedSource = source ?? {};
  const duplexMode = normalizeSourceDuplexMode(resolvedSource.duplex_mode);
  const canReceive = sourceCanReceive(resolvedSource);
  const canTransmit = sourceCanTransmit(resolvedSource);
  const status = normalizeToken(resolvedSource.status);
  const explicitActiveMode = resolveExplicitActiveDuplexMode(resolvedSource);
  const isBoundToTx =
    !!resolvedSource.id &&
    (resolvedSource.id === txBindingSourceId ||
      resolvedSource.id === txPreviewSourceId);
  const isTxStatus = status === "standby" || status === "transmitting";
  const isTransmitting = status === "transmitting";
  const isTxPreviewSelected =
    !!resolvedSource.id && resolvedSource.id === txPreviewSourceId;
  const backendConfirmsRx =
    explicitActiveMode === "rx" ||
    (!isTransmitting &&
      !(duplexMode === "duplex" && explicitActiveMode === "rx_tx") &&
      (status === "receiving" ||
        status === "streaming" ||
        (status === "paused" && !isTxPreviewSelected)));
  const viewMode: SourceViewMode =
    isTxOnlySource(resolvedSource) ||
    (!backendConfirmsRx &&
      (isBoundToTx ||
        (status !== "receiving" &&
          status !== "paused" &&
          explicitActiveMode === "tx") ||
        isTxStatus))
      ? "tx"
      : "rx";

  const activeDuplexMode =
    status === "receiving" || status === "paused"
      ? "rx"
      : explicitActiveMode ??
        (isTxStatus || isBoundToTx
          ? "tx"
          : duplexMode === "duplex" && canReceive && canTransmit
            ? "rx_tx"
            : "rx");
  const isRxMode = viewMode === "rx";
  const isTxMode = viewMode === "tx";
  const isRxPaused =
    isRxMode &&
    (resolvedSource.paused === true || status === "paused");
  const isTxStandby = isTxMode && !isTransmitting;

  return {
    sourceId: resolvedSource.id ?? null,
    duplexMode,
    activeDuplexMode,
    viewMode,
    isRxMode,
    isTxMode,
    isRxPaused,
    isTxStandby,
    canReceive,
    canTransmit,
    shouldShowTxControls: isTxMode && canTransmit,
    shouldRequestRxFrame: isRxMode && canReceive,
    shouldRequestTxPreview: isTxMode && canTransmit && !isTransmitting,
  };
};

export const resolveSourceModeTransition = ({
  sourceId,
  duplexMode,
  fromMode,
  toMode,
}: {
  sourceId: string;
  duplexMode: SourceDuplexMode;
  fromMode: SourceViewMode;
  toMode: SourceViewMode;
}): {
  sourceId: string;
  fromMode: SourceViewMode;
  toMode: SourceViewMode;
  actions: SourceModeAction[];
} => {
  if (fromMode === toMode) {
    return { sourceId, fromMode, toMode, actions: [] };
  }

  if (toMode === "rx") {
    // A half-duplex device stopped Rx to transmit, so returning to Rx lands on
    // a held pause: the client owns that latch and surfaces it as "Resume Rx"
    // plus the paused banner. Resuming here instead paints a live-looking Rx
    // over a stream the device has not restarted yet.
    return {
      sourceId,
      fromMode,
      toMode,
      actions: [
        "clear_tx_binding",
        ...(duplexMode === "half_duplex" ? ["pause_rx" as const] : []),
        "request_rx_mode",
        "request_rx_frame",
      ],
    };
  }

  return {
    sourceId,
    fromMode,
    toMode,
    actions: [
      ...(duplexMode === "half_duplex" ? ["pause_rx" as const] : []),
      "bind_tx",
      "enter_tx_standby",
      "request_tx_preview",
    ],
  };
};

export const resolveTxStopTransition = ({
  sourceId,
  duplexMode,
}: {
  sourceId: string;
  duplexMode: SourceDuplexMode;
}): {
  sourceId: string;
  fromMode: "tx";
  toMode: "tx";
  actions: ["enter_tx_standby"];
} => {
  // Stopping transmission changes the Tx activity state, not the selected
  // source view. Keep the mode bound to Tx so its final I/Q frame remains
  // visible until the user explicitly switches back to Rx.
  void duplexMode;
  return {
    sourceId,
    fromMode: "tx",
    toMode: "tx",
    actions: ["enter_tx_standby"],
  };
};

export const shouldUseSourceOwnedTxPreview = ({
  isTxPreviewStandby,
  isSwitchingLiveSource,
}: {
  isTxPreviewStandby: boolean;
  isSwitchingLiveSource: boolean;
}): boolean => isTxPreviewStandby || isSwitchingLiveSource;

export const shouldRetainTxStandbyAfterStop = ({
  isTransmitting,
  isHalfDuplex,
  isTxMode,
}: {
  isTransmitting: boolean;
  isHalfDuplex: boolean;
  isTxMode: boolean;
}): boolean => isTransmitting && isHalfDuplex && isTxMode;
