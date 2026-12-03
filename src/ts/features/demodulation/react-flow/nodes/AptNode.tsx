import React, { useEffect, useMemo, useRef, useState } from "react";
import styled from "styled-components";
import { useAppSelector } from "@n-apt/redux";
import { selectSelectedFiles } from "@n-apt/redux/selectors/performanceSelectors";
import {
  filePlaybackChannelRef,
  type FilePlaybackChannelData,
} from "@n-apt/app/infrastructure/io/filePlaybackData";
import { subscribeFrameRuntime } from "@n-apt/app/infrastructure/visualization/frameRuntime";
import { getFilePlaceholderState } from "@n-apt/app/infrastructure/io/filePlaceholderState";
import CanvasPlaceholder, {
  type CanvasPlaceholderState,
} from "@n-apt/ui/CanvasPlaceholder";
import { useNodeFastSnapshot } from "@n-apt/demodulation/react-flow/nodes/useNodeFastSnapshot";
import { usePersistDemodNodeData } from "@n-apt/demodulation/react-flow/nodes/usePersistDemodNodeData";
import {
  getIqComponentStorageBytes,
  type IqSampleEncoding,
} from "@n-apt/math/iqSamples";
import type { SnapshotMetadata } from "@n-apt/types/captureMetadata";
import {
  decodeAptImage,
  type AptImageResult,
} from "@n-apt/demodulation/utils/aptImage";

interface AptNodeProps {
  id?: string;
  data?: {
    label?: React.ReactNode;
    fastSnapshotShowStats?: boolean;
  };
}

type AptDecodeState = {
  key: string | null;
  phase: "idle" | "loading" | "ready" | "error";
  progress: number;
  image?: AptImageResult;
  error?: string;
};

const NODE_WIDTH = 880;
const NODE_HEIGHT = 540;

const NodeShell = styled.div`
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: ${NODE_WIDTH}px;
  min-width: ${NODE_WIDTH}px;
  height: ${NODE_HEIGHT}px;
  min-height: ${NODE_HEIGHT}px;
  overflow: hidden;
  border-radius: 8px;
  background: ${({ theme }) => theme.colors.background};
  color: ${({ theme }) => theme.colors.textPrimary};
  font-family: ${({ theme }) => theme.typography.mono};
`;

const Header = styled.div`
  box-sizing: border-box;
  display: flex;
  flex: 0 0 48px;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  padding: 0 12px;
  background: ${({ theme }) => theme.colors.surface};
`;

const Title = styled.div`
  min-width: 0;
  overflow: hidden;
  color: ${({ theme }) => theme.colors.primary};
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.08em;
  text-overflow: ellipsis;
  text-transform: uppercase;
  white-space: nowrap;
`;

const SnapshotActions = styled.div`
  display: flex;
  align-items: center;
  flex: 0 0 auto;
`;

const ImageViewport = styled.div`
  position: relative;
  display: flex;
  flex: 1;
  align-items: flex-start;
  justify-content: center;
  min-height: 0;
  overflow: auto;
  background: ${({ theme }) => theme.colors.background};
`;

const ImageCanvas = styled.canvas`
  display: block;
  width: auto;
  max-width: 100%;
  height: auto;
  image-rendering: pixelated;
`;

const StatsStrip = styled.div`
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 16px;
  min-height: 32px;
  overflow: hidden;
  padding: 0 12px;
  border-top: 1px solid ${({ theme }) => theme.colors.border};
  background: ${({ theme }) => theme.colors.surface};
  color: ${({ theme }) => theme.colors.textSecondary};
  font-size: 10px;
  white-space: nowrap;
`;

const formatSampleRate = (sampleRateHz: number) => {
  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0) return "—";
  if (sampleRateHz >= 1_000_000) {
    return `${(sampleRateHz / 1_000_000).toFixed(3)} MHz`;
  }
  if (sampleRateHz >= 1_000) {
    return `${(sampleRateHz / 1_000).toFixed(2)} kHz`;
  }
  return `${Math.round(sampleRateHz)} Hz`;
};

const formatDuration = (seconds: number) => {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const wholeSeconds = Math.floor(seconds);
  const minutes = Math.floor(wholeSeconds / 60);
  return `${minutes}:${String(wholeSeconds % 60).padStart(2, "0")}`;
};

const formatEncoding = (encoding?: IqSampleEncoding) => {
  const bits = encoding?.bits_per_element ?? 8;
  const signed = encoding?.signed ?? false;
  const storageBits =
    encoding?.storage_bits_per_element ?? (bits === 8 ? 8 : 16);
  const container = storageBits > bits ? ` in ${storageBits}-bit containers` : "";
  return `${bits}-bit ${signed ? "signed" : "unsigned"}${container}`;
};

const getDurationSeconds = (channel: FilePlaybackChannelData) => {
  if (!Number.isFinite(channel.sampleRateHz) || channel.sampleRateHz <= 0) {
    return 0;
  }
  const storageBytes = getIqComponentStorageBytes(channel.sampleEncoding);
  const sampleCount = Math.floor(channel.iqData.byteLength / (2 * storageBytes));
  return sampleCount / channel.sampleRateHz;
};

export const AptNode: React.FC<AptNodeProps> = ({ id, data }) => {
  const sourceMode = useAppSelector((state) => state.waterfall.sourceMode);
  const selectedFiles = useAppSelector(selectSelectedFiles);
  const stitchStatus = useAppSelector(
    (state) => state.waterfall.stitchStatus ?? "",
  );
  const stitchState = useAppSelector(
    (state) => state.waterfall.stitchState ?? "idle",
  );
  const [fileChannel, setFileChannel] = useState<FilePlaybackChannelData | null>(
    filePlaybackChannelRef.current,
  );
  const [decodeState, setDecodeState] = useState<AptDecodeState>({
    key: null,
    phase: "idle",
    progress: 0,
  });
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const { persistedNodeData, persistNodeDataDebounced } =
    usePersistDemodNodeData(id, "apt", {
      fastSnapshotShowStats: data?.fastSnapshotShowStats,
    });

  const selectedFileKey = useMemo(
    () =>
      selectedFiles
        .map((file) => `${file.id}:${file.name}`)
        .sort()
        .join("|"),
    [selectedFiles],
  );

  useEffect(() => {
    const syncFileChannel = () => {
      const next =
        sourceMode === "file" && selectedFileKey
          ? filePlaybackChannelRef.current
          : null;
      const usable = next?.fileKey === selectedFileKey ? next : null;
      setFileChannel((current) =>
        current?.key === usable?.key ? current : usable,
      );
    };
    syncFileChannel();
    return subscribeFrameRuntime(syncFileChannel, 100);
  }, [selectedFileKey, sourceMode]);

  const activeFileChannel =
    sourceMode === "file" && fileChannel?.fileKey === selectedFileKey
      ? fileChannel
      : null;

  useEffect(() => {
    if (!activeFileChannel) {
      setDecodeState({ key: null, phase: "idle", progress: 0 });
      return;
    }

    const controller = new AbortController();
    let lastProgress = -1;
    setDecodeState({
      key: activeFileChannel.key,
      phase: "loading",
      progress: 0,
    });
    void decodeAptImage(
      {
        iqData: activeFileChannel.iqData,
        sampleRateHz: activeFileChannel.sampleRateHz,
        centerFrequencyHz: activeFileChannel.centerFrequencyHz,
        encoding: activeFileChannel.sampleEncoding,
      },
      {
        signal: controller.signal,
        onProgress: (fraction) => {
          const progress = Math.floor(fraction * 100);
          if (progress === lastProgress) return;
          lastProgress = progress;
          setDecodeState({
            key: activeFileChannel.key,
            phase: "loading",
            progress,
          });
        },
      },
    )
      .then((image) => {
        if (controller.signal.aborted) return;
        setDecodeState({
          key: activeFileChannel.key,
          phase: "ready",
          progress: 100,
          image,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setDecodeState({
          key: activeFileChannel.key,
          phase: "error",
          progress: 0,
          error:
            error instanceof Error ? error.message : "APT image conversion failed.",
        });
      });

    return () => controller.abort();
  }, [activeFileChannel]);

  const image =
    decodeState.key === activeFileChannel?.key && decodeState.phase === "ready"
      ? decodeState.image
      : undefined;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !image) return;
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.putImageData(new ImageData(image.pixels, image.width, image.height), 0, 0);
  }, [image]);

  const sampleRateHz = activeFileChannel?.sampleRateHz ?? 0;
  const centerFrequencyHz = activeFileChannel?.centerFrequencyHz ?? 0;
  const frequencyRange = useMemo(() => {
    const usableRate = sampleRateHz > 0 ? sampleRateHz : 1;
    return {
      min: centerFrequencyHz - usableRate / 2,
      max: centerFrequencyHz + usableRate / 2,
    };
  }, [centerFrequencyHz, sampleRateHz]);
  const durationSeconds = activeFileChannel
    ? getDurationSeconds(activeFileChannel)
    : 0;
  const encodingLabel = formatEncoding(activeFileChannel?.sampleEncoding);
  const snapshotMetadata = useMemo<SnapshotMetadata | undefined>(() => {
    if (!activeFileChannel || !image) return undefined;
    return {
      frequency_range: [frequencyRange.min, frequencyRange.max],
      source_device: activeFileChannel.fileName,
      custom_stats_only: true,
      custom_stats_lines: [
        `Sample rate: ${formatSampleRate(activeFileChannel.sampleRateHz)}`,
        `I/Q encoding: ${formatEncoding(activeFileChannel.sampleEncoding)}`,
        `Duration: ${formatDuration(getDurationSeconds(activeFileChannel))}`,
        `Image: ${image.width} × ${image.height} px (${image.height} lines)`,
        `Line sync: ${image.synchronized ? "found" : "not found"}`,
      ],
    };
  }, [activeFileChannel, frequencyRange.max, frequencyRange.min, image]);

  const { snapshotControl } = useNodeFastSnapshot({
    frequencyRange,
    dbMin: 0,
    dbMax: 0,
    waterfallScaleUnit: "APT image",
    spectrogramType: "APT image",
    filenamePrefix: "apt-image",
    sourceName: activeFileChannel?.fileName ?? "I/Q file",
    fftSize: image?.width ?? 0,
    isDeviceConnected: false,
    fastSnapshotShowStats: persistedNodeData.fastSnapshotShowStats as
      | boolean
      | undefined,
    disabled: !image,
    showStatsToggle: true,
    imageOnly: true,
    snapshotMetadata,
    captureCanvasRef: canvasRef,
    persistNodeData: persistNodeDataDebounced,
  });

  let placeholder: CanvasPlaceholderState | null = null;
  if (sourceMode !== "file") {
    placeholder = {
      kind: "idle",
      title: "Upload a file from the sidebar",
      message: "Choose an I/Q file in the sidebar and stitch it to build an APT image.",
      sourceLabel: "APT image",
    };
  } else {
    placeholder = getFilePlaceholderState({
      sourceMode,
      selectedFilesCount: selectedFiles.length,
      stitchStatus,
      stitchState,
      hasRenderableFrame: Boolean(activeFileChannel),
    });
    if (!placeholder && !activeFileChannel) {
      placeholder = {
        kind: "loading",
        paneLabel: "I/Q file",
        title: "Preparing APT input",
        message: "Waiting for the processed file data from the sidebar.",
        sourceLabel: selectedFiles[0]?.name ?? "file",
      };
    }
    if (
      activeFileChannel &&
      decodeState.key === activeFileChannel.key &&
      decodeState.phase === "loading"
    ) {
      placeholder = {
        kind: "loading",
        paneLabel: "APT image",
        title: "Converting I/Q to image",
        message: `${decodeState.progress}% · ${activeFileChannel.fileName}`,
        sourceLabel: "APT decoder",
      };
    }
    if (
      activeFileChannel &&
      decodeState.key === activeFileChannel.key &&
      decodeState.phase === "error"
    ) {
      placeholder = {
        kind: "error",
        reason: "APT image conversion failed",
        title: "Could not build the APT image",
        message: decodeState.error,
        sourceLabel: activeFileChannel.fileName,
      };
    }
    if (
      activeFileChannel &&
      !image &&
      (decodeState.key !== activeFileChannel.key || decodeState.phase === "idle")
    ) {
      placeholder = {
        kind: "loading",
        paneLabel: "APT image",
        title: "Starting APT conversion",
        message: activeFileChannel.fileName,
        sourceLabel: "APT decoder",
      };
    }
    if (image) placeholder = null;
  }

  return (
    <NodeShell>
      <Header>
        <Title>{data?.label || "APT Image"}</Title>
        <SnapshotActions>{snapshotControl}</SnapshotActions>
      </Header>
      <ImageViewport>
        {image ? (
          <ImageCanvas
            ref={canvasRef}
            aria-label={`APT image from ${activeFileChannel?.fileName ?? "selected file"}`}
          />
        ) : null}
        {placeholder ? <CanvasPlaceholder state={placeholder} tone="gray" /> : null}
      </ImageViewport>
      {activeFileChannel && image ? (
        <StatsStrip aria-label="APT image statistics">
          <span>{activeFileChannel.fileName}</span>
          <span>{formatSampleRate(sampleRateHz)}</span>
          <span>{encodingLabel}</span>
          <span>{formatDuration(durationSeconds)}</span>
          <span>{image.height} lines</span>
          <span>{image.synchronized ? "Sync found" : "Sync not found"}</span>
        </StatsStrip>
      ) : null}
    </NodeShell>
  );
};
