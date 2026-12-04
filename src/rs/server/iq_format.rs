use serde::{Deserialize, Serialize};
use sha2::Digest;

const MAGIC: &[u8; 8] = b"NAPT-IQ3";
const HEADER_SIZE: usize = 40;
const TRAILER_MAGIC: &[u8; 8] = b"NAPTTRLR";
const TRAILER_HEADER_SIZE: usize = 24;
const MAX_IQ_METADATA_JSON_BYTES: usize = 1_048_576;
const MAX_IQ_FRAMES_JSON_BYTES: usize = 8 * 1_048_576;
const MAX_IQ_PRIVATE_METADATA_JSON_BYTES: usize = 1_048_576;
const INTEGRITY_PLACEHOLDER: &str =
  "0000000000000000000000000000000000000000000000000000000000000000";

// I/Q format milestones from repository history: v1-v2 are legacy/undated;
// v3 (2026-07-18), v4 (2026-08-05), v5 (2026-09-14), v6 (2026-09-23),
// and v7 (guest-mode local file playback).
// Keep format_version as the latest schema; upgraded files may additionally
// carry originalVersion to record the source version.
pub const IQ_FORMAT_VERSION: u16 = 7;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct IqMetadata {
  pub format: String,
  pub format_version: u16,
  pub interleaving: String,
  pub sample_encoding: SampleEncoding,
  #[serde(flatten)]
  pub fields: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SampleEncoding {
  pub element_type: String,
  pub bits_per_element: u8,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub storage_bits_per_element: Option<u8>,
  pub signed: bool,
  pub byte_order: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub bit_alignment: Option<String>,
  pub normalization: String,
}

impl Default for IqMetadata {
  fn default() -> Self {
    Self {
      format: "iq".into(),
      format_version: 3,
      interleaving: "IQ".into(),
      sample_encoding: SampleEncoding {
        element_type: "integer".into(),
        bits_per_element: 8,
        storage_bits_per_element: Some(8),
        signed: false,
        byte_order: "little".into(),
        bit_alignment: Some("right".into()),
        normalization: "(value - 128) / 127".into(),
      },
      fields: serde_json::Map::new(),
    }
  }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FrameUpdate {
  /// Byte offset into the raw I/Q stream; channel-scoped updates use their channel's local stream.
  pub sample_offset: u64,
  /// Elapsed capture-processing time in microseconds when this update was observed; not a hardware sample clock.
  pub timestamp_us: u64,
  /// Channel index when sample_offset is channel-local. Omitted for legacy/global updates.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub channel: Option<u32>,
  /// Semantic event type for sparse capture metadata changes.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub kind: Option<String>,
  /// Zero-based captured-frame sequence for `Frame` timestamp markers.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub frame_sequence: Option<u64>,
  /// Source that produced the bytes following this frame-boundary event.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub source_id: Option<String>,
  /// Capture job that owns this sparse update.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub job_id: Option<String>,
  pub patch: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct IqChunk {
  pub sample_offset: u64,
  pub channel: u32,
  pub data: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IqFile {
  pub metadata: IqMetadata,
  pub private_metadata: Option<serde_json::Value>,
  pub frames: Vec<FrameUpdate>,
  pub chunks: Vec<IqChunk>,
  pub trailer: Option<serde_json::Value>,
}

pub fn encode(
  file: &IqFile,
  key: Option<&[u8; 32]>,
) -> Result<Vec<u8>, String> {
  encode_versioned(file, key, IQ_FORMAT_VERSION)
}

fn encode_versioned(
  file: &IqFile,
  key: Option<&[u8; 32]>,
  version: u16,
) -> Result<Vec<u8>, String> {
  if file.metadata.interleaving != "IQ" {
    return Err(format!(
      "unsupported interleaving: {}",
      file.metadata.interleaving
    ));
  }
  if file.private_metadata.is_some() && key.is_none() {
    return Err("private metadata requires encryption".into());
  }
  if version < 4 && file.trailer.is_some() {
    return Err("IQ trailers require format version 4".into());
  }
  let mut metadata_obj = file.metadata.clone();
  metadata_obj.format_version = version;
  let frames = serde_json::to_vec(&file.frames).map_err(|e| e.to_string())?;
  let mut payload = Vec::new();
  if let Some(private) = &file.private_metadata {
    let bytes = serde_json::to_vec(private).map_err(|e| e.to_string())?;
    payload.extend_from_slice(b"PMD3");
    payload.extend_from_slice(&(bytes.len() as u64).to_le_bytes());
    payload.extend_from_slice(&bytes);
  }
  for chunk in &file.chunks {
    payload.extend_from_slice(&chunk.sample_offset.to_le_bytes());
    payload.extend_from_slice(&chunk.channel.to_le_bytes());
    payload.extend_from_slice(&(chunk.data.len() as u64).to_le_bytes());
    payload.extend_from_slice(&chunk.data);
  }
  let authenticated = key.is_some() && version >= 5;
  if authenticated {
    metadata_obj.fields.insert(
      "payload_authentication".into(),
      serde_json::json!("public-sections-v1"),
    );
  }
  let plaintext = payload.clone();
  if key.is_some() {
    payload.resize(payload.len() + 28, 0);
  }
  let trailer_json = if version >= 4 {
    let mut trailer = file
      .trailer
      .clone()
      .unwrap_or_else(|| serde_json::json!({}));
    if version >= 5 {
      trailer["integrity"] = serde_json::json!({
        "algorithm": "SHA-256",
        "scope": "file-with-integrity-digest-placeholder",
        "digest": INTEGRITY_PLACEHOLDER,
      });
    }
    serde_json::to_vec(&trailer).map_err(|e| e.to_string())?
  } else {
    Vec::new()
  };
  let trailer_len = if version >= 4 {
    TRAILER_HEADER_SIZE + trailer_json.len()
  } else {
    0
  };
  let mut metadata = Vec::new();
  let mut binary_offset = 0usize;
  let mut trailer_offset = 0usize;
  for _ in 0..8 {
    if version >= 4 {
      metadata_obj.fields.insert(
        "sections".into(),
        serde_json::json!({
          "binary": { "offset_bytes": binary_offset, "length_bytes": payload.len(), "encoding": "iq_u8_interleaved", "encrypted": key.is_some() },
          "trailer": { "offset_bytes": trailer_offset, "length_bytes": trailer_len, "encoding": "utf8_json", "version": if version >= 5 { 2 } else { 1 } }
        }),
      );
    }
    metadata = serde_json::to_vec(&metadata_obj).map_err(|e| e.to_string())?;
    let next_binary_offset = HEADER_SIZE + metadata.len() + frames.len();
    let next_trailer_offset = next_binary_offset + payload.len();
    if binary_offset == next_binary_offset
      && trailer_offset == next_trailer_offset
    {
      break;
    }
    binary_offset = next_binary_offset;
    trailer_offset = next_trailer_offset;
  }
  let header_len = HEADER_SIZE + metadata.len() + frames.len();
  let mut out = Vec::with_capacity(header_len + payload.len() + trailer_len);
  out.extend_from_slice(MAGIC);
  out.extend_from_slice(&(metadata.len() as u64).to_le_bytes());
  out.extend_from_slice(&(frames.len() as u64).to_le_bytes());
  out.extend_from_slice(&(payload.len() as u64).to_le_bytes());
  out.extend_from_slice(&[u8::from(key.is_some())]);
  out.extend_from_slice(&[0; 7]);
  out.extend_from_slice(&metadata);
  out.extend_from_slice(&frames);
  out.extend_from_slice(&payload);
  if version >= 4 {
    out.extend_from_slice(TRAILER_MAGIC);
    out.push(if version >= 5 { 2 } else { 1 });
    out.extend_from_slice(&[0; 7]);
    out.extend_from_slice(&(trailer_json.len() as u64).to_le_bytes());
    out.extend_from_slice(&trailer_json);
  }
  if let Some(key) = key {
    let aad = if authenticated {
      crate::crypto::capture_aad(&out, header_len, payload.len())?
    } else {
      vec![]
    };
    let ciphertext =
      crate::crypto::encrypt_payload_binary_aad(key, &plaintext, &aad)
        .map_err(|e| e.to_string())?;
    out[header_len..header_len + payload.len()].copy_from_slice(&ciphertext);
  }
  if version >= 5 {
    let digest = sha2::Sha256::digest(&out);
    let digest = digest
      .iter()
      .map(|byte| format!("{byte:02x}"))
      .collect::<String>();
    let range = crate::crypto::capture_digest_range(&out, trailer_offset)?;
    out[range].copy_from_slice(digest.as_bytes());
  }
  Ok(out)
}

#[cfg(test)]
fn encode_legacy_v3(
  file: &IqFile,
  key: Option<&[u8; 32]>,
) -> Result<Vec<u8>, String> {
  encode_versioned(file, key, 3)
}

pub fn decode(bytes: &[u8], key: Option<&[u8; 32]>) -> Result<IqFile, String> {
  if bytes.len() < HEADER_SIZE || &bytes[..8] != MAGIC {
    return Err("invalid IQ v3 header".into());
  }
  let read_u64 = |start: usize| -> Result<u64, String> {
    bytes
      .get(start..start + 8)
      .ok_or("truncated IQ header".into())
      .map(|v| u64::from_le_bytes(v.try_into().unwrap()))
  };
  let metadata_len = usize::try_from(read_u64(8)?)
    .map_err(|_| "invalid IQ metadata length".to_string())?;
  let frames_len = usize::try_from(read_u64(16)?)
    .map_err(|_| "invalid IQ frame length".to_string())?;
  let payload_len = usize::try_from(read_u64(24)?)
    .map_err(|_| "invalid IQ payload length".to_string())?;
  if metadata_len > MAX_IQ_METADATA_JSON_BYTES {
    return Err("IQ metadata JSON exceeds size limit".into());
  }
  if frames_len > MAX_IQ_FRAMES_JSON_BYTES {
    return Err("IQ frame JSON exceeds size limit".into());
  }
  let encrypted = bytes[32] != 0;
  let metadata_start = HEADER_SIZE;
  let frames_start = metadata_start
    .checked_add(metadata_len)
    .ok_or("invalid IQ metadata length")?;
  let payload_start = frames_start
    .checked_add(frames_len)
    .ok_or("invalid IQ frame length")?;
  let payload_end = payload_start
    .checked_add(payload_len)
    .ok_or("invalid IQ payload length")?;
  if payload_end > bytes.len() {
    return Err("truncated IQ payload".into());
  }
  let metadata: IqMetadata =
    serde_json::from_slice(&bytes[metadata_start..frames_start])
      .map_err(|e| e.to_string())?;
  if metadata.interleaving != "IQ" {
    return Err(format!(
      "unsupported interleaving: {}",
      metadata.interleaving
    ));
  }
  let frames: Vec<FrameUpdate> =
    serde_json::from_slice(&bytes[frames_start..payload_start])
      .map_err(|e| e.to_string())?;
  let trailer = if metadata.format_version >= 4 {
    let sections = metadata
      .fields
      .get("sections")
      .ok_or("missing IQ v4 section index")?;
    let binary = sections.get("binary").ok_or("missing IQ binary section")?;
    let trailer_section = sections
      .get("trailer")
      .ok_or("missing IQ trailer section")?;
    let expected_offset = binary
      .get("offset_bytes")
      .and_then(|value| value.as_u64())
      .and_then(|value| usize::try_from(value).ok())
      .ok_or("invalid IQ binary offset")?;
    let expected_length = binary
      .get("length_bytes")
      .and_then(|value| value.as_u64())
      .and_then(|value| usize::try_from(value).ok())
      .ok_or("invalid IQ binary length")?;
    if expected_offset != payload_start || expected_length != payload_len {
      return Err("IQ binary section does not match payload".into());
    }
    let trailer_start = payload_end;
    let expected_trailer_offset = trailer_section
      .get("offset_bytes")
      .and_then(|value| value.as_u64())
      .and_then(|value| usize::try_from(value).ok())
      .ok_or("invalid IQ trailer offset")?;
    let expected_trailer_length = trailer_section
      .get("length_bytes")
      .and_then(|value| value.as_u64())
      .and_then(|value| usize::try_from(value).ok())
      .ok_or("invalid IQ trailer length")?;
    let trailer_header_end = trailer_start
      .checked_add(TRAILER_HEADER_SIZE)
      .ok_or_else(|| "invalid IQ trailer length".to_string())?;
    if trailer_header_end > bytes.len()
      || &bytes[trailer_start..trailer_start + 8] != TRAILER_MAGIC
    {
      return Err("missing IQ v4 trailer".into());
    }
    let trailer_json_len = usize::try_from(u64::from_le_bytes(
      bytes[trailer_start + 16..trailer_header_end]
        .try_into()
        .unwrap(),
    ))
    .map_err(|_| "invalid IQ trailer length".to_string())?;
    let trailer_end = trailer_header_end
      .checked_add(trailer_json_len)
      .ok_or_else(|| "invalid IQ trailer length".to_string())?;
    if trailer_end != bytes.len() {
      return Err("invalid IQ trailer length".into());
    }
    if expected_trailer_offset != trailer_start
      || expected_trailer_length != TRAILER_HEADER_SIZE + trailer_json_len
    {
      return Err("IQ trailer section does not match payload".into());
    }
    let trailer_json = &bytes[trailer_header_end..trailer_end];
    let trailer_json = crate::crypto::bounded_json_input(
      trailer_json,
      crate::crypto::MAX_CAPTURE_TRAILER_JSON_BYTES,
    )
    .ok_or_else(|| "IQ trailer JSON exceeds size limit".to_string())?;
    Some(
      serde_json::from_slice(trailer_json)
        .map_err(|e| format!("invalid IQ trailer JSON: {e}"))?,
    )
  } else {
    None
  };
  if metadata.format_version >= 5 {
    let integrity_trailer = trailer
      .as_ref()
      .ok_or_else(|| "missing IQ integrity trailer".to_string())?;
    crate::crypto::verify_capture_integrity_with_trailer(
      bytes,
      payload_end,
      integrity_trailer,
    )?;
  }
  let mut payload = bytes[payload_start..payload_end].to_vec();
  if encrypted {
    let key = key.ok_or("IQ file is encrypted")?;
    payload = crate::crypto::decrypt_payload_binary_aad(
      key,
      &payload,
      &if metadata
        .fields
        .get("payload_authentication")
        .and_then(|v| v.as_str())
        == Some("public-sections-v1")
      {
        crate::crypto::capture_aad(bytes, payload_start, payload_len)?
      } else {
        vec![]
      },
    )
    .map_err(|e| format!("IQ decryption failed: {e}"))?;
  }
  let mut chunks = Vec::new();
  let mut private_metadata = None;
  let mut offset = 0;
  while offset < payload.len() {
    if payload.len() - offset >= 12 && &payload[offset..offset + 4] == b"PMD3" {
      let len = usize::try_from(u64::from_le_bytes(
        payload[offset + 4..offset + 12].try_into().unwrap(),
      ))
      .map_err(|_| "invalid private metadata length".to_string())?;
      if len > MAX_IQ_PRIVATE_METADATA_JSON_BYTES {
        return Err("IQ private metadata JSON exceeds size limit".into());
      }
      offset += 12;
      let private_end = offset
        .checked_add(len)
        .filter(|end| *end <= payload.len())
        .ok_or_else(|| "truncated private metadata".to_string())?;
      private_metadata = Some(
        serde_json::from_slice(&payload[offset..private_end])
          .map_err(|e| e.to_string())?,
      );
      offset = private_end;
      continue;
    }
    if offset + 20 > payload.len() {
      return Err("truncated IQ chunk".into());
    }
    let sample_offset =
      u64::from_le_bytes(payload[offset..offset + 8].try_into().unwrap());
    let channel =
      u32::from_le_bytes(payload[offset + 8..offset + 12].try_into().unwrap());
    let len =
      u64::from_le_bytes(payload[offset + 12..offset + 20].try_into().unwrap())
        as usize;
    offset += 20;
    if offset + len > payload.len() {
      return Err("truncated IQ chunk data".into());
    }
    chunks.push(IqChunk {
      sample_offset,
      channel,
      data: payload[offset..offset + len].to_vec(),
    });
    offset += len;
  }
  Ok(IqFile {
    metadata,
    private_metadata,
    frames,
    chunks,
    trailer,
  })
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn round_trips_chunked_iq_with_sparse_updates() {
    let file = IqFile {
      metadata: IqMetadata::default(),
      private_metadata: Some(
        serde_json::json!({"serial_number": "trusted-only"}),
      ),
      frames: vec![FrameUpdate {
        sample_offset: 4,
        timestamp_us: 25,
        channel: None,
        kind: None,
        frame_sequence: None,
        source_id: None,
        job_id: None,
        patch: serde_json::json!({"center_frequency_hz": 137500000}),
      }],
      chunks: vec![IqChunk {
        sample_offset: 0,
        channel: 0,
        data: vec![1, 2, 3, 4],
      }],
      trailer: None,
    };
    let key = [7u8; 32];
    let encoded = encode_legacy_v3(&file, Some(&key)).unwrap();
    let decoded = decode(&encoded, Some(&key)).unwrap();
    assert_eq!(decoded.metadata.format, "iq");
    assert_eq!(decoded.metadata.format_version, 3);
    assert_eq!(decoded.metadata.interleaving, "IQ");
    assert_eq!(decoded.private_metadata, file.private_metadata);
    assert_eq!(decoded.frames, file.frames);
    assert_eq!(decoded.chunks, file.chunks);
  }

  #[test]
  fn rejects_unknown_interleaving() {
    let mut metadata = IqMetadata::default();
    metadata.interleaving = "QI".into();
    let err = encode(
      &IqFile {
        metadata,
        private_metadata: None,
        frames: vec![],
        chunks: vec![],
        trailer: None,
      },
      None,
    )
    .unwrap_err();
    assert!(err.contains("interleaving"));
  }

  #[test]
  fn v7_round_trips_section_index_and_readable_trailer() {
    let mut metadata = IqMetadata::default();
    metadata
      .fields
      .insert("originalVersion".into(), serde_json::json!(5));
    let file = IqFile {
      metadata,
      private_metadata: None,
      frames: vec![],
      chunks: vec![IqChunk {
        sample_offset: 0,
        channel: 0,
        data: vec![1, 2, 3, 4],
      }],
      trailer: Some(serde_json::json!({
        "processing": { "operation": "demod", "algorithm": "fm" },
        "reference": { "location": { "lat": 1.0, "lng": 2.0 } }
      })),
    };

    let encoded = encode(&file, None).expect("encode v4 IQ");
    let decoded = decode(&encoded, None).expect("decode v4 IQ");
    assert_eq!(decoded.metadata.format_version, 7);
    assert_eq!(
      decoded.metadata.fields["originalVersion"],
      serde_json::json!(5)
    );
    assert_eq!(decoded.chunks[0].data, vec![1, 2, 3, 4]);
    assert_eq!(
      decoded
        .trailer
        .as_ref()
        .and_then(|trailer| trailer["processing"].as_object()),
      file
        .trailer
        .as_ref()
        .and_then(|trailer| trailer["processing"].as_object())
    );
    assert_eq!(
      decoded
        .trailer
        .as_ref()
        .and_then(|trailer| trailer["integrity"]["algorithm"].as_str()),
      Some("SHA-256")
    );

    let sections = decoded
      .metadata
      .fields
      .get("sections")
      .expect("section index");
    assert!(sections["binary"]["length_bytes"].as_u64().unwrap() > 0);
    assert!(sections["trailer"]["length_bytes"].as_u64().unwrap() > 0);
  }

  #[test]
  fn v7_preserves_channel_identity_for_frame_updates() {
    let frame: FrameUpdate = serde_json::from_value(serde_json::json!({
      "sample_offset": 4,
      "timestamp_us": 25,
      "channel": 1,
      "patch": { "center_frequency_hz": 137500000 }
    }))
    .expect("decode channel-scoped frame update");
    let file = IqFile {
      metadata: IqMetadata::default(),
      private_metadata: None,
      frames: vec![frame],
      chunks: vec![IqChunk {
        sample_offset: 0,
        channel: 1,
        data: vec![1, 2, 3, 4],
      }],
      trailer: None,
    };

    let decoded = decode(&encode(&file, None).expect("encode V7"), None)
      .expect("decode V7");
    let decoded_frame = serde_json::to_value(&decoded.frames[0])
      .expect("serialize decoded frame update");
    assert_eq!(decoded_frame["channel"], 1);
  }

  #[test]
  fn legacy_v3_iq_without_trailer_still_decodes() {
    let file = IqFile {
      metadata: IqMetadata::default(),
      private_metadata: None,
      frames: vec![],
      chunks: vec![IqChunk {
        sample_offset: 0,
        channel: 0,
        data: vec![9, 8],
      }],
      trailer: None,
    };
    let mut encoded = encode_legacy_v3(&file, None).expect("encode legacy IQ");
    assert_eq!(decode(&encoded, None).unwrap().trailer, None);
    encoded.extend_from_slice(b"legacy trailing bytes");
    assert_eq!(decode(&encoded, None).unwrap().chunks[0].data, vec![9, 8]);
  }
}

#[cfg(test)]
mod authenticated_capture_tests {
  use super::*;
  fn sample() -> IqFile {
    let mut metadata = IqMetadata::default();
    metadata
      .fields
      .insert("center_frequency_hz".into(), serde_json::json!(137500000));
    metadata
      .fields
      .insert("label".into(), serde_json::json!("0".repeat(64)));
    IqFile {
      metadata,
      private_metadata: None,
      frames: vec![],
      chunks: vec![IqChunk {
        sample_offset: 0,
        channel: 0,
        data: vec![1, 2, 3, 4],
      }],
      trailer: None,
    }
  }
  #[test]
  fn rejects_tampering_even_with_recomputed_checksum() {
    let key = [42; 32];
    let mut bytes = encode(&sample(), Some(&key)).unwrap();
    assert_eq!(
      decode(&bytes, Some(&key)).unwrap().chunks[0].data,
      vec![1, 2, 3, 4]
    );
    let at = bytes.windows(9).position(|b| b == b"137500000").unwrap();
    bytes[at..at + 9].copy_from_slice(b"999500000");
    assert!(decode(&bytes, Some(&key))
      .unwrap_err()
      .contains("integrity"));
    let start = 40
      + u64::from_le_bytes(bytes[8..16].try_into().unwrap()) as usize
      + u64::from_le_bytes(bytes[16..24].try_into().unwrap()) as usize;
    let end =
      start + u64::from_le_bytes(bytes[24..32].try_into().unwrap()) as usize;
    let range = crate::crypto::capture_digest_range(&bytes, end).unwrap();
    bytes[range.clone()].fill(b'0');
    let digest = sha2::Sha256::digest(&bytes)
      .iter()
      .map(|b| format!("{b:02x}"))
      .collect::<String>();
    bytes[range].copy_from_slice(digest.as_bytes());
    crate::crypto::verify_capture_integrity(&bytes, end).unwrap();
    assert!(decode(&bytes, Some(&key))
      .unwrap_err()
      .contains("decryption"));
  }
  #[test]
  fn plaintext_checksum_detects_corruption() {
    let mut bytes = encode(&sample(), None).unwrap();
    let at = bytes.windows(9).position(|b| b == b"137500000").unwrap();
    bytes[at] = b'9';
    assert!(decode(&bytes, None).unwrap_err().contains("integrity"));
  }
}
