use n_apt_backend::crypto;
use n_apt_backend::sdr::processor::{CaptureChannel, CaptureResult};
use n_apt_backend::server::{iq_format, utils::save_capture_file_multi};
use serde_json::Value;
use std::fs;

fn capture(file_type: &str, encrypted: bool, case: &str) -> CaptureResult {
  CaptureResult {
    job_id: format!("iq_format_acceptance_{case}"),
    channels: vec![CaptureChannel {
      center_freq_hz: 137_500_000.0,
      sample_rate_hz: 3_200_000.0,
      requested_min_freq_hz: None,
      requested_max_freq_hz: None,
      iq_data: vec![128, 129, 127, 126, 130, 125, 129, 126],
      sample_encoding: Default::default(),
      spectrum_data: Vec::new(),
      bins_per_frame: 4,
      label: None,
    }],
    file_type: file_type.to_string(),
    acquisition_mode: "whole_sample".to_string(),
    duration_mode: "timed".to_string(),
    encrypted,
    fido_vault: false,
    vault_key: None,
    vault_key_recovery: None,
    fft_size: 4,
    duration_s: 1.0,
    actual_frame_count: 1,
    fft_window: "Rectangular".to_string(),
    gain: 1.0,
    ppm: 0,
    app_ppm: 0,
    use_app_ppm_correction: false,
    correction_applied: false,
    tuner_agc: false,
    rtl_agc: false,
    source_device: "Acceptance SDR".to_string(),
    hardware_sample_rate_hz: 3_200_000.0,
    overall_center_frequency_hz: 137_500_000.0,
    overall_capture_sample_rate_hz: 3_200_000.0,
    geolocation: None,
    frequency_range: None,
    ref_based_demod_baseline: None,
    capture_labels: None,
    is_mock_apt: false,
    is_ephemeral: false,
    dek: None,
    bandwidth: None,
    bandwidth_center_frequency: None,
    frame_updates: vec![iq_format::FrameUpdate {
      sample_offset: 0,
      timestamp_us: 1_234,
      channel: None,
      kind: Some("PatchOptionsApplied".to_string()),
      frame_sequence: None,
      source_id: Some("rtl-sdr-acceptance".to_string()),
      job_id: Some(format!("iq_format_acceptance_{case}")),
      patch: serde_json::json!({ "center_frequency_hz": 137_500_000 }),
    }],
    device_profile: Some(serde_json::json!({ "kind": "Acceptance SDR" })),
  }
}

#[test]
fn backend_fido_vault_capture_writes_cross_language_playback_fixtures() {
  let vault_key = crypto::derive_key("fido-vault-cross-language-key");
  let recovery_wrapper = serde_json::json!({
    "format": "AES-256-GCM-RECOVERY-V1",
    "salt": "c2FsdA==",
    "nonce": "bm9uY2U=",
    "ciphertext": "Y2lwaGVydGV4dA=="
  });
  let mut napt = capture(".napt", true, "fido_cross_language_napt");
  napt.fido_vault = true;
  napt.vault_key = Some(vault_key);
  napt.vault_key_recovery = Some(recovery_wrapper.clone());
  napt.fft_size = 2;
  napt.channels[0].bins_per_frame = 2;
  napt.channels[0].iq_data = vec![128; 600 * 4];
  napt.actual_frame_count = 600;
  napt.frame_updates = (0..600)
    .map(|frame| iq_format::FrameUpdate {
      sample_offset: frame * 4,
      timestamp_us: (frame + 1) * 1_000,
      channel: None,
      kind: Some("Frame".to_string()),
      frame_sequence: Some(frame),
      source_id: None,
      job_id: None,
      patch: serde_json::json!({}),
    })
    .collect();

  let mut iq = capture(".iq", true, "fido_cross_language_iq");
  iq.fido_vault = true;
  iq.vault_key = Some(vault_key);
  iq.vault_key_recovery = Some(recovery_wrapper);
  iq.fft_size = 2;
  iq.channels[0].bins_per_frame = 2;
  iq.channels[0].iq_data =
    vec![128, 127, 129, 126, 130, 125, 131, 124, 132, 123, 133, 122];
  iq.actual_frame_count = 3;
  iq.frame_updates = (0..3)
    .map(|frame| iq_format::FrameUpdate {
      sample_offset: frame * 4,
      timestamp_us: (frame + 1) * 1_000,
      channel: None,
      kind: Some("Frame".to_string()),
      frame_sequence: Some(frame),
      source_id: None,
      job_id: None,
      patch: serde_json::json!({}),
    })
    .collect();

  let Some(napt_path) =
    std::env::var_os("NAPT_FIDO_NAPT_CROSS_LANGUAGE_FIXTURE")
  else {
    panic!("NAPT_FIDO_NAPT_CROSS_LANGUAGE_FIXTURE must be set by the integration harness");
  };
  let Some(iq_path) = std::env::var_os("NAPT_FIDO_IQ_CROSS_LANGUAGE_FIXTURE")
  else {
    panic!("NAPT_FIDO_IQ_CROSS_LANGUAGE_FIXTURE must be set by the integration harness");
  };

  let napt_artifact =
    save_capture_file_multi(&napt, &vault_key).expect("write FIDO NAPT");
  let napt_bytes =
    fs::read(&napt_artifact.path).expect("read backend FIDO NAPT");
  let napt_header = napt_header(&napt_bytes);
  assert_eq!(
    napt_header["metadata"]["encryption"],
    "AES-256-GCM-FIDO-VAULT-V1"
  );
  assert_eq!(
    napt_header["metadata"]["center_frequency_hz"],
    137_500_000.0
  );
  assert!(
    napt_bytes.len() > 8192,
    "FIDO frame metadata should enlarge the public header"
  );
  fs::write(napt_path, napt_bytes).expect("write cross-language NAPT fixture");
  fs::remove_file(napt_artifact.path).expect("remove temporary NAPT artifact");

  let iq_artifact =
    save_capture_file_multi(&iq, &vault_key).expect("write FIDO IQ");
  let iq_bytes = fs::read(&iq_artifact.path).expect("read backend FIDO IQ");
  let decoded_iq = iq_format::decode(&iq_bytes, Some(&vault_key))
    .expect("decrypt backend FIDO IQ");
  assert_eq!(
    decoded_iq.metadata.fields["encryption"],
    "AES-256-GCM-FIDO-VAULT-V1"
  );
  assert_eq!(decoded_iq.chunks[0].data, iq.channels[0].iq_data);
  fs::write(iq_path, iq_bytes).expect("write cross-language IQ fixture");
  fs::remove_file(iq_artifact.path).expect("remove temporary IQ artifact");
}

#[test]
fn backend_wav_capture_writes_cross_language_playback_fixture() {
  let Some(wav_path) = std::env::var_os("NAPT_WAV_CROSS_LANGUAGE_FIXTURE")
  else {
    panic!(
      "NAPT_WAV_CROSS_LANGUAGE_FIXTURE must be set by the integration harness"
    );
  };
  let mut wav = capture(".wav", false, "wav_cross_language");
  wav.channels[0].iq_data =
    vec![128, 127, 129, 126, 130, 125, 131, 124, 132, 123, 133, 122];
  wav.fft_size = 2;
  wav.channels[0].bins_per_frame = 2;
  wav.actual_frame_count = 3;
  wav.frame_updates = (0..3)
    .map(|frame| iq_format::FrameUpdate {
      sample_offset: frame * 4,
      timestamp_us: (frame + 1) * 1_000,
      channel: None,
      kind: Some("Frame".to_string()),
      frame_sequence: Some(frame),
      source_id: None,
      job_id: None,
      patch: serde_json::json!({}),
    })
    .collect();

  let artifact =
    save_capture_file_multi(&wav, &key()).expect("write backend WAV");
  let bytes = fs::read(&artifact.path).expect("read backend WAV");
  assert_eq!(&bytes[..4], b"RIFF");
  assert_eq!(&bytes[8..12], b"WAVE");
  let metadata_marker = bytes
    .windows(4)
    .position(|chunk| chunk == b"nAPT")
    .expect("WAV metadata chunk");
  let metadata_length = u32::from_le_bytes(
    bytes[metadata_marker + 4..metadata_marker + 8]
      .try_into()
      .expect("WAV metadata size"),
  ) as usize;
  let metadata_bytes =
    &bytes[metadata_marker + 8..metadata_marker + 8 + metadata_length];
  let metadata_end = metadata_bytes
    .iter()
    .position(|byte| *byte == 0)
    .unwrap_or(metadata_bytes.len());
  let metadata: Value = serde_json::from_slice(&metadata_bytes[..metadata_end])
    .expect("WAV metadata JSON");
  assert_eq!(metadata["format"], "wav");
  assert_eq!(metadata["encrypted"], false);
  assert_eq!(metadata["center_frequency_hz"], 137_500_000.0);
  assert_eq!(
    metadata["frame_updates"],
    serde_json::json!(wav.frame_updates)
  );
  fs::write(wav_path, bytes).expect("write cross-language WAV fixture");
  fs::remove_file(artifact.path).expect("remove temporary WAV artifact");
}

fn key() -> [u8; 32] {
  crypto::derive_key("iq-format-acceptance-key")
}

fn napt_header(bytes: &[u8]) -> Value {
  let newline = bytes
    .iter()
    .position(|byte| *byte == b'\n')
    .expect("NAPT header newline");
  serde_json::from_slice(&bytes[..newline]).expect("valid NAPT JSON header")
}

#[test]
fn backend_capture_writer_format_and_encryption_matrix_is_explicit() {
  let key = key();
  let cases = [
    (".napt", false, false),
    (".napt", true, true),
    (".iq", false, true),
    (".iq", true, true),
    (".wav", false, true),
    (".wav", true, false),
  ];

  for (format, encrypted, supported) in cases {
    let case = format!("{}_{}", format.trim_start_matches('.'), encrypted);
    let input = capture(format, encrypted, &case);
    let output = save_capture_file_multi(&input, &key);
    assert_eq!(output.is_ok(), supported, "{format}, encrypted={encrypted}");
    if !supported {
      continue;
    }

    let artifact = output.expect("supported capture format should be written");
    assert!(artifact.filename.ends_with(format));
    let bytes = fs::read(&artifact.path).expect("read written capture");
    match format {
      ".napt" => {
        let header = napt_header(&bytes);
        assert_eq!(header["metadata"]["format"], "napt");
        assert_eq!(header["metadata"]["format_version"], 7);
        assert_eq!(
          header["metadata"]["frame_updates"],
          serde_json::json!(input.frame_updates)
        );
        assert_eq!(header["metadata"]["encrypted"], true);
        assert_eq!(header["metadata"]["sections"]["binary"]["encrypted"], true);
      }
      ".iq" => {
        assert_eq!(&bytes[..8], b"NAPT-IQ3");
        assert_eq!(bytes[32] != 0, encrypted);
        let decoded = iq_format::decode(&bytes, encrypted.then_some(&key))
          .expect("written IQ should decode with matching key policy");
        assert_eq!(decoded.metadata.format_version, 7);
        assert_eq!(decoded.chunks[0].data, input.channels[0].iq_data);
        assert_eq!(decoded.frames, input.frame_updates);
      }
      ".wav" => {
        assert_eq!(&bytes[..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WAVE");
        let metadata_marker = bytes
          .windows(4)
          .position(|chunk| chunk == b"nAPT")
          .expect("WAV should contain nAPT metadata");
        let length_start = metadata_marker + 4;
        let metadata_start = metadata_marker + 8;
        let metadata_length = u32::from_le_bytes(
          bytes[length_start..metadata_start]
            .try_into()
            .expect("WAV chunk length"),
        ) as usize;
        let metadata_bytes =
          &bytes[metadata_start..metadata_start + metadata_length];
        let metadata_end = metadata_bytes
          .iter()
          .position(|byte| *byte == 0)
          .unwrap_or(metadata_length);
        let metadata: Value =
          serde_json::from_slice(&metadata_bytes[..metadata_end])
            .expect("valid WAV nAPT metadata");
        assert_eq!(metadata["format"], "wav");
        assert_eq!(metadata["format_version"], 3);
        assert_eq!(metadata["encrypted"], false);
        assert_eq!(
          metadata["frame_updates"],
          serde_json::json!(input.frame_updates)
        );
      }
      _ => unreachable!(),
    }
    fs::remove_file(artifact.path).expect("remove acceptance artifact");
  }
}

#[test]
fn backend_iq_v7_keeps_chunk_sample_offsets_per_channel_and_rebases_patch_bytes(
) {
  let mut input = capture(".iq", false, "multi_channel_offsets");
  input.channels.push(CaptureChannel {
    center_freq_hz: 138_000_000.0,
    sample_rate_hz: 3_200_000.0,
    requested_min_freq_hz: None,
    requested_max_freq_hz: None,
    iq_data: vec![120, 121, 122, 123],
    sample_encoding: Default::default(),
    spectrum_data: Vec::new(),
    bins_per_frame: 2,
    label: None,
  });
  input.frame_updates = vec![
    serde_json::from_value(serde_json::json!({
      "sample_offset": 0,
      "timestamp_us": 10,
      "channel": 0,
      "patch": { "center_frequency_hz": 137500000 }
    }))
    .expect("first channel patch"),
    serde_json::from_value(serde_json::json!({
      "sample_offset": 2,
      "timestamp_us": 20,
      "channel": 1,
      "patch": { "center_frequency_hz": 138000000 }
    }))
    .expect("second channel patch"),
  ];

  let artifact =
    save_capture_file_multi(&input, &key()).expect("write multichannel V7 IQ");
  let bytes = fs::read(&artifact.path).expect("read multichannel V7 IQ");
  let decoded =
    iq_format::decode(&bytes, None).expect("decode multichannel V7 IQ");

  assert_eq!(
    decoded
      .chunks
      .iter()
      .map(|chunk| chunk.sample_offset)
      .collect::<Vec<_>>(),
    vec![0, 0],
    "chunk sample offsets are relative to each channel"
  );
  let updates = decoded
    .frames
    .iter()
    .map(serde_json::to_value)
    .collect::<Result<Vec<_>, _>>()
    .expect("serialize updates");
  assert_eq!(updates[0]["sample_offset"], 0);
  assert_eq!(updates[0]["channel"], 0);
  assert_eq!(updates[1]["sample_offset"], 10);
  assert_eq!(updates[1]["channel"], 1);
}

#[test]
fn backend_iq_v7_writes_shared_cross_language_playback_fixture() {
  let fixture: Value = serde_json::from_str(include_str!(
    "../fixtures/iq-capture-v6-playback.json"
  ))
  .expect("shared playback fixture");
  let frames = fixture["frames"].as_array().expect("fixture frames");
  let mut input = capture(".iq", false, "cross_language_playback");
  input.channels[0].iq_data = frames
    .iter()
    .flat_map(|frame| frame["iq_data"].as_array().expect("frame bytes"))
    .map(|byte| byte.as_u64().expect("u8 byte") as u8)
    .collect();
  input.channels[0].bins_per_frame = 2;
  input.fft_size = 2;
  input.actual_frame_count = frames.len() as u32;
  input.frame_updates = frames
    .iter()
    .flat_map(|frame| {
      let offset = frame["sample_offset"].as_u64().expect("byte offset");
      let timestamp = frame["timestamp_us"].as_u64().expect("timestamp");
      let sequence = frame["frame_sequence"].as_u64().expect("sequence");
      let fft_size = frame["fft_size"].as_u64().expect("FFT size");
      [
        iq_format::FrameUpdate {
          sample_offset: offset,
          timestamp_us: timestamp,
          channel: Some(0),
          kind: Some("Frame".into()),
          frame_sequence: Some(sequence),
          source_id: Some("cross-language-fixture".into()),
          job_id: Some(input.job_id.clone()),
          patch: serde_json::json!({}),
        },
        iq_format::FrameUpdate {
          sample_offset: offset,
          timestamp_us: timestamp,
          channel: Some(0),
          kind: Some("PatchOptionsApplied".into()),
          frame_sequence: Some(sequence),
          source_id: Some("cross-language-fixture".into()),
          job_id: Some(input.job_id.clone()),
          patch: serde_json::json!({
            "center_frequency_hz": fixture["metadata"]["center_frequency_hz"],
            "capture_sample_rate_hz": fixture["metadata"]["capture_sample_rate_hz"],
            "fft_size": fft_size,
            "fft_window": fixture["metadata"]["fft_window"],
            "gain": fixture["metadata"]["gain"],
            "ppm": fixture["metadata"]["ppm"],
          }),
        },
      ]
    })
    .collect();

  let artifact =
    save_capture_file_multi(&input, &key()).expect("write backend V7 IQ");
  let bytes = fs::read(&artifact.path).expect("read backend V7 IQ");
  let decoded = iq_format::decode(&bytes, None).expect("decode backend V7 IQ");
  assert_eq!(decoded.metadata.format_version, 7);
  assert_eq!(decoded.chunks.len(), 1);
  assert_eq!(decoded.chunks[0].sample_offset, 0);
  assert_eq!(decoded.chunks[0].data, input.channels[0].iq_data);
  assert_eq!(decoded.frames, input.frame_updates);

  if let Some(path) = std::env::var_os("NAPT_IQ_CROSS_LANGUAGE_FIXTURE") {
    let path = std::path::PathBuf::from(path);
    if let Some(parent) = path.parent() {
      fs::create_dir_all(parent)
        .expect("create cross-language fixture directory");
    }
    fs::copy(&artifact.path, path)
      .expect("export backend V7 IQ for frontend test");
  }
  fs::remove_file(artifact.path).expect("remove backend writer artifact");
}


#[test]
fn backend_fido_files_use_stable_vault_key_and_fail_closed() {
  use n_apt_backend::authentication::fido_vault::VaultSessions;
  let vault_key = [73u8; 32];
  let unrelated_server_key = [91u8; 32];
  let mut leases = VaultSessions::default();
  leases.unlock("capture-session".into(), vault_key);
  for extension in [".iq", ".napt"] {
    let mut input = capture(extension, true, &format!("fido_stable_{}", &extension[1..]));
    input.fido_vault = true;
    input.vault_key = leases.key("capture-session");
    input.vault_key_recovery = Some(serde_json::json!({"recovery":"retained envelope"}));
    // A capture owns its snapshot; a lock must not interrupt persistence.
    leases.lock("capture-session");
    let artifact = save_capture_file_multi(&input, &unrelated_server_key).unwrap();
    let bytes = fs::read(&artifact.path).unwrap();
    if extension == ".iq" {
      assert!(iq_format::decode(&bytes, Some(&unrelated_server_key)).is_err());
      let decoded = iq_format::decode(&bytes, Some(&vault_key)).unwrap();
      assert_eq!(decoded.chunks[0].data, input.channels[0].iq_data);
    } else {
      let header = napt_header(&bytes);
      let metadata = &header["metadata"];
      let wrapped = crypto::from_base64(metadata["wrapped_dek"].as_str().unwrap()).unwrap();
      assert!(crypto::decrypt_payload_binary(&unrelated_server_key, &wrapped).is_err());
      let dek = crypto::decrypt_payload_binary(&vault_key, &wrapped).unwrap();
      let dek: [u8;32] = dek.try_into().unwrap();
      let offset = metadata["sections"]["binary"]["offset_bytes"].as_u64().unwrap() as usize;
      let length = metadata["sections"]["binary"]["length_bytes"].as_u64().unwrap() as usize;
      assert_eq!(crypto::decrypt_payload_binary_aad(&dek, &bytes[offset..offset+length], &crypto::capture_aad(&bytes,offset,length).unwrap()).unwrap(), input.channels[0].iq_data);
    }
    fs::remove_file(artifact.path).unwrap();
    input.vault_key = None;
    assert!(save_capture_file_multi(&input, &unrelated_server_key).is_err());
    input.vault_key = Some(vault_key);
    input.encrypted = false;
    assert!(save_capture_file_multi(&input, &unrelated_server_key).is_err());
    input.encrypted = true;
    input.vault_key_recovery = None;
    assert!(save_capture_file_multi(&input, &unrelated_server_key).is_err());
    leases.unlock("capture-session".into(), vault_key);
  }
}
