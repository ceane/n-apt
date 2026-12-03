import type { IqSampleEncoding } from "@n-apt/math/iqSamples";

/**
 * The current processed file frame shared by file playback and React Flow
 * nodes. Keep this separate from the live transport queue: live demodulation
 * drains and source switching clears that queue by design.
 */
export const filePlaybackDataRef: { current: any | null } = {
  current: null,
};

export interface FilePlaybackChannelData {
  key: string;
  fileKey: string;
  fileName: string;
  channelIndex: number;
  channelCount: number;
  iqData: Uint8Array;
  sampleEncoding?: IqSampleEncoding;
  centerFrequencyHz: number;
  sampleRateHz: number;
  fftSize?: number;
  frameUpdates?: Array<Record<string, unknown>>;
}

/** Complete selected-channel I/Q for file processors that need continuity. */
export const filePlaybackChannelRef: {
  current: FilePlaybackChannelData | null;
} = {
  current: null,
};
