/**
 * File Processing Worker - Handles file I/O and stitching operations
 *
 * I/Q format history: v1-v2 are legacy/undated; v3 (2026-07-18),
 * v4 (2026-08-05), v5 (2026-09-14), v6 (2026-09-23), and v7 (guest-mode
 * local file playback).
 * `format_version` identifies the current schema; upgraded v7 files may also
 * include `originalVersion` with the detected source schema version.
 */

import { parseFrequency } from "@n-apt/math/frequency";
import { base64ToBytes } from "@n-apt/crypto/webcrypto";
import { BYTES_PER_IQ_SAMPLE } from "@n-apt/math/signalData";
import {
  makeIqU8DisplayView,
  type IqSampleEncoding,
} from "@n-apt/math/iqSamples";
import {
  verifyStampedIntegrity,
  captureAdditionalData,
} from "@n-apt/webusb/iqIntegrity";
import { parseNaptHeader as parseNaptHeaderBytes } from "@n-apt/capture/public/metadata";

let currentFftSize = 8192;
const LEGACY_NAPT_HEADER_SIZES = [4096, 2048, 8192, 1024];

/** Strip non-printable/control characters and cap length for safe display. */
function sanitizeFilename(name: string): string {
  return name.replace(/[^\x20-\x7E]/g, "").slice(0, 255);
}

// File processing functions
function parseFrequencyFromFilename(filename: string): number {
  // Extract frequency part: iq_137.5MHz -> 137.5MHz
  const match = filename.match(/iq_([\d._]+[a-zA-Z]*)/);
  if (!match) return 0.0;

  return parseFrequency(match[1], "MHz") || 0.0;
}

function loadC64File(fileData: ArrayBuffer, _fileName: string): Uint8Array {
  return new Uint8Array(fileData);
}

type FileMetadata = {
  format?: string;
  format_version?: number;
  encryption?: string;
  originalVersion?: number;
  sections?: {
    binary?: {
      offset_bytes: number;
      length_bytes: number;
      encoding?: string;
      encrypted?: boolean;
    };
    trailer?: {
      offset_bytes: number;
      length_bytes: number;
      encoding?: string;
      version?: number;
    };
  };
  trailer?: Record<string, unknown> | null;
  interleaving?: string;
  sample_encoding?: IqSampleEncoding;
  device_profile?: {
    kind?: string;
    model?: string;
    serial?: string;
    driver?: string;
    firmware_version?: string | null;
  };
  frame_updates?: {
    sample_offset: number;
    timestamp_us?: number;
    channel?: number;
    kind?: string;
    frame_sequence?: number;
    source_id?: string;
    job_id?: string;
    patch?: Record<string, unknown>;
  }[];
  center_frequency_hz?: number;
  capture_sample_rate_hz?: number;
  hardware_sample_rate_hz?: number;
  sample_rate_hz?: number;
  encrypted?: boolean | string;
  timestamp_utc?: string;
  frame_rate?: number;
  fft_size?: number;
  duration_s?: number;
  acquisition_mode?: string;
  source_device?: string;
  gain?: number;
  ppm?: number;
  tuner_agc?: boolean;
  rtl_agc?: boolean;
  fft_window?: string;
  data_format?: string;
  frequency_range?: [number, number];
  channels?: {
    center_freq_hz: number;
    sample_rate_hz: number;
    requested_min_freq_hz?: number;
    requested_max_freq_hz?: number;
    offset_iq?: number;
    iq_length?: number;
    bins_per_frame?: number;
    label?: string;
  }[];
};

type IntegrityStatus = "verified" | "failed" | "unavailable";

const verifyFileIntegrity = async (
  fileData: ArrayBuffer,
  metadata: FileMetadata,
): Promise<IntegrityStatus> => {
  if ((metadata.format_version ?? 3) < 5) return "unavailable";
  const trailer = metadata.trailer as {
    integrity?: {
      algorithm?: string;
      scope?: string;
      digest?: string;
    };
  } | null;
  const integrity = trailer?.integrity;
  if (
    !integrity ||
    integrity.algorithm !== "SHA-256" ||
    integrity.scope !== "file-with-integrity-digest-placeholder" ||
    !integrity.digest
  )
    return "failed";
  return (await verifyStampedIntegrity(
    new Uint8Array(fileData),
    integrity.digest,
  ))
    ? "verified"
    : "failed";
};

type WavLoadResult = {
  raw: Uint8Array;
  metadata: FileMetadata | null;
  channels?: {
    iq_data: Uint8Array;
    display_iq_data?: Uint8Array;
    sample_encoding?: IqSampleEncoding;
    center_freq_hz: number;
    sample_rate_hz: number;
    frequency_range?: [number, number];
    frame_rate?: number;
    hardware_sample_rate_hz?: number;
    bins_per_frame?: number;
  }[];
};

type NaptContainerHeader = FileMetadata & {
  metadata?: FileMetadata;
  channels?: NonNullable<FileMetadata["channels"]>;
  offset_iq?: number;
  iq_length?: number;
};

function parseNaptHeader(
  fileData: ArrayBuffer,
  fileName: string,
): NaptContainerHeader {
  try {
    return parseNaptHeaderBytes(
      new Uint8Array(fileData),
    ) as NaptContainerHeader;
  } catch {
    throw new Error(`Could not parse NAPT header for ${fileName}`);
  }
}

function decodeIndexedTrailer(
  fileData: ArrayBuffer,
  trailer: { offset_bytes: number; length_bytes: number },
  format: "IQ" | "NAPT",
) {
  const trailerBytes = new Uint8Array(
    fileData,
    trailer.offset_bytes,
    trailer.length_bytes,
  );
  if (
    new TextDecoder().decode(trailerBytes.slice(0, 8)) !== "NAPTTRLR" ||
    (trailerBytes[8] !== 1 && trailerBytes[8] !== 2)
  ) {
    throw new Error(`Invalid ${format} v4 trailer marker`);
  }
  const trailerJsonLength = Number(
    new DataView(
      trailerBytes.buffer,
      trailerBytes.byteOffset + 16,
      8,
    ).getBigUint64(0, true),
  );
  if (trailerJsonLength + 24 !== trailerBytes.length)
    throw new Error(`Invalid ${format} v4 trailer length`);
  return JSON.parse(new TextDecoder().decode(trailerBytes.slice(24)));
}

async function decodeNaptContainer(
  fileData: ArrayBuffer,
  fileName: string,
  allowIntegrityFailure: boolean,
) {
  const metaObj = parseNaptHeader(fileData, fileName);
  const metadata = metaObj.metadata || metaObj;
  if (!metadata) throw new Error("Invalid NAPT metadata");
  let naptBinaryFileData = fileData;
  if ((metadata.format_version ?? 3) >= 4) {
    const binary = metadata.sections?.binary;
    const trailer = metadata.sections?.trailer;
    if (
      !binary ||
      !trailer ||
      binary.offset_bytes + binary.length_bytes !== trailer.offset_bytes ||
      trailer.offset_bytes + trailer.length_bytes !== fileData.byteLength ||
      trailer.length_bytes < 24
    ) {
      throw new Error("Invalid NAPT v4 section index");
    }
    metadata.trailer = decodeIndexedTrailer(fileData, trailer, "NAPT");
    if (
      !allowIntegrityFailure &&
      (await verifyFileIntegrity(fileData, metadata)) === "failed"
    ) {
      throw new Error("INTEGRITY_FAILED: file appears corrupted or modified");
    }
    naptBinaryFileData = fileData.slice(0, trailer.offset_bytes);
  }
  const isEncrypted =
    metadata.encrypted === true ||
    metadata.encrypted === "true" ||
    metaObj.encrypted === true;
  const sectionedBinaryOffset = metadata.sections?.binary?.offset_bytes;
  const possibleHeaderSizes = [
    ...(typeof sectionedBinaryOffset === "number" && sectionedBinaryOffset > 0
      ? [sectionedBinaryOffset]
      : []),
    ...LEGACY_NAPT_HEADER_SIZES,
  ];
  return {
    metaObj,
    metadata,
    naptBinaryFileData,
    isEncrypted,
    possibleHeaderSizes,
  };
}

const FIDO_VAULT_ENCRYPTION = "AES-256-GCM-FIDO-VAULT-V1";

function wrappedNaptKey(metaObj: any): string | undefined {
  return (
    metaObj.wrapped_dek ||
    (metaObj.metadata && metaObj.metadata.wrapped_dek) ||
    metaObj.encrypted_dek ||
    (metaObj.metadata && metaObj.metadata.encrypted_dek) ||
    metaObj.wrapped_key ||
    (metaObj.metadata && metaObj.metadata.wrapped_key) ||
    metaObj.encrypted_key ||
    (metaObj.metadata && metaObj.metadata.encrypted_key) ||
    metaObj.session_key ||
    (metaObj.metadata && metaObj.metadata.session_key)
  );
}

async function loadIqFile(
  fileData: ArrayBuffer,
  aesKey: CryptoKey | null,
  fidoVaultKey: CryptoKey | null,
): Promise<{ raw: Uint8Array; metadata: FileMetadata | null }> {
  const view = new DataView(fileData);
  const magic = new TextDecoder().decode(new Uint8Array(fileData, 0, 8));
  if (magic !== "NAPT-IQ3" || fileData.byteLength < 40) {
    throw new Error("Invalid IQ v3 header");
  }
  const metadataLength = Number(view.getBigUint64(8, true));
  const framesLength = Number(view.getBigUint64(16, true));
  const payloadLength = Number(view.getBigUint64(24, true));
  const encrypted = view.getUint8(32) !== 0;
  const metadataStart = 40;
  const framesStart = metadataStart + metadataLength;
  const payloadStart = framesStart + framesLength;
  if (payloadStart + payloadLength > fileData.byteLength) {
    throw new Error("Truncated IQ v3 file");
  }
  const metadata = JSON.parse(
    new TextDecoder().decode(
      new Uint8Array(fileData, metadataStart, metadataLength),
    ),
  ) as FileMetadata;
  if ((metadata.format_version ?? 3) >= 4) {
    const binary = metadata.sections?.binary;
    const trailerSection = metadata.sections?.trailer;
    if (
      !binary ||
      !trailerSection ||
      binary.offset_bytes !== payloadStart ||
      binary.length_bytes !== payloadLength
    ) {
      throw new Error("Invalid IQ v4 section index");
    }
    const trailerStart = trailerSection.offset_bytes;
    const trailerEnd = trailerStart + trailerSection.length_bytes;
    if (
      trailerStart !== payloadStart + payloadLength ||
      trailerEnd !== fileData.byteLength ||
      trailerSection.length_bytes < 24
    ) {
      throw new Error("Invalid IQ v4 trailer bounds");
    }
    metadata.trailer = decodeIndexedTrailer(fileData, trailerSection, "IQ");
    if ((await verifyFileIntegrity(fileData, metadata)) === "failed") {
      throw new Error("INTEGRITY_FAILED: file appears corrupted or modified");
    }
  }
  const frameUpdates = JSON.parse(
    new TextDecoder().decode(
      new Uint8Array(fileData, framesStart, framesLength),
    ),
  ) as FileMetadata["frame_updates"];
  metadata.frame_updates = frameUpdates;
  let payload = new Uint8Array(fileData, payloadStart, payloadLength).slice();
  if (encrypted) {
    const decryptionKey =
      (metadata as any).encryption === FIDO_VAULT_ENCRYPTION
        ? fidoVaultKey
        : aesKey;
    if (!decryptionKey) {
      throw new Error(
        (metadata as any).encryption === FIDO_VAULT_ENCRYPTION
          ? "FIDO vault key is not available for playback; unlock the FIDO vault again"
          : "IQ v3 file is encrypted",
      );
    }
    const decryptParams: AesGcmParams = {
      name: "AES-GCM",
      iv: payload.slice(0, 12),
    };
    if ((metadata as any).payload_authentication === "public-sections-v1") {
      const aad = await captureAdditionalData(
        new Uint8Array(fileData),
        payloadStart,
        payloadLength,
      );
      decryptParams.additionalData = new Uint8Array(aad.slice(0));
    }
    const plain = await crypto.subtle.decrypt(
      decryptParams,
      decryptionKey,
      payload.slice(12),
    );
    payload = new Uint8Array(plain);
  }
  let privateMetadata: Record<string, unknown> | undefined;
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset < payload.length) {
    if (
      offset + 12 <= payload.length &&
      new TextDecoder().decode(payload.slice(offset, offset + 4)) === "PMD3"
    ) {
      const privateLength = Number(
        new DataView(
          payload.buffer,
          payload.byteOffset + offset + 4,
          8,
        ).getBigUint64(0, true),
      );
      offset += 12;
      if (offset + privateLength > payload.length)
        throw new Error("Truncated IQ private metadata");
      privateMetadata = JSON.parse(
        new TextDecoder().decode(payload.slice(offset, offset + privateLength)),
      );
      offset += privateLength;
      continue;
    }
    if (offset + 20 > payload.length) throw new Error("Truncated IQ chunk");
    const length = Number(
      new DataView(
        payload.buffer,
        payload.byteOffset + offset + 12,
        8,
      ).getBigUint64(0, true),
    );
    offset += 20;
    if (offset + length > payload.length)
      throw new Error("Truncated IQ chunk data");
    chunks.push(payload.slice(offset, offset + length));
    offset += length;
  }
  const total = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let write = 0;
  for (const chunk of chunks) {
    total.set(chunk, write);
    write += chunk.length;
  }
  if (privateMetadata)
    metadata.device_profile = privateMetadata as FileMetadata["device_profile"];
  return { raw: total, metadata };
}

async function decryptCaptureProtectionEnvelope(
  fileData: ArrayBuffer,
  rawVaultKey: ArrayBuffer | null,
  rawCaptureSalt: ArrayBuffer | null,
): Promise<ArrayBuffer> {
  if (!rawVaultKey) {
    throw new Error("Increased Protection captures require the capture password.");
  }
  if (!rawCaptureSalt || rawCaptureSalt.byteLength !== 32) {
    throw new Error("Enter the 32-byte capture salt to decrypt this .enc file.");
  }

  const bytes = new Uint8Array(fileData);
  const magic = new TextDecoder().decode(bytes.subarray(0, 8));
  const magicV1 = "NAPTENC1";
  const magicV2 = "NAPTENC2";
  if (magic !== magicV1 && magic !== magicV2) {
    throw new Error("Invalid Increased Protection capture envelope.");
  }

  let payloadOffset = 8;
  const captureSalt = new Uint8Array(rawCaptureSalt);
  if (magic === magicV1) {
    if (bytes.byteLength < 8 + 32 + 12 + 16) {
      throw new Error("Invalid legacy capture envelope length.");
    }
    const embeddedSalt = bytes.subarray(8, 40);
    if (embeddedSalt.some((byte, index) => byte !== captureSalt[index])) {
      throw new Error("The entered capture salt does not match this file.");
    }
    payloadOffset += 32;
  }
  const encrypted = bytes.subarray(payloadOffset);
  if (encrypted.byteLength < 12 + 16) {
    throw new Error("Capture envelope is too short to decrypt.");
  }

  const vaultKey = new Uint8Array(rawVaultKey);
  let prk: Uint8Array<ArrayBuffer> | null = null;
  let captureKeyBytes: Uint8Array<ArrayBuffer> | null = null;
  try {
    const extractKey = await crypto.subtle.importKey(
      "raw",
      captureSalt,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    prk = new Uint8Array(
      await crypto.subtle.sign("HMAC", extractKey, vaultKey),
    );
    const expandKey = await crypto.subtle.importKey(
      "raw",
      prk,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const label = new TextEncoder().encode("n-apt/capture-protection/v1");
    const info = new Uint8Array(label.byteLength + 1);
    info.set(label);
    info[info.byteLength - 1] = 1;
    captureKeyBytes = new Uint8Array(
      await crypto.subtle.sign("HMAC", expandKey, info),
    );
    const captureKey = await crypto.subtle.importKey(
      "raw",
      captureKeyBytes,
      { name: "AES-GCM" },
      false,
      ["decrypt"],
    );
    return await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: encrypted.subarray(0, 12),
      },
      captureKey,
      encrypted.subarray(12),
    );
  } catch {
    throw new Error("Capture decryption failed. Check the password and salt.");
  } finally {
    vaultKey.fill(0);
    captureSalt.fill(0);
    prk?.fill(0);
    captureKeyBytes?.fill(0);
  }
}

function loadWavFile(fileData: ArrayBuffer): WavLoadResult {
  const view = new DataView(fileData);
  const text = (off: number, len: number) =>
    String.fromCharCode(...new Uint8Array(fileData, off, len));
  if (text(0, 4) !== "RIFF" || text(8, 4) !== "WAVE") {
    const bytes = new Uint8Array(fileData.slice(0, 16));
    console.warn(
      "Invalid WAV header. First 16 bytes:",
      bytes,
      "As text:",
      text(0, 16),
    );
    throw new Error("Invalid WAV header");
  }

  let offset = 12;
  let dataStart = 0;
  let dataSize = 0;
  let metadata: FileMetadata | null = null;
  let wavFormat: {
    encoding: number;
    channels: number;
    sampleRateHz: number;
    blockAlign: number;
    bitsPerSample: number;
    validBitsPerSample: number;
    bitAlignment: "left" | "right";
  } | null = null;

  // Storage for additional channels
  const extraIqChunks: Map<number, Uint8Array> = new Map();

  while (offset + 8 <= fileData.byteLength) {
    const chunkId = text(offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkDataStart = offset + 8;
    const available = fileData.byteLength - chunkDataStart;
    const safeSize = Math.max(0, Math.min(chunkSize, available));
    const step = chunkSize > 0 ? chunkSize : safeSize;

    if (chunkId === "data") {
      dataStart = chunkDataStart;
      dataSize = safeSize;
    } else if (chunkId === "fmt " && safeSize >= 16) {
      const formatCode = view.getUint16(chunkDataStart, true);
      const channelsCount = view.getUint16(chunkDataStart + 2, true);
      const bitsPerSample = view.getUint16(chunkDataStart + 14, true);
      let encoding = formatCode;
      let validBitsPerSample = bitsPerSample;
      let bitAlignment: "left" | "right" = "right";
      // WAVE_FORMAT_EXTENSIBLE stores the PCM subtype as a GUID whose first
      // DWORD is 1. Its valid bits are left-aligned in the container.
      if (formatCode === 0xfffe && safeSize >= 40) {
        validBitsPerSample = view.getUint16(chunkDataStart + 18, true);
        encoding = view.getUint32(chunkDataStart + 24, true);
        bitAlignment = "left";
      }
      wavFormat = {
        encoding,
        channels: channelsCount,
        sampleRateHz: view.getUint32(chunkDataStart + 4, true),
        blockAlign: view.getUint16(chunkDataStart + 12, true),
        bitsPerSample,
        validBitsPerSample,
        bitAlignment,
      };
    } else if (chunkId.startsWith("nIQ")) {
      const idx = parseInt(chunkId.substring(3));
      if (!isNaN(idx)) {
        extraIqChunks.set(
          idx,
          new Uint8Array(fileData, chunkDataStart, safeSize),
        );
      }
    } else if (chunkId === "nAPT") {
      try {
        const metaBytes = new Uint8Array(fileData, chunkDataStart, safeSize);
        // Find null terminator if exists
        const nullIdx = metaBytes.indexOf(0);
        const jsonStr = new TextDecoder().decode(
          nullIdx !== -1 ? metaBytes.slice(0, nullIdx) : metaBytes,
        );
        metadata = JSON.parse(jsonStr);
      } catch (e) {
        console.warn("Failed to parse nAPT metadata chunk:", e);
      }
    }

    let nextOffset = chunkDataStart + step + (step % 2);
    if (nextOffset <= offset) nextOffset = offset + 8;
    offset = Math.min(nextOffset, fileData.byteLength);
  }

  if (dataStart === 0) throw new Error("No data chunk in WAV");

  const mainIqBytes = new Uint8Array(
    fileData,
    dataStart,
    Math.max(0, dataSize),
  );
  const raw = mainIqBytes.slice(); // Owned copy (source buffer may be transferred)

  // Construct channels array
  const channels: WavLoadResult["channels"] = [];
  const wavEncoding: IqSampleEncoding | null =
    wavFormat?.encoding === 1 &&
    wavFormat.channels === 2 &&
    wavFormat.sampleRateHz > 0 &&
    wavFormat.blockAlign ===
      wavFormat.channels * (wavFormat.bitsPerSample / 8) &&
    wavFormat.bitsPerSample === 8 &&
    wavFormat.validBitsPerSample === 8
      ? {
          element_type: "integer",
          bits_per_element: 8,
          storage_bits_per_element: 8,
          signed: false,
          byte_order: "little",
          bit_alignment: "right",
          normalization: "(value - 128) / 128",
        }
      : wavFormat?.encoding === 1 &&
          wavFormat.channels === 2 &&
          wavFormat.sampleRateHz > 0 &&
          wavFormat.blockAlign ===
            wavFormat.channels * (wavFormat.bitsPerSample / 8) &&
          wavFormat.bitsPerSample === 16 &&
          [10, 12, 16].includes(wavFormat.validBitsPerSample)
        ? {
            element_type: "integer",
            bits_per_element: wavFormat.validBitsPerSample as 10 | 12 | 16,
            storage_bits_per_element: 16,
            signed: true,
            byte_order: "little",
            bit_alignment: wavFormat.bitAlignment,
            normalization: `value / ${2 ** (wavFormat.validBitsPerSample - 1)}`,
          }
        : null;
  if (metadata?.channels && metadata.channels.length > 0) {
    for (let i = 0; i < metadata.channels.length; i++) {
      const chMeta = metadata.channels[i];
      let iq: Uint8Array = new Uint8Array(0);

      if (i === 0) {
        iq = raw;
      } else {
        const iqBytes = extraIqChunks.get(i);
        if (iqBytes) iq = iqBytes.slice(); // Owned copy
      }

      channels.push({
        iq_data: iq,
        display_iq_data: makeIqU8DisplayView(
          iq,
          metadata.sample_encoding ?? wavEncoding,
        ),
        sample_encoding: metadata.sample_encoding ?? wavEncoding ?? undefined,
        center_freq_hz: chMeta.center_freq_hz,
        sample_rate_hz: chMeta.sample_rate_hz,
        bins_per_frame: chMeta.bins_per_frame,
      });
    }
  } else if (wavEncoding && wavFormat) {
    channels.push({
      iq_data: raw,
      display_iq_data: makeIqU8DisplayView(raw, wavEncoding),
      sample_encoding: wavEncoding,
      center_freq_hz: metadata?.center_frequency_hz ?? 0,
      sample_rate_hz: wavFormat.sampleRateHz,
      bins_per_frame: metadata?.fft_size,
      frame_rate: metadata?.frame_rate,
    });
    metadata = {
      ...(metadata ?? {}),
      sample_encoding: wavEncoding,
      center_frequency_hz: metadata?.center_frequency_hz ?? 0,
      capture_sample_rate_hz: wavFormat.sampleRateHz,
      sample_rate_hz: wavFormat.sampleRateHz,
      duration_s: dataSize / wavFormat.blockAlign / wavFormat.sampleRateHz,
    };
  }

  return { raw, metadata, channels };
}

function processToSpectrum(
  rawData: Uint8Array | number[],
  frame: number = 0,
  gain: number = 0,
  fftSize: number = 8192,
): number[] {
  const spectrum = Array.from({ length: fftSize }, () => -150);
  const windowSize = fftSize * BYTES_PER_IQ_SAMPLE.u8;
  const windowStep = windowSize * 4;
  const maxChunks = 4;
  const maxStart = Math.max(0, rawData.length - windowSize);
  const startBase = maxStart > 0 ? (frame * windowStep) % maxStart : 0;
  const availableChunks = Math.max(
    1,
    Math.floor((rawData.length - startBase) / windowSize),
  );
  const chunks = Math.min(maxChunks, availableChunks);

  const powerBins = Array.from({ length: fftSize }, () => 0);
  const counts = Array.from({ length: fftSize }, () => 0);

  for (let c = 0; c < chunks; c++) {
    const span = Math.max(1, chunks - 1);
    const start =
      chunks === 1
        ? startBase
        : Math.min(
            rawData.length - windowSize,
            startBase +
              Math.floor(
                (c * (rawData.length - windowSize - startBase)) / span,
              ),
          );
    for (let i = 0; i < windowSize && start + i + 1 < rawData.length; i += 2) {
      const real = ((rawData[start + i] ?? 128) - 128.0) / 128.0;
      const imag = ((rawData[start + i + 1] ?? 128) - 128.0) / 128.0;
      const energy = real * real + imag * imag;
      const bin = Math.floor(i / 2) % fftSize;
      powerBins[bin] += energy;
      counts[bin] += 1;
    }
  }

  const gainOffset = gain > 0 ? 20 * Math.log10(gain) : 0;

  for (let i = 0; i < fftSize; i++) {
    let dbValue = -150;
    if (counts[i] > 0) {
      let meanEnergy = powerBins[i] / counts[i];
      meanEnergy = meanEnergy / fftSize;
      dbValue = 10 * Math.log10(meanEnergy + 1e-15) + gainOffset;
    }
    spectrum[i] = Math.max(-150, Math.min(0, dbValue));
  }
  return spectrum;
}

/**
 * Helper: compare two frequency_range arrays for logical channel identity.
 * Returns true if both represent the same requested channel range.
 */
function sameLogicalChannel(
  rangeA: any,
  rangeB: any,
  labelA: any,
  labelB: any,
): boolean {
  // If labels are provided and differ, they are definitely different channels
  if (labelA !== labelB) return false;

  // If both ranges are missing, let the proximity check (frequency distance) decide
  if (!rangeA && !rangeB) return true;

  // If one has a range and the other doesn't, treat them as different
  if (!rangeA || !rangeB) return false;

  if (!Array.isArray(rangeA) || !Array.isArray(rangeB)) return false;
  if (rangeA.length < 2 || rangeB.length < 2) return false;

  // Allow small epsilon for floating-point rounding (1 Hz)
  return (
    Math.abs(rangeA[0] - rangeB[0]) < 1.0 &&
    Math.abs(rangeA[1] - rangeB[1]) < 1.0
  );
}

async function decryptNaptPayloadAtOffsets(
  fileData: ArrayBuffer,
  aesKey: CryptoKey,
  fileName: string,
  offsets: number[],
  wrappedDekBase64?: string | null,
  additionalData?: ArrayBuffer,
): Promise<ArrayBuffer> {
  let lastError: any = null;

  for (const hSize of offsets) {
    if (fileData.byteLength <= hSize + 12) continue;

    const encryptedView = new Uint8Array(fileData, hSize);
    const iv = encryptedView.subarray(0, 12);
    const ciphertext = encryptedView.subarray(12);
    const payloadParams: AesGcmParams = { name: "AES-GCM", iv };
    if (additionalData !== undefined) {
      // Make a local byte view immediately before WebCrypto consumes the AAD.
      payloadParams.additionalData = new Uint8Array(additionalData.slice(0));
    }

    try {
      if (wrappedDekBase64) {
        const wrappedDekBytes = base64ToBytes(wrappedDekBase64);
        if (wrappedDekBytes.length < 12)
          throw new Error("Invalid wrapped DEK length");

        const ivDek = wrappedDekBytes.subarray(0, 12);
        const cipherDek = wrappedDekBytes.subarray(12);

        const decryptedDek = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: ivDek as any },
          aesKey,
          cipherDek as any,
        );

        const dek = await crypto.subtle.importKey(
          "raw",
          decryptedDek as any,
          { name: "AES-GCM" },
          false,
          ["decrypt"],
        );

        return await crypto.subtle.decrypt(
          payloadParams,
          dek as CryptoKey,
          ciphertext as any,
        );
      }

      // Default: direct decryption with vault key
      return await crypto.subtle.decrypt(
        payloadParams,
        aesKey,
        ciphertext as any,
      );
    } catch (e: any) {
      lastError = e;
    }
  }

  throw (
    lastError || new Error("Decryption failed for all possible header sizes.")
  );
}

function stitchAdjacentChannels(
  channels: any[],
  _defaultFftSize: number,
  _maxSampleRateHz: number = 3_200_000,
) {
  if (!channels || channels.length <= 1) return channels;

  // Preserve the original entry order from the source file/config.
  // Group adjacent/touching channels that belong to the SAME logical channel.
  // Two hops belong to the same logical channel if they share the same
  // frequency_range (requested_min/max from the backend). This prevents
  // merging hops from different channel selections (e.g. C and B).
  const grouped: any[][] = [];
  let currentGroup = [channels[0]];

  for (let i = 1; i < channels.length; i++) {
    const ch = channels[i];
    const prev = currentGroup[currentGroup.length - 1];

    // FIRST CHECK: logical channel boundary via requested frequency_range.
    // Hops from different logical channels must NEVER be merged.
    if (
      !sameLogicalChannel(
        prev.frequency_range,
        ch.frequency_range,
        prev.label,
        ch.label,
      )
    ) {
      grouped.push(currentGroup);
      currentGroup = [ch];
      continue;
    }

    // Use actual sample rates for adjacency (no clamping — these are hardware hops)
    const prevSampleRate = prev.sample_rate_hz || _maxSampleRateHz;
    const chSampleRate = ch.sample_rate_hz || _maxSampleRateHz;

    const prevMax = (prev.center_freq_hz || 0) + prevSampleRate / 2;
    const chMin = (ch.center_freq_hz || 0) - chSampleRate / 2;

    // Group if they touch or nearly touch (allow 1kHz epsilon for float rounding)
    if (chMin <= prevMax + 1000) {
      currentGroup.push(ch);
    } else {
      grouped.push(currentGroup);
      currentGroup = [ch];
    }
  }
  grouped.push(currentGroup);

  return grouped.map((group) => {
    if (group.length === 1) return group[0];

    // Compute overall range from all channels (already trimmed by backend)
    const first = group[0];
    const last = group[group.length - 1];

    // Use actual sample rates (no clamping)
    const firstSampleRate = first.sample_rate_hz || _maxSampleRateHz;
    const lastSampleRate = last.sample_rate_hz || _maxSampleRateHz;

    const minFreq = (first.center_freq_hz || 0) - firstSampleRate / 2;
    const maxFreq = (last.center_freq_hz || 0) + lastSampleRate / 2;
    const totalSpan = maxFreq - minFreq;
    const newCenter = minFreq + totalSpan / 2;
    const requestedMins = group.reduce<number[]>((acc, c: any) => {
      const v = c.frequency_range?.[0];
      if (Number.isFinite(v)) acc.push(v);
      return acc;
    }, []);
    const requestedMaxs = group.reduce<number[]>((acc, c: any) => {
      const v = c.frequency_range?.[1];
      if (Number.isFinite(v)) acc.push(v);
      return acc;
    }, []);

    return {
      iq_data: group[0].iq_data || group[0].iq,
      display_iq_data:
        group[0].display_iq_data ||
        makeIqU8DisplayView(
          group[0].iq_data || group[0].iq,
          group[0].sample_encoding,
        ),
      sample_encoding: group[0].sample_encoding,
      center_freq_hz: newCenter,
      sample_rate_hz: totalSpan,
      bins_per_frame: group[0].bins_per_frame || _defaultFftSize,
      frequency_range:
        requestedMins.length > 0 && requestedMaxs.length > 0
          ? [Math.min(...requestedMins), Math.max(...requestedMaxs)]
          : undefined,
      frame_rate: first.frame_rate,
      hardware_sample_rate_hz: first.hardware_sample_rate_hz,
      label: first.label,
      frame_updates: first.frame_updates,
    };
  });
}

function buildCombinedFrame(
  fileDataCache: Map<string, Uint8Array | number[]>,
  freqMap: Map<string, number>,
  frame: number,
  metadataMap: Map<string, FileMetadata> = new Map(),
  fftSize: number = currentFftSize,
  _maxSampleRateHz: number = 3_200_000,
) {
  const allFileNames = new Set(fileDataCache.keys());
  if (allFileNames.size === 0) {
    console.warn("[fileWorker] buildCombinedFrame: No files in cache.");
    return null;
  }

  let minFreq = Infinity;
  let maxFreq = -Infinity;
  const fileRanges = new Map<string, { min: number; max: number }>();

  for (const name of allFileNames) {
    const freq = freqMap.get(name) ?? 0;
    const meta = metadataMap.get(name);

    // Use the actual sample rate from metadata — multi-channel captures
    // legitimately have sample rates larger than the hardware rate because
    // they represent the full channel span from multiple stitched hops.
    const sampleRate =
      meta?.capture_sample_rate_hz || meta?.sample_rate_hz || _maxSampleRateHz;

    const halfSpan = sampleRate / 2;

    const fMin = freq - halfSpan;
    const fMax = freq + halfSpan;
    fileRanges.set(name, { min: fMin, max: fMax });

    minFreq = Math.min(minFreq, fMin);
    maxFreq = Math.max(maxFreq, fMax);
  }

  if (minFreq === Infinity) return null;

  const combinedWaveform = new Float32Array(fftSize).fill(-150);
  const totalFreqSpan = maxFreq - minFreq || 1;

  for (const name of allFileNames) {
    const range = fileRanges.get(name);
    if (!range) continue;

    const raw = fileDataCache.get(name);
    if (!raw) continue;
    const spectrum = processToSpectrum(raw, frame, 0, fftSize);

    if (!spectrum) continue;

    const isPreShifted = false;

    const startBin = Math.floor(
      ((range.min - minFreq) / totalFreqSpan) * fftSize,
    );
    const endBin = Math.floor(
      ((range.max - minFreq) / totalFreqSpan) * fftSize,
    );

    const numCanvasBins = endBin - startBin;
    const N = spectrum.length;
    const halfN = Math.floor(N / 2);

    if (N > numCanvasBins) {
      for (let i = 0; i < N; i++) {
        // If data is pre-shifted, use identity mapping; otherwise fftshift
        const mappedI = isPreShifted ? i : i < halfN ? i + halfN : i - halfN;
        const targetBin = startBin + Math.floor((mappedI / N) * numCanvasBins);
        if (targetBin >= 0 && targetBin < fftSize) {
          combinedWaveform[targetBin] = Math.max(
            combinedWaveform[targetBin],
            spectrum[i],
          );
        }
      }
    } else {
      for (let targetBin = startBin; targetBin < endBin; targetBin++) {
        if (targetBin < 0 || targetBin >= fftSize) continue;
        const fraction = (targetBin - startBin) / numCanvasBins;
        const linearI = Math.min(N - 1, Math.floor(fraction * N));
        // If data is pre-shifted, use identity mapping; otherwise fftshift
        const sourceIndex = isPreShifted
          ? linearI
          : linearI < halfN
            ? linearI + halfN
            : linearI - halfN;
        combinedWaveform[targetBin] = Math.max(
          combinedWaveform[targetBin],
          spectrum[sourceIndex],
        );
      }
    }
  }

  return { waveform: combinedWaveform, range: { min: minFreq, max: maxFreq } };
}

// Worker message handling
self.onmessage = async function (e) {
  const { type, id, data } = e.data;

  try {
    switch (type) {
      case "stitchFiles": {
        const {
          files,
          settings,
          fftSize,
          aesKey: rawAesKey,
          fidoVaultKey: rawFidoVaultKey,
          captureSalt: rawCaptureSalt,
          sampleRateOptions,
          allowIntegrityFailure,
        } = data;
        let aesKey: CryptoKey | null = null;
        let fidoVaultKey: CryptoKey | null = null;

        if (rawAesKey) {
          try {
            aesKey = await crypto.subtle.importKey(
              "raw",
              rawAesKey,
              { name: "AES-GCM" },
              false,
              ["decrypt"],
            );
          } catch (e) {
            console.error("[fileWorker] Failed to import AES key:", e);
          }
        }

        if (rawFidoVaultKey) {
          try {
            fidoVaultKey = await crypto.subtle.importKey(
              "raw",
              rawFidoVaultKey,
              { name: "AES-GCM" },
              false,
              ["decrypt"],
            );
          } catch (error) {
            console.error(
              "[fileWorker] Failed to import FIDO vault key:",
              error,
            );
          }
        }

        if (fftSize) currentFftSize = fftSize;

        // DERIVE MAX SAMPLE RATE FROM OPTIONS OR FALLBACK TO 3.2MHz
        const maxSampleRateHz = sampleRateOptions?.maxSampleRateHz || 3_200_000;

        const fileDataCache = new Map();
        const freqMap = new Map();
        const metadataMap = new Map();

        let loadedCount = 0;
        let decryptionErrorCount = 0;
        let lastError: any = null;

        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          try {
            const fileName = file.fileName as string;
            const fileData = file.fileData as ArrayBuffer;
            const lower = fileName.toLowerCase();
            let playbackFileData = fileData;
            if (lower.endsWith(".enc")) {
              playbackFileData = await decryptCaptureProtectionEnvelope(
                fileData,
                rawAesKey,
                rawCaptureSalt,
              );
            }
            let rawData: Uint8Array = new Uint8Array(0);
            let metadata: FileMetadata | null = null;

            if (lower.endsWith(".iq") || lower.endsWith(".enc")) {
              const res = await loadIqFile(
                playbackFileData,
                aesKey,
                fidoVaultKey,
              );
              rawData = makeIqU8DisplayView(
                res.raw,
                res.metadata?.sample_encoding,
              );
              metadata = res.metadata;
              (metadata as any).channels_data = [
                {
                  iq_data: res.raw,
                  display_iq_data: rawData,
                  sample_encoding: metadata?.sample_encoding,
                  center_freq_hz: metadata?.center_frequency_hz || 0,
                  sample_rate_hz: metadata?.capture_sample_rate_hz || 0,
                  bins_per_frame: metadata?.fft_size,
                  frame_rate: metadata?.frame_rate,
                  frame_updates: metadata?.frame_updates,
                },
              ];
            } else if (lower.endsWith(".wav")) {
              const {
                raw,
                metadata: wavMeta,
                channels,
              } = loadWavFile(fileData);
              rawData = raw;
              metadata = wavMeta as FileMetadata;

              if (channels && channels.length > 0) {
                rawData = channels[0].display_iq_data ?? raw;
                (metadata as any).channels_data = stitchAdjacentChannels(
                  channels,
                  metadata?.fft_size || 8192,
                  maxSampleRateHz,
                );
              }
            } else if (lower.endsWith(".napt") && (aesKey || fidoVaultKey)) {
              const {
                metaObj,
                metadata: naptMetadata,
                naptBinaryFileData,
                isEncrypted,
                possibleHeaderSizes,
              } = await decodeNaptContainer(
                fileData,
                fileName,
                allowIntegrityFailure,
              );
              metadata = naptMetadata;

              const isFidoVault =
                metadata?.encryption === FIDO_VAULT_ENCRYPTION;
              const captureDecryptionKey = isFidoVault ? fidoVaultKey : aesKey;
              if (isEncrypted && !captureDecryptionKey) {
                throw new Error(
                  isFidoVault
                    ? "FIDO vault key is not available for playback; unlock the FIDO vault again"
                    : "Capture decryption key is not available",
                );
              }

              let channelsMetadata = metadata?.channels || metaObj.channels;
              if (!channelsMetadata && metaObj.offset_iq !== undefined) {
                channelsMetadata = [
                  {
                    offset_iq: metaObj.offset_iq,
                    iq_length: metaObj.iq_length,
                    center_freq_hz: metadata?.center_frequency_hz || 0,
                    sample_rate_hz: metadata?.capture_sample_rate_hz || 0,
                  },
                ];
              }

              if (channelsMetadata && channelsMetadata.length > 0) {
                let decryptedData: ArrayBuffer | null = null;
                if (!isEncrypted) {
                  const hSize =
                    possibleHeaderSizes.find(
                      (size) => naptBinaryFileData.byteLength > size + 12,
                    ) ?? 0;
                  const encryptedView = new Uint8Array(
                    naptBinaryFileData,
                    hSize,
                  );
                  decryptedData = encryptedView.buffer.slice(
                    encryptedView.byteOffset,
                  );
                } else {
                  decryptedData = await decryptNaptPayloadAtOffsets(
                    naptBinaryFileData,
                    captureDecryptionKey as CryptoKey,
                    fileName,
                    possibleHeaderSizes,
                    wrappedNaptKey(metaObj),
                    (metadata as any).payload_authentication ===
                      "public-sections-v1"
                      ? await captureAdditionalData(
                          new Uint8Array(fileData),
                          metadata.sections!.binary!.offset_bytes,
                          metadata.sections!.binary!.length_bytes,
                        )
                      : undefined,
                  );
                }

                if (!decryptedData) throw new Error("Decryption failed");

                const payloadArray = new Uint8Array(decryptedData);
                const parsedChannels: any[] = [];
                for (let j = 0; j < channelsMetadata.length; j++) {
                  const ch = channelsMetadata[j];
                  const chOffsetIq = ch.offset_iq ?? 0;
                  const nextOffsetIq =
                    j + 1 < channelsMetadata.length
                      ? (channelsMetadata[j + 1].offset_iq ??
                        payloadArray.length)
                      : payloadArray.length;
                  const iqLength =
                    ch.iq_length ?? Math.max(0, nextOffsetIq - chOffsetIq);
                  const iqBytes = payloadArray.slice(
                    chOffsetIq,
                    chOffsetIq + iqLength,
                  );
                  parsedChannels.push({
                    iq_data: iqBytes,
                    center_freq_hz: ch.center_freq_hz,
                    sample_rate_hz: ch.sample_rate_hz,
                    label: ch.label,
                    bins_per_frame: ch.bins_per_frame,
                    frame_rate: metadata?.frame_rate,
                    hardware_sample_rate_hz: metadata?.hardware_sample_rate_hz,
                    frame_updates: (metadata?.frame_updates ?? [])
                      .filter((update) =>
                        update.channel === undefined
                          ? channelsMetadata.length === 1
                          : update.channel === j,
                      )
                      .map(({ channel: _channel, ...update }) => update),
                    frequency_range: ch.requested_min_freq_hz
                      ? [ch.requested_min_freq_hz, ch.requested_max_freq_hz]
                      : undefined,
                  });
                }

                const actualFftSize = metadata?.fft_size || 2048;
                (metadata as any).raw_hardware_blocks = parsedChannels.map(
                  (ch) => ({
                    center_freq_hz: ch.center_freq_hz,
                    sample_rate_hz: ch.sample_rate_hz,
                  }),
                );

                const stitchedChannels = stitchAdjacentChannels(
                  parsedChannels,
                  actualFftSize,
                  maxSampleRateHz,
                );
                (metadata as any).channels_data = stitchedChannels;
                if (parsedChannels.length > 0)
                  rawData = parsedChannels[0].iq_data;

                const groupsToRegister =
                  stitchedChannels.length > 0
                    ? stitchedChannels
                    : parsedChannels;
                groupsToRegister.forEach((group, groupIndex) => {
                  const groupIq = group.iq_data || group.iq;
                  if (!groupIq || groupIq.length === 0) return;
                  const entryName =
                    groupIndex === 0
                      ? fileName
                      : `${fileName}__group${groupIndex}`;
                  const entryCenterHz = group.frequency_range
                    ? (group.frequency_range[0] + group.frequency_range[1]) / 2
                    : group.center_freq_hz;
                  fileDataCache.set(entryName, groupIq);
                  freqMap.set(entryName, entryCenterHz);
                  metadataMap.set(entryName, {
                    ...metadata,
                    center_frequency_hz: entryCenterHz,
                    capture_sample_rate_hz: group.sample_rate_hz,
                    sample_rate_hz: group.sample_rate_hz,
                    frequency_range:
                      group.frequency_range ?? metadata?.frequency_range,
                  });
                });
              }
            } else {
              rawData = loadC64File(fileData, fileName);
            }

            if (rawData && rawData.length > 0) {
              if (!fileDataCache.has(fileName))
                fileDataCache.set(fileName, rawData);
              if (metadata && !metadataMap.has(fileName))
                metadataMap.set(fileName, metadata);
              loadedCount++;
            }

            const baseFrequency =
              metadata?.center_frequency_hz ||
              parseFrequencyFromFilename(fileName);
            freqMap.set(
              fileName,
              baseFrequency * (1 + (settings.ppm || 0) * 1e-6),
            );

            self.postMessage({
              type: "progress",
              id,
              data: {
                current: i + 1,
                total: files.length,
                status: `Loaded ${sanitizeFilename(fileName)}`,
              },
            });
          } catch (error: any) {
            console.error(
              "[fileWorker] Failed to load %s:",
              file.fileName,
              error,
            );
            lastError = error;
            if (
              error.name === "OperationError" ||
              error.message?.includes("OperationError")
            ) {
              decryptionErrorCount++;
            }
          }
        }

        for (const secretBuffer of [
          rawAesKey,
          rawFidoVaultKey,
          rawCaptureSalt,
        ]) {
          if (secretBuffer instanceof ArrayBuffer) {
            new Uint8Array(secretBuffer).fill(0);
          }
        }

        if (loadedCount === 0) {
          if (decryptionErrorCount > 0) {
            throw new Error(
              `File decryption failed, wrong key: ${lastError?.message || "OperationError"}`,
            );
          }
          throw new Error(
            `No files could be loaded successfully: ${lastError?.message || "Unknown error"}`,
          );
        }

        const internalFftSize = fftSize || currentFftSize;
        const chunkSize = internalFftSize * BYTES_PER_IQ_SAMPLE.u8;
        const maxFrames = Math.max(
          1,
          Math.min(
            ...Array.from(fileDataCache.keys()).map((name) => {
              const raw = fileDataCache.get(name);
              return raw ? Math.floor(raw.length / chunkSize) : 1;
            }),
          ),
        );

        // Only compute the first frame for the seed display.
        // The playback animation emits raw IQ chunks per frame —
        // FFTCanvas / GPU shader handles FFT, windowing, and dB conversion.
        const firstFrame = buildCombinedFrame(
          fileDataCache,
          freqMap,
          0,
          metadataMap,
          internalFftSize,
          maxSampleRateHz,
        );
        const precomputedFrames = firstFrame ? [firstFrame] : [];

        const firstMeta = metadataMap.values().next().value;
        const initialChannels = firstMeta?.channels_data || [];

        self.postMessage({
          type: "result",
          id,
          data: {
            stitchedData: firstFrame,
            fileDataCache: Array.from(fileDataCache.entries()),
            freqMap: Array.from(freqMap.entries()),
            metadataMap: Array.from(metadataMap.entries()),
            precomputedFrames,
            maxFrames,
            loadedCount,
            channels: initialChannels,
          },
        });
        break;
      }

      default:
        throw new Error(`Unknown message type: ${type}`);
    }
  } catch (error: unknown) {
    self.postMessage({
      type: "error",
      id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
