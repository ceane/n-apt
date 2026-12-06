import React from "react";
import type { IqRawFrame } from "@n-apt/consts/schemas/websocket";
import {
  setFftFrameRate,
  setSdrSettingsBundle,
  setTemporalResolution,
  useAppDispatch,
  useAppSelector,
} from "@n-apt/redux";
import { sourceBindingKey } from "@n-apt/redux/slices/sourceRoutingSlice";
import { getLogicalMaxFrameRate } from "@n-apt/math/signals";
import { useDemod } from "@n-apt/demodulation/context/DemodContext";
import { useSpectrumStore } from "@n-apt/spectrum/public/useSpectrumStore";
import {
  appendCaptureQualityFrameWindow,
  DEMODULATION_QUALITY_PROFILE,
  evaluateCaptureQuality,
  getCaptureQualityFrameWindow,
  rememberCaptureQualityFrameWindow,
  type CaptureQualityFrame,
} from "@n-apt/features/capture/quality";
import {
  DEMOD_MIN_FFT_SIZE,
  DEMOD_REQUIRED_TEMPORAL_RESOLUTION,
  resolveDemodFftSizeOptions,
} from "@n-apt/demodulation/utils/demodQuality";
import { subscribeRawIqFrameArrivals } from "@n-apt/app/infrastructure/visualization/frameArrivalRuntime";
import { resolveSourceDisplaySampleRate } from "@n-apt/app/infrastructure/visualization/sourceSignalDisplay";

const QUALITY_FRAME_PUBLISH_INTERVAL_MS = 100;
const QUALITY_DELIVERY_WARNING_DELAY_MS = 400;

const toCaptureQualityFrame = ({
  value,
  selectedSourceId,
  sourceStatus,
  fftSize,
  fftWindow,
}: {
  value: unknown;
  selectedSourceId: string;
  sourceStatus: string | null;
  fftSize: number | undefined;
  fftWindow: string | undefined;
}): CaptureQualityFrame | null => {
  if (!value || typeof value !== "object") return null;
  const frame = value as Partial<IqRawFrame>;
  if (
    frame.type !== "spectrum" ||
    frame.data_type !== "iq_raw" ||
    !(frame.iq_data instanceof Uint8Array) ||
    frame.iq_data.byteLength < 4 ||
    frame.iq_data.byteLength % 2 !== 0 ||
    frame.source_id !== selectedSourceId ||
    !Number.isSafeInteger(frame.stream_epoch) ||
    !Number.isSafeInteger(frame.sequence) ||
    !Number.isFinite(frame.sample_rate) ||
    !Number.isFinite(frame.center_frequency_hz) ||
    !Number.isInteger(fftSize) ||
    !fftWindow
  ) {
    return null;
  }

  const status = frame.frame_status ?? sourceStatus;
  if (
    frame.is_fresh === false ||
    (status !== "receiving" && status !== "streaming")
  ) {
    return null;
  }

  const receivedAtMs = Date.now();
  return {
    receivedAtMs,
    sourceId: selectedSourceId,
    streamEpoch: frame.stream_epoch!,
    sequence: frame.sequence!,
    timestampMs:
      typeof frame.timestamp === "number" && Number.isFinite(frame.timestamp)
        ? frame.timestamp
        : receivedAtMs,
    status: "receiving",
    sampleRateHz: frame.sample_rate!,
    centerFrequencyHz: frame.center_frequency_hz!,
    fftSize: fftSize!,
    window: fftWindow,
    acquiredSampleCount: frame.iq_data.byteLength / 2,
    rawIqByteCount: frame.iq_data.byteLength,
  };
};

export interface DemodReadinessNodeData {
  sourceRole?: "rx" | "tx";
  sourceBindingGroup?: string;
  demodRuleSet?: "fm" | "reference-capture";
}

export const useDemodReadinessPolicy = (data: DemodReadinessNodeData) => {
  const dispatch = useAppDispatch();
  const { setDemodQualityStatus } = useDemod();
  const spectrum = useAppSelector((state) => state.spectrum);
  const sourceMode = useAppSelector((state) => state.waterfall.sourceMode);
  const activePlaybackMetadata = useAppSelector(
    (state) => state.waterfall.activePlaybackMetadata,
  );
  const loadedFileMetadata = useAppSelector(
    (state) => state.waterfall.loadedFileMetadata,
  );
  const activeSourceId = useAppSelector(
    (state) => state.websocket.activeSourceId,
  );
  const roleSource = useAppSelector((state) => {
    const sourceId =
      data.sourceRole && data.sourceBindingGroup
        ? state.sourceRouting.bindings[
            sourceBindingKey(data.sourceBindingGroup, data.sourceRole)
          ]
        : state.websocket.activeSourceId;
    return (state.websocket.sources ?? []).find(
      (source) => source.id === sourceId,
    );
  });
  const sourceStatus = useAppSelector((state) =>
    roleSource
      ? state.websocket.sourceStatuses?.[roleSource.id] ?? roleSource.status
      : null,
  );
  const appliedStreamOptions = useAppSelector((state) =>
    roleSource
      ? state.websocket.appliedStreamOptionsBySource[roleSource.id]
      : undefined,
  );
  const {
    wsConnection,
    manualVisualizerPaused,
    selectedSourceId,
    setVisualizerPause,
    toggleVisualizerPause,
  } = useSpectrumStore();
  const websocketPaused = useAppSelector(
    (state) => state.websocket.isPaused,
  );
  const sourceReceiving =
    sourceStatus === "receiving" || sourceStatus === "streaming";
  const sourcePaused = Boolean(
    roleSource &&
      (roleSource.paused ||
        sourceStatus === "paused" ||
        (roleSource.id === selectedSourceId && manualVisualizerPaused) ||
        (roleSource.id === activeSourceId && websocketPaused)),
  );
  const resumeTargetSourceId = activeSourceId ?? selectedSourceId;
  const resumeSource = React.useCallback(() => {
    if (!resumeTargetSourceId) return;
    if (setVisualizerPause) {
      setVisualizerPause(false, resumeTargetSourceId, "rx");
    } else {
      toggleVisualizerPause(resumeTargetSourceId);
    }
  }, [
    resumeTargetSourceId,
    setVisualizerPause,
    toggleVisualizerPause,
  ]);

  const effectiveSdrSettings = React.useMemo(
    () => ({
      ...wsConnection.sdrSettings,
      ...roleSource?.sdr.settings,
      fft: roleSource?.sdr.settings?.fft ?? wsConnection.sdrSettings?.fft,
    }),
    [roleSource?.sdr.settings, wsConnection.sdrSettings],
  );
  const sourceSampleRate = resolveSourceDisplaySampleRate({
    roleSourceId: roleSource?.id,
    activeSourceId,
    localSampleRateHz: spectrum.sampleRateHz,
    liveSampleRateHz: spectrum.sampleRateHz,
    sourceSampleRateHz: roleSource?.sdr.settings?.sample_rate,
    fallbackSampleRateHz: spectrum.sampleRateHz,
  });
  const fileSampleRateHz =
    activePlaybackMetadata?.capture_sample_rate_hz ??
    loadedFileMetadata?.capture_sample_rate_hz ??
    loadedFileMetadata?.sample_rate_hz;
  const sourceSampleRateValue =
    sourceMode === "file" &&
    Number.isFinite(fileSampleRateHz) &&
    fileSampleRateHz! > 0
      ? fileSampleRateHz!
      : sourceSampleRate ?? spectrum.sampleRateHz ?? 3_200_000;

  const appliedRxOptions =
    appliedStreamOptions?.options.mode === "rx"
      ? appliedStreamOptions.options
      : null;
  const qualitySourceId = roleSource?.id;
  const qualityOptionsRevision = appliedStreamOptions?.optionsRevision;
  const qualityStreamEpoch = appliedStreamOptions?.streamEpoch;
  const qualityFftSize =
    appliedRxOptions?.fftSize ??
    roleSource?.sdr.settings.fft_size ??
    spectrum.fftSize;
  const qualityFftWindow =
    appliedRxOptions?.fftWindow ??
    roleSource?.sdr.settings.fft_window ??
    spectrum.fftWindow;
  const qualityFrameWindowScope = [
    qualitySourceId ?? "no-source",
    qualityOptionsRevision ?? "no-revision",
    qualityStreamEpoch ?? "no-epoch",
    qualityFftSize ?? "no-fft",
    qualityFftWindow,
  ].join(":");
  const initialQualityFrameWindow = getCaptureQualityFrameWindow(
    qualityFrameWindowScope,
  );
  const [qualityFrames, setQualityFrames] = React.useState<CaptureQualityFrame[]>(
    initialQualityFrameWindow,
  );
  const [qualityNowTimestampMs, setQualityNowTimestampMs] = React.useState(
    () => Date.now(),
  );
  const qualityFrameHistoryRef = React.useRef<CaptureQualityFrame[]>(
    initialQualityFrameWindow,
  );
  const qualityFrameHistoryScopeRef = React.useRef(qualityFrameWindowScope);
  const initialLatestQualityFrame =
    initialQualityFrameWindow[initialQualityFrameWindow.length - 1];
  const lastQualityFrameKeyRef = React.useRef<string | null>(
    initialLatestQualityFrame
      ? `${initialLatestQualityFrame.sourceId}:${initialLatestQualityFrame.streamEpoch}:${initialLatestQualityFrame.sequence}`
      : null,
  );
  const qualityFramePublishTimerRef = React.useRef<number | null>(null);
  const lastPublishedQualityStatusRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    if (qualityFrameHistoryScopeRef.current !== qualityFrameWindowScope) {
      qualityFrameHistoryScopeRef.current = qualityFrameWindowScope;
      qualityFrameHistoryRef.current = getCaptureQualityFrameWindow(
        qualityFrameWindowScope,
      );
      const latest =
        qualityFrameHistoryRef.current[
          qualityFrameHistoryRef.current.length - 1
        ];
      lastQualityFrameKeyRef.current = latest
        ? `${latest.sourceId}:${latest.streamEpoch}:${latest.sequence}`
        : null;
      setQualityFrames([...qualityFrameHistoryRef.current]);
      setQualityNowTimestampMs(Date.now());
    }

    if (
      data.sourceRole === "tx" ||
      !qualitySourceId ||
      sourceMode !== "live" ||
      sourcePaused ||
      !sourceReceiving
    ) {
      return;
    }

    const publishPendingFrames = () => {
      qualityFramePublishTimerRef.current = null;
      setQualityFrames([...qualityFrameHistoryRef.current]);
      setQualityNowTimestampMs(Date.now());
    };

    const unsubscribe = subscribeRawIqFrameArrivals((value) => {
      let appended = false;
      for (const frameValue of Array.isArray(value) ? value : [value]) {
        if (!frameValue || typeof frameValue !== "object") continue;
        const frame = frameValue as Partial<IqRawFrame>;
        if (
          qualityOptionsRevision !== undefined &&
          typeof frame.options_revision === "number" &&
          (frame.options_revision !== qualityOptionsRevision ||
            (qualityStreamEpoch !== undefined &&
              frame.stream_epoch !== qualityStreamEpoch))
        ) {
          continue;
        }

        const qualityFrame = toCaptureQualityFrame({
          value: frameValue,
          selectedSourceId: qualitySourceId,
          sourceStatus: "receiving",
          fftSize: qualityFftSize,
          fftWindow: qualityFftWindow,
        });
        if (!qualityFrame) continue;

        const key = `${qualityFrame.sourceId}:${qualityFrame.streamEpoch}:${qualityFrame.sequence}`;
        if (lastQualityFrameKeyRef.current === key) continue;
        lastQualityFrameKeyRef.current = key;
        qualityFrameHistoryRef.current = appendCaptureQualityFrameWindow(
          qualityFrameHistoryRef.current,
          qualityFrame,
        );
        appended = true;
      }
      if (!appended) return;

      rememberCaptureQualityFrameWindow(
        qualityFrameWindowScope,
        qualityFrameHistoryRef.current,
      );
      if (qualityFramePublishTimerRef.current === null) {
        qualityFramePublishTimerRef.current = window.setTimeout(
          publishPendingFrames,
          QUALITY_FRAME_PUBLISH_INTERVAL_MS,
        );
      }
    });

    return () => {
      unsubscribe();
      if (qualityFramePublishTimerRef.current !== null) {
        window.clearTimeout(qualityFramePublishTimerRef.current);
        qualityFramePublishTimerRef.current = null;
      }
    };
  }, [
    data.sourceRole,
    qualityFftSize,
    qualityFftWindow,
    qualityFrameWindowScope,
    qualityOptionsRevision,
    qualitySourceId,
    qualityStreamEpoch,
    sourceMode,
    sourcePaused,
    sourceReceiving,
  ]);

  React.useEffect(() => {
    const latestFrame = qualityFrames[qualityFrames.length - 1];
    if (!latestFrame || sourcePaused) return;
    let timeout: number | undefined;
    const checkFreshness = () => {
      window.clearTimeout(timeout);
      if (document.hidden) return;
      const history = qualityFrameHistoryRef.current;
      const latest = history[history.length - 1];
      if (!latest) return;
      const now = Date.now();
      const staleAtMs =
        (latest.receivedAtMs ?? latest.timestampMs) +
        DEMODULATION_QUALITY_PROFILE.maximumFrameGapMs +
        QUALITY_FRAME_PUBLISH_INTERVAL_MS;
      if (now < staleAtMs) {
        timeout = window.setTimeout(checkFreshness, staleAtMs - now);
      } else if (qualityNowTimestampMs < staleAtMs) {
        setQualityFrames([...history]);
        setQualityNowTimestampMs(now);
      }
    };
    checkFreshness();
    document.addEventListener("visibilitychange", checkFreshness);
    return () => {
      window.clearTimeout(timeout);
      document.removeEventListener("visibilitychange", checkFreshness);
    };
  }, [qualityFrames, qualityNowTimestampMs, sourcePaused]);

  const sourceMaxFrameRate =
    roleSource?.capabilities?.fft?.max_frame_rate ??
    getLogicalMaxFrameRate(
      sourceSampleRateValue,
      spectrum.fftSize,
      effectiveSdrSettings,
    );
  const demodQuality = React.useMemo(
    () =>
      evaluateCaptureQuality({
        profile: DEMODULATION_QUALITY_PROFILE,
        selectedSourceId: roleSource?.id ?? null,
        sourceMode,
        source: roleSource
          ? {
              id: roleSource.id,
              capability: roleSource.capability,
              isMock: Boolean(
                roleSource.is_mock || roleSource.capability === "mock",
              ),
              connected:
                Boolean(wsConnection.isConnected) &&
                sourceStatus !== "disconnected" &&
                sourceStatus !== "stale" &&
                sourceStatus !== "error",
              receiving: sourceReceiving,
              paused: sourcePaused,
              maxSampleRateHz:
                roleSource.capabilities?.max_sample_rate ??
                roleSource.sdr.max_sample_rate,
              minSampleRateHz:
                roleSource.sdr.settings.min_receive_sample_rate ?? undefined,
              fftSizes: roleSource.capabilities?.fft?.sizes,
              maxFrameRateHz: sourceMaxFrameRate,
            }
          : null,
        requested: {
          sampleRateHz: sourceSampleRate ?? undefined,
          fftSize: spectrum.fftSize,
          frameRateHz: spectrum.fftFrameRate,
          window: spectrum.fftWindow,
          temporalResolution: spectrum.displayTemporalResolution,
        },
        configured: {
          sampleRateHz:
            appliedRxOptions?.sampleRateHz ??
            roleSource?.sdr.settings.sample_rate,
          fftSize:
            appliedRxOptions?.fftSize ??
            roleSource?.sdr.settings.fft_size,
          frameRateHz:
            appliedRxOptions?.frameRate ??
            roleSource?.sdr.settings.frame_rate,
          window:
            appliedRxOptions?.fftWindow ??
            roleSource?.sdr.settings.fft_window,
          temporalResolution: spectrum.displayTemporalResolution,
        },
        frames: qualityFrames,
        nowTimestampMs: qualityNowTimestampMs,
      }),
    [
      appliedRxOptions,
      qualityFrames,
      qualityNowTimestampMs,
      roleSource,
      sourceMode,
      sourcePaused,
      sourceReceiving,
      sourceStatus,
      sourceMaxFrameRate,
      wsConnection.isConnected,
      sourceSampleRate,
      spectrum.fftSize,
      spectrum.fftFrameRate,
      spectrum.fftWindow,
      spectrum.displayTemporalResolution,
    ],
  );
  const qualityStatus = React.useMemo(
    () => ({ fit: demodQuality.fit, reasons: demodQuality.reasons }),
    [demodQuality.fit, demodQuality.reasons],
  );
  const latestQualityStatusRef = React.useRef(qualityStatus);
  latestQualityStatusRef.current = qualityStatus;
  const publishedQualityScopeRef = React.useRef(qualityFrameWindowScope);
  const qualitySourceAvailable =
    sourceReceiving &&
    !sourcePaused &&
    Boolean(wsConnection.isConnected);

  React.useEffect(() => {
    const publish = () => {
      const status = data.sourceRole === "tx" ? null : latestQualityStatusRef.current;
      const signature = JSON.stringify(status);
      if (lastPublishedQualityStatusRef.current === signature) return;
      lastPublishedQualityStatusRef.current = signature;
      setDemodQualityStatus(status);
    };

    const scopeChanged = publishedQualityScopeRef.current !== qualityFrameWindowScope;
    publishedQualityScopeRef.current = qualityFrameWindowScope;
    if (
      data.sourceRole === "tx" ||
      scopeChanged ||
      !qualitySourceAvailable ||
      qualityStatus.fit === "ready" ||
      lastPublishedQualityStatusRef.current === null
    ) {
      publish();
      return;
    }

    let timeout: number | undefined;
    const scheduleWarning = () => {
      window.clearTimeout(timeout);
      if (!document.hidden) {
        timeout = window.setTimeout(() => {
          if (!document.hidden) publish();
        }, QUALITY_DELIVERY_WARNING_DELAY_MS);
      }
    };
    scheduleWarning();
    document.addEventListener("visibilitychange", scheduleWarning);
    return () => {
      window.clearTimeout(timeout);
      document.removeEventListener("visibilitychange", scheduleWarning);
    };
  }, [
    data.sourceRole,
    qualityFrameWindowScope,
    qualitySourceAvailable,
    qualityStatus.fit,
    setDemodQualityStatus,
  ]);

  const correctionKeyRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    // Lossless is an app-side display policy and does not require a connected
    // receiver. Apply it as soon as the readiness node is present; hardware
    // settings below wait for a live, real RX source.
    if (
      spectrum.displayTemporalResolution !== DEMOD_REQUIRED_TEMPORAL_RESOLUTION
    ) {
      dispatch(setTemporalResolution(DEMOD_REQUIRED_TEMPORAL_RESOLUTION));
    }

    const canConfigureSource = Boolean(
      sourceMode === "live" &&
        activeSourceId &&
        roleSource?.id === activeSourceId &&
        roleSource.capability !== "mock" &&
        !roleSource.is_mock &&
        (roleSource.capability === "rx" ||
          roleSource.capability === "tx_rx") &&
        wsConnection.isConnected &&
        sourceStatus !== "disconnected" &&
        sourceStatus !== "stale" &&
        sourceStatus !== "error",
    );
    if (!canConfigureSource || !roleSource) {
      correctionKeyRef.current = null;
      return;
    }

    const capabilityFft = roleSource.capabilities?.fft;
    const configuredSizeMap =
      roleSource.sdr.settings.fft?.size_to_frame_rate ??
      wsConnection.sdrSettings?.fft?.size_to_frame_rate;
    const configuredSizes = configuredSizeMap
      ? Object.keys(configuredSizeMap)
          .map(Number)
          .filter((size) => Number.isSafeInteger(size) && size > 0)
      : [];
    const supportedFftSizes = resolveDemodFftSizeOptions({
      capabilitySizes: capabilityFft?.sizes,
      configuredSizes,
      defaultSize:
        roleSource.sdr.settings.fft?.default_size ??
        wsConnection.sdrSettings?.fft?.default_size,
      maximumSize:
        capabilityFft?.max_size ??
        roleSource.sdr.settings.fft?.max_size ??
        wsConnection.sdrSettings?.fft?.max_size,
    });
    const minimumFftSize =
      DEMODULATION_QUALITY_PROFILE.minimumConfiguredFftSize ??
      DEMOD_MIN_FFT_SIZE;
    const nextSupportedFftSize = supportedFftSizes.find(
      (size) => size >= minimumFftSize,
    );
    if (nextSupportedFftSize === undefined) return;

    const minimumFrameRate =
      DEMODULATION_QUALITY_PROFILE.minimumConfiguredFrameRateHz ?? 0;
    const preferredFrameRate =
      data.demodRuleSet === "fm"
        ? Math.max(minimumFrameRate, 60)
        : minimumFrameRate;
    const rateForSize =
      capabilityFft?.size_to_frame_rate?.[String(nextSupportedFftSize)] ??
      configuredSizeMap?.[String(nextSupportedFftSize)];
    const maximumFrameRate =
      rateForSize ??
      capabilityFft?.max_frame_rate ??
      roleSource.sdr.settings.max_frame_rate ??
      roleSource.sdr.settings.fft?.max_frame_rate ??
      wsConnection.sdrSettings?.fft?.max_frame_rate ??
      getLogicalMaxFrameRate(
        sourceSampleRateValue,
        nextSupportedFftSize,
        effectiveSdrSettings,
      );
    const targetFrameRate =
      maximumFrameRate >= preferredFrameRate
        ? preferredFrameRate
        : maximumFrameRate >= minimumFrameRate
          ? minimumFrameRate
          : null;
    const sourceKey = `${roleSource.id}:${nextSupportedFftSize}:${targetFrameRate ?? "no-frame-rate"}`;
    if (correctionKeyRef.current === sourceKey) return;

    const fftNeedsCorrection =
      spectrum.fftSize < minimumFftSize ||
      (roleSource.sdr.settings.fft_size ?? 0) < minimumFftSize;
    const frameRateNeedsCorrection =
      targetFrameRate !== null &&
      (spectrum.fftFrameRate < minimumFrameRate ||
        (roleSource.sdr.settings.frame_rate ?? 0) < minimumFrameRate ||
        (roleSource.sdr.settings.frame_rate ?? 0) < targetFrameRate ||
        (data.demodRuleSet === "fm" &&
          spectrum.fftFrameRate < preferredFrameRate));
    if (!fftNeedsCorrection && !frameRateNeedsCorrection) {
      correctionKeyRef.current = null;
      return;
    }
    if (correctionKeyRef.current === sourceKey) return;
    const settingsOverrides: { fftSize?: number; frameRate?: number } = {};

    if (fftNeedsCorrection) {
      dispatch(setSdrSettingsBundle({ fftSize: nextSupportedFftSize }));
      settingsOverrides.fftSize = nextSupportedFftSize;
    }
    if (frameRateNeedsCorrection && targetFrameRate !== null) {
      dispatch(setFftFrameRate(targetFrameRate));
      settingsOverrides.frameRate = targetFrameRate;
    }
    if (Object.keys(settingsOverrides).length > 0) {
      wsConnection.sendSettings(settingsOverrides);
    }
    correctionKeyRef.current = sourceKey;
  }, [
    activeSourceId,
    data.demodRuleSet,
    dispatch,
    effectiveSdrSettings,
    roleSource,
    sourceMode,
    sourceSampleRateValue,
    sourceStatus,
    spectrum.displayTemporalResolution,
    spectrum.fftFrameRate,
    spectrum.fftSize,
    wsConnection,
  ]);

  React.useEffect(
    () => () => {
      if (qualityFramePublishTimerRef.current !== null) {
        window.clearTimeout(qualityFramePublishTimerRef.current);
        qualityFramePublishTimerRef.current = null;
      }
      lastPublishedQualityStatusRef.current = null;
      setDemodQualityStatus(null);
    },
    [setDemodQualityStatus],
  );

  return {
    qualityStatus,
    sourcePaused,
    resumeTargetSourceId,
    resumeSource,
  };
};
