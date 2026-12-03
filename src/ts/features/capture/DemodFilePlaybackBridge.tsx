import React, { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useAppDispatch } from "@n-apt/redux";
import {
  clearActivePlaybackMetadata,
  setStitchStatus,
  setStitchState,
  setActivePlaybackMetadata,
} from "@n-apt/redux";
import { useFilePlayback } from "@n-apt/spectrum/public/useFilePlayback";
import { usePlaybackAnimation } from "@n-apt/capture/hooks/usePlaybackAnimation";
import { buildPlaybackSeedFrame } from "@n-apt/app/infrastructure/io/playbackSeedFrame";
import { filePlaybackChannelRef } from "@n-apt/app/infrastructure/io/filePlaybackData";
import { fileFrameRuntime } from "@n-apt/app/infrastructure/visualization/frameRuntime";

interface DemodFilePlaybackBridgeProps {
  selectedFiles: { id: string; name: string; downloadUrl?: string }[];
  stitchTrigger: number | null;
  stitchSourceSettings: { gain: number; ppm: number };
  isPaused: boolean;
  fftSize: number;
  onStitchStatus?: (status: string) => void;
}

export const DemodFilePlaybackBridge: React.FC<
  DemodFilePlaybackBridgeProps
> = ({
  selectedFiles,
  stitchTrigger,
  stitchSourceSettings,
  isPaused,
  fftSize,
  onStitchStatus,
}) => {
  const dispatch = useAppDispatch();
  const playbackDataRef = fileFrameRuntime.ref;

  const {
    hasStitchedData,
    channelCount,
    activeChannel,
    hardwareSampleRateHz,
    allChannelsRef,
    workerFileDataCache,
    workerFreqMap,
    workerMetadataMap,
    precomputedFrames,
    setChannelCount,
    setActiveChannel,
    setFrequencyRange,
  } = useFilePlayback({
    selectedFiles,
    stitchTrigger,
    stitchSourceSettings,
    fftSize,
    onStitchStatus: (status, state) => {
      dispatch(setStitchStatus(status));
      dispatch(setStitchState(state));
      onStitchStatus?.(status);
    },
  });

  const playbackSeedKey = `${selectedFiles
    .map((file) => file.id || file.name)
    .sort()
    .join("|")}:${stitchTrigger ?? "none"}:${activeChannel}`;
  const fileKey = selectedFiles
    .map((file) => `${file.id}:${file.name}`)
    .sort()
    .join("|");

  useEffect(() => {
    if (!hasStitchedData || selectedFiles.length === 0) {
      filePlaybackChannelRef.current = null;
      return;
    }

    const channel = allChannelsRef.current[activeChannel];
    const iq = channel?.iq_data ?? channel?.iq;
    if (!iq || (iq.length ?? 0) === 0) {
      filePlaybackChannelRef.current = null;
      return;
    }

    const fileName = selectedFiles[0].name;
    const iqData = iq instanceof Uint8Array ? iq : new Uint8Array(iq);
    filePlaybackChannelRef.current = {
      key: `${fileKey}:${stitchTrigger ?? "none"}:${activeChannel}:${iqData.byteLength}`,
      fileKey,
      fileName,
      channelIndex: activeChannel,
      channelCount,
      iqData,
      sampleEncoding: channel.sample_encoding,
      centerFrequencyHz: Number(channel.center_freq_hz) || 0,
      sampleRateHz: Number(channel.sample_rate_hz) || 0,
      fftSize: Number(channel.bins_per_frame) || undefined,
      frameUpdates: Array.isArray(channel.frame_updates)
        ? channel.frame_updates
        : undefined,
    };
  }, [activeChannel, allChannelsRef, channelCount, fileKey, hasStitchedData, selectedFiles]);
  const seededPlaybackKeyRef = useRef<string | null>(null);
  if (!hasStitchedData) {
    playbackDataRef.current = null;
    seededPlaybackKeyRef.current = null;
  } else if (seededPlaybackKeyRef.current !== playbackSeedKey) {
    const channelData =
      allChannelsRef.current[activeChannel] ?? allChannelsRef.current[0];
    playbackDataRef.current = buildPlaybackSeedFrame({
      // Keep the first frame in raw-IQ form. FFT, symbols, and bitstream
      // consumers all derive their own view from the same source frame.
      displayMode: "iq",
      precomputedFrames: precomputedFrames.current,
      channelData,
      fftSize,
    });
    seededPlaybackKeyRef.current = playbackSeedKey;
  }

  usePlaybackAnimation({
    hasStitchedData,
    isPaused,
    activeChannel,
    fftSize,
    allChannelsRef,
    precomputedFrames,
    fftCanvasDataRef: playbackDataRef,
    displayMode: "iq",
    onFrameEmitted: () => {
      // Intentionally empty: removed high-frequency Redux dispatch to eliminate jitter.
      // Tables poll the source-specific playback ref at a lower frequency.
    },
  });

  useLayoutEffect(() => {
    const channel = allChannelsRef.current[activeChannel];
    if (!channel) return;

    const activeRange =
      Array.isArray(channel.frequency_range) &&
      channel.frequency_range.length === 2 &&
      Number.isFinite(channel.frequency_range[0]) &&
      Number.isFinite(channel.frequency_range[1])
        ? channel.frequency_range
        : undefined;

    dispatch(
      setActivePlaybackMetadata({
        activeChannel,
        channelCount,
        center_frequency_hz: activeRange
          ? (activeRange[0] + activeRange[1]) / 2
          : channel.center_freq_hz,
        capture_sample_rate_hz: activeRange
          ? activeRange[1] - activeRange[0]
          : channel.sample_rate_hz,
        frame_rate: channel.frame_rate,
        hardware_sample_rate_hz:
          channel.hardware_sample_rate_hz ?? hardwareSampleRateHz,
        frequency_range: activeRange,
      }),
    );
  }, [
    activeChannel,
    allChannelsRef,
    channelCount,
    dispatch,
    hardwareSampleRateHz,
  ]);

  const fileNamesSet = useMemo(
    () => new Set(selectedFiles.map((file) => file.name)),
    [selectedFiles],
  );
  const initialFileNamesKey = useMemo(
    () => Array.from(fileNamesSet).sort().join("|"),
    // The initial selection is not a change; preserve a cached/seeded frame.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const previousFileNamesRef = useRef<string>(initialFileNamesKey);

  useEffect(() => {
    const nameKey = Array.from(fileNamesSet).sort().join("|");
    if (nameKey === previousFileNamesRef.current) return;
    previousFileNamesRef.current = nameKey;

    filePlaybackChannelRef.current = null;
    playbackDataRef.current = null;
    setChannelCount(0);
    setActiveChannel(0);
    dispatch(clearActivePlaybackMetadata());
    workerFileDataCache.current = [];
    workerFreqMap.current = [];
    workerMetadataMap.current = [];
    precomputedFrames.current = [];
    allChannelsRef.current = [];
  }, [
    allChannelsRef,
    dispatch,
    fileNamesSet,
    playbackDataRef,
    precomputedFrames,
    setActiveChannel,
    setChannelCount,
    workerFileDataCache,
    workerFreqMap,
    workerMetadataMap,
  ]);

  useEffect(() => {
    if (hasStitchedData) return;

    playbackDataRef.current = null;
    dispatch(clearActivePlaybackMetadata());
  }, [dispatch, hasStitchedData, playbackDataRef]);

  useEffect(() => {
    const channel =
      allChannelsRef.current[activeChannel] ?? allChannelsRef.current[0];
    if (!channel) return;

    const activeRange =
      Array.isArray(channel.frequency_range) &&
      channel.frequency_range.length === 2 &&
      Number.isFinite(channel.frequency_range[0]) &&
      Number.isFinite(channel.frequency_range[1])
        ? channel.frequency_range
        : null;

    if (activeRange) {
      setFrequencyRange({ min: activeRange[0], max: activeRange[1] });
      return;
    }

    const span = channel.sample_rate_hz || 3_200_000;
    const center = channel.center_freq_hz || 0;
    setFrequencyRange({ min: center - span / 2, max: center + span / 2 });
  }, [activeChannel, allChannelsRef, setFrequencyRange]);

  useEffect(() => {
    return () => {
      playbackDataRef.current = null;
      filePlaybackChannelRef.current = null;
      workerFileDataCache.current = [];
      workerFreqMap.current = [];
      workerMetadataMap.current = [];
      precomputedFrames.current = [];
      allChannelsRef.current = [];
      dispatch(clearActivePlaybackMetadata());
    };
  }, [
    allChannelsRef,
    dispatch,
    playbackDataRef,
    precomputedFrames,
    workerFileDataCache,
    workerFreqMap,
    workerMetadataMap,
  ]);

  return null;
};

export default DemodFilePlaybackBridge;
