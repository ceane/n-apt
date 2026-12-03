import {
  getIqComponentStorageBytes,
  type IqSampleEncoding,
} from "@n-apt/math/iqSamples";
import { createDemodProcessor } from "@n-apt/demodulation/utils/demodProcessors";

export const APT_SAMPLE_RATE_HZ = 4_160;
export const APT_SAMPLES_PER_LINE = 2_080;
export const APT_CHANNEL_WIDTH = 909;
export const APT_IMAGE_WIDTH = APT_CHANNEL_WIDTH * 2;
const APT_SYNC_WORDS = 28;
const APT_SYNC_SEARCH_LINES = 32;
const APT_IQ_CHUNK_SAMPLES = 32_768;
const APT_YIELD_EVERY_CHUNKS = 8;

export interface AptImageResult {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
  synchronized: boolean;
  syncScore: number;
  sampleCount: number;
}

interface AptIqInput {
  iqData: Uint8Array;
  sampleRateHz: number;
  centerFrequencyHz: number;
  encoding?: IqSampleEncoding;
}

const yieldToBrowser = () =>
  new Promise<void>((resolve) => window.setTimeout(resolve, 0));

const findAptLineStart = (
  samples: Float32Array,
): { offset: number; score: number } => {
  const candidateLines = Math.min(
    APT_SYNC_SEARCH_LINES,
    Math.floor(samples.length / APT_SAMPLES_PER_LINE),
  );
  if (candidateLines < 2) return { offset: 0, score: 0 };

  let bestOffset = 0;
  let bestScore = 0;
  for (let offset = 0; offset < APT_SAMPLES_PER_LINE; offset += 1) {
    let score = 0;
    let linesUsed = 0;
    for (let line = 0; line < candidateLines; line += 1) {
      const start = offset + line * APT_SAMPLES_PER_LINE;
      if (start + APT_SYNC_WORDS > samples.length) break;

      let mean = 0;
      for (let index = 0; index < APT_SYNC_WORDS; index += 1) {
        mean += samples[start + index];
      }
      mean /= APT_SYNC_WORDS;

      let correlation = 0;
      let energy = 0;
      for (let index = 0; index < APT_SYNC_WORDS; index += 1) {
        const centered = samples[start + index] - mean;
        const syncSign = index % 4 < 2 ? 1 : -1;
        correlation += centered * syncSign;
        energy += centered * centered;
      }
      if (energy > 1e-12) {
        score += Math.abs(correlation) / Math.sqrt(energy * APT_SYNC_WORDS);
        linesUsed += 1;
      }
    }

    const averageScore = linesUsed > 0 ? score / linesUsed : 0;
    if (averageScore > bestScore) {
      bestScore = averageScore;
      bestOffset = offset;
    }
  }

  return bestScore >= 0.25
    ? { offset: bestOffset, score: bestScore }
    : { offset: 0, score: bestScore };
};

export async function decodeAptImage(
  input: AptIqInput,
  options: {
    signal?: AbortSignal;
    onProgress?: (fraction: number) => void;
  } = {},
): Promise<AptImageResult> {
  const { iqData, sampleRateHz, centerFrequencyHz, encoding } = input;
  const bytesPerComplexSample = getIqComponentStorageBytes(encoding) * 2;
  const complexSampleCount = Math.floor(
    iqData.byteLength / bytesPerComplexSample,
  );
  if (complexSampleCount < 2)
    throw new Error("The selected file has no I/Q samples.");
  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0) {
    throw new Error("The selected file has no usable sample-rate metadata.");
  }

  const processor = createDemodProcessor("aptImage", {
    targetSampleRate: APT_SAMPLE_RATE_HZ,
    centerFrequency: centerFrequencyHz,
    bandwidth: Math.min(50_000, sampleRateHz * 0.8),
  });
  const decodedChunks: Float32Array[] = [];
  let decodedLength = 0;
  let processedChunks = 0;

  for (
    let sampleOffset = 0;
    sampleOffset < complexSampleCount;
    sampleOffset += APT_IQ_CHUNK_SAMPLES
  ) {
    if (options.signal?.aborted)
      throw new DOMException("Cancelled", "AbortError");
    const count = Math.min(
      APT_IQ_CHUNK_SAMPLES,
      complexSampleCount - sampleOffset,
    );
    const byteStart = sampleOffset * bytesPerComplexSample;
    const byteEnd = byteStart + count * bytesPerComplexSample;
    const decoded = processor.process(
      iqData.subarray(byteStart, byteEnd),
      sampleRateHz,
      centerFrequencyHz,
      encoding,
    );
    decodedChunks.push(decoded);
    decodedLength += decoded.length;
    options.onProgress?.((sampleOffset + count) / complexSampleCount);
    processedChunks += 1;
    if (processedChunks % APT_YIELD_EVERY_CHUNKS === 0) {
      await yieldToBrowser();
    }
  }

  const samples = new Float32Array(decodedLength);
  let outputOffset = 0;
  for (const chunk of decodedChunks) {
    samples.set(chunk, outputOffset);
    outputOffset += chunk.length;
  }

  const lineStart = findAptLineStart(samples);
  const lineCount = Math.floor(
    (samples.length - lineStart.offset) / APT_SAMPLES_PER_LINE,
  );
  if (lineCount < 1) {
    throw new Error(
      "The file is too short to contain a complete APT image line.",
    );
  }

  let minimum = Infinity;
  let maximum = -Infinity;
  for (let line = 0; line < lineCount; line += 1) {
    const start = lineStart.offset + line * APT_SAMPLES_PER_LINE;
    for (let pixel = 0; pixel < APT_CHANNEL_WIDTH; pixel += 1) {
      const channelA = samples[start + 86 + pixel];
      const channelB = samples[start + 1_126 + pixel];
      minimum = Math.min(minimum, channelA, channelB);
      maximum = Math.max(maximum, channelA, channelB);
    }
  }

  const range = maximum - minimum || 1;
  const width = APT_IMAGE_WIDTH;
  const pixels = new Uint8ClampedArray(width * lineCount * 4);
  for (let line = 0; line < lineCount; line += 1) {
    const start = lineStart.offset + line * APT_SAMPLES_PER_LINE;
    for (let pixel = 0; pixel < APT_CHANNEL_WIDTH; pixel += 1) {
      const channelA = samples[start + 86 + pixel];
      const channelB = samples[start + 1_126 + pixel];
      const channelAPixel = (line * width + pixel) * 4;
      const channelBPixel = channelAPixel + APT_CHANNEL_WIDTH * 4;
      const brightnessA = Math.round(((channelA - minimum) / range) * 255);
      const brightnessB = Math.round(((channelB - minimum) / range) * 255);
      pixels[channelAPixel] = brightnessA;
      pixels[channelAPixel + 1] = brightnessA;
      pixels[channelAPixel + 2] = brightnessA;
      pixels[channelAPixel + 3] = 255;
      pixels[channelBPixel] = brightnessB;
      pixels[channelBPixel + 1] = brightnessB;
      pixels[channelBPixel + 2] = brightnessB;
      pixels[channelBPixel + 3] = 255;
    }
  }

  return {
    width,
    height: lineCount,
    pixels,
    synchronized: lineStart.score >= 0.25,
    syncScore: lineStart.score,
    sampleCount: samples.length,
  };
}
