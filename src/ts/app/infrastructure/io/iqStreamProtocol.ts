import type { IqFrameStatus } from "@n-apt/consts/schemas/websocket";
import type { IqSampleEncoding } from "@n-apt/math/iqSamples";

const V2_FIXED_HEADER_BYTES = 56;
const V3_FIXED_HEADER_BYTES = 60;
const V2_MAGIC = [0x4e, 0x41, 0x50, 0x54] as const;

/** Metadata carried outside the encrypted I/Q sample payload. */
export type IqFrameEnvelopeMetadata = {
  protocol_version: 2 | 3;
  source_id: string;
  stream_epoch: number;
  sequence: number;
  timestamp: number;
  center_frequency_hz: number;
  data_type: number;
  sample_rate: number;
  flags?: number;
  frame_status?: IqFrameStatus;
  /** False when this frame carries a held, previously acquired I/Q buffer. */
  is_fresh?: boolean;
  /** V3 only: encrypted plaintext begins with this many U8 display bytes. */
  display_payload_bytes?: number;
  /** V3 only: interpretation for the native-depth demodulation suffix. */
  iq_sample_encoding?: IqSampleEncoding;
};
/** A validated wire envelope whose payload is still encrypted. */
export type DecodedIqFrameEnvelope = {
  metadata: IqFrameEnvelopeMetadata;
  encryptedPayload: Uint8Array;
};

const isV2Envelope = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 && V2_MAGIC.every((value, index) => bytes[index] === value);

const readSafeU64 = (view: DataView, offset: number, field: string): number => {
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Invalid I/Q frame ${field}: exceeds JavaScript precision`);
  }
  return Number(value);
};

const validateIqMetadata = (dataType: number, sampleRate: number): void => {
  if (dataType !== 1) {
    throw new Error(`Invalid I/Q frame data type: ${dataType}`);
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error(`Invalid I/Q frame sample rate: ${sampleRate}`);
  }
};

const FRAME_STATUS_BY_WIRE: readonly IqFrameStatus[] = [
  "receiving",
  "standby",
  "transmitting",
  "paused",
];

const decodeFrameStatus = (value: number): IqFrameStatus => {
  const status = FRAME_STATUS_BY_WIRE[value];
  if (!status) {
    throw new Error(`Invalid I/Q frame status: ${value}`);
  }
  return status;
};

/**
 * Decode and validate the source-scoped v2/v3 envelope. The returned payload
 * is a zero-copy view and remains encrypted.
 */
export const decodeIqFrameEnvelope = (
  buffer: ArrayBuffer,
): DecodedIqFrameEnvelope => {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < V2_FIXED_HEADER_BYTES) {
    throw new Error("Invalid I/Q frame: shorter than the v2 fixed header");
  }
  const view = new DataView(buffer);
  if (!isV2Envelope(bytes)) {
    throw new Error("Invalid I/Q frame: unsupported protocol magic");
  }
  const wireVersion = view.getUint8(4);
  if (wireVersion !== 2 && wireVersion !== 3) {
    throw new Error(`Invalid I/Q frame version: ${wireVersion}`);
  }
  const version: 2 | 3 = wireVersion;
  const fixedHeaderBytes =
    version === 2 ? V2_FIXED_HEADER_BYTES : V3_FIXED_HEADER_BYTES;
  if (bytes.length < fixedHeaderBytes) {
    throw new Error(`Invalid I/Q frame: truncated v${version} header`);
  }
  const flags = view.getUint8(5);
  const frameStatus = view.getUint8(10);
  const freshnessFlag = view.getUint8(11);
  const headerLength = view.getUint16(6, true);
  const sourceIdLength = view.getUint16(8, true);
  if (freshnessFlag > 1) {
    throw new Error(`Invalid I/Q frame freshness: ${freshnessFlag}`);
  }
  if (
    headerLength < fixedHeaderBytes ||
    headerLength !== fixedHeaderBytes + sourceIdLength ||
    headerLength >= bytes.length
  ) {
    throw new Error("Invalid I/Q frame header length");
  }

  let sourceId: string;
  try {
    sourceId = new TextDecoder("utf-8", { fatal: true })
      .decode(new Uint8Array(buffer, fixedHeaderBytes, sourceIdLength))
      .trim();
  } catch {
    throw new Error("Invalid I/Q frame source ID: invalid UTF-8");
  }
  if (!sourceId) {
    throw new Error("Invalid I/Q frame header: empty source ID");
  }
  const dataType = view.getUint32(48, true);
  const sampleRate = view.getUint32(52, true);
  validateIqMetadata(dataType, sampleRate);
  let sampleEncoding: IqSampleEncoding | undefined;
  let displayPayloadBytes: number | undefined;
  if (version === 3) {
    const bits = view.getUint8(12);
    const storageBits = view.getUint8(13);
    const encodingFlags = view.getUint8(14);
    if (
      ![8, 10, 12, 16].includes(bits) ||
      ![8, 16].includes(storageBits) ||
      bits > storageBits ||
      (encodingFlags & ~0b111) !== 0 ||
      view.getUint8(15) !== 0
    ) {
      throw new Error("Invalid I/Q frame encoding metadata");
    }
    displayPayloadBytes = view.getUint32(56, true);
    if (displayPayloadBytes === 0 || displayPayloadBytes % 2 !== 0) {
      throw new Error("Invalid I/Q frame display payload length");
    }
    sampleEncoding = {
      element_type: "integer",
      bits_per_element: bits as IqSampleEncoding["bits_per_element"],
      storage_bits_per_element: storageBits as 8 | 16,
      signed: (encodingFlags & 1) !== 0,
      byte_order: (encodingFlags & 2) !== 0 ? "big" : "little",
      bit_alignment: (encodingFlags & 4) !== 0 ? "left" : "right",
      normalization:
        (encodingFlags & 1) !== 0
          ? "value / midpoint"
          : "(value - midpoint) / midpoint",
    };
  }
  const encryptedPayload = new Uint8Array(buffer, headerLength);
  if (encryptedPayload.length === 0) {
    throw new Error("Invalid I/Q frame: empty encrypted payload");
  }

  return {
    metadata: {
      protocol_version: version,
      source_id: sourceId,
      stream_epoch: readSafeU64(view, 16, "stream epoch"),
      sequence: readSafeU64(view, 24, "sequence"),
      timestamp: readSafeU64(view, 32, "timestamp"),
      center_frequency_hz: readSafeU64(view, 40, "center frequency"),
      data_type: dataType,
      sample_rate: sampleRate,
      flags,
      frame_status: decodeFrameStatus(frameStatus),
      is_fresh: freshnessFlag === 0,
      ...(displayPayloadBytes !== undefined
        ? { display_payload_bytes: displayPayloadBytes }
        : {}),
      ...(sampleEncoding ? { iq_sample_encoding: sampleEncoding } : {}),
    },
    encryptedPayload,
  };
};

export type DecryptedIqFramePayload = {
  iq_data: Uint8Array;
  demod_iq_data?: Uint8Array;
  iq_sample_encoding?: IqSampleEncoding;
};

/** Split a decrypted v2/v3 source frame into display and demodulation data. */
export const decodeIqFramePayload = (
  plaintext: Uint8Array,
  metadata: IqFrameEnvelopeMetadata,
): DecryptedIqFramePayload => {
  if (metadata.protocol_version === 2) return { iq_data: plaintext };
  const displayLength = metadata.display_payload_bytes;
  const encoding = metadata.iq_sample_encoding;
  if (
    displayLength === undefined ||
    displayLength > plaintext.byteLength ||
    !encoding
  ) {
    throw new Error("Invalid decrypted v3 I/Q payload");
  }
  const demodIqData = plaintext.subarray(displayLength);
  const componentBytes = (encoding.storage_bits_per_element ?? 8) / 8;
  if (
    demodIqData.length === 0 ||
    demodIqData.length % (2 * componentBytes) !== 0 ||
    demodIqData.length !== displayLength * componentBytes
  ) {
    throw new Error("Invalid high-precision I/Q payload length");
  }
  return {
    iq_data: plaintext.subarray(0, displayLength),
    demod_iq_data: demodIqData,
    iq_sample_encoding: encoding,
  };
};
