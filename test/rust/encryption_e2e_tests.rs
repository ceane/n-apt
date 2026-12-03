use n_apt_backend::crypto;
use n_apt_backend::sdr::processor::{CaptureChannel, CaptureResult};
use n_apt_backend::server::utils::save_capture_file_multi;
use std::ffi::OsString;
use std::fs;
use std::sync::{Mutex, MutexGuard};
use tempfile::{tempdir, TempDir};

const ENCRYPTION_FIXTURE_PASSWORD: &str = "napt-test-fixture-password-v1";

struct TestCaptureStorage {
  _lock: MutexGuard<'static, ()>,
  _root: TempDir,
  previous: [(&'static str, Option<OsString>); 3],
}

impl TestCaptureStorage {
  fn new() -> Self {
    static LOCK: Mutex<()> = Mutex::new(());
    let lock = LOCK.lock().expect("test capture storage lock");
    let root = tempdir().expect("isolated test capture storage");
    let previous = [
      (
        "N_APT_CAPTURE_STORAGE_PATH",
        std::env::var_os("N_APT_CAPTURE_STORAGE_PATH"),
      ),
      (
        "N_APT_CAPTURE_DOWNLOADS_PATH",
        std::env::var_os("N_APT_CAPTURE_DOWNLOADS_PATH"),
      ),
      (
        "N_APT_CAPTURE_BACKUP_PATH",
        std::env::var_os("N_APT_CAPTURE_BACKUP_PATH"),
      ),
    ];
    std::env::set_var(
      "N_APT_CAPTURE_STORAGE_PATH",
      root.path().join("captures"),
    );
    std::env::set_var(
      "N_APT_CAPTURE_DOWNLOADS_PATH",
      root.path().join("downloads"),
    );
    std::env::set_var("N_APT_CAPTURE_BACKUP_PATH", root.path().join("backup"));
    Self {
      _lock: lock,
      _root: root,
      previous,
    }
  }
}

impl Drop for TestCaptureStorage {
  fn drop(&mut self) {
    for (name, value) in &self.previous {
      if let Some(value) = value {
        std::env::set_var(name, value);
      } else {
        std::env::remove_var(name);
      }
    }
  }
}

fn binary_payload<'a>(
  file_bytes: &'a [u8],
  header_json: &serde_json::Value,
) -> &'a [u8] {
  let length = header_json["metadata"]["sections"]["binary"]["length_bytes"]
    .as_u64()
    .expect("binary section length missing") as usize;
  &file_bytes[4096..4096 + length]
}

fn test_vault_key() -> [u8; 32] {
  crypto::derive_key(ENCRYPTION_FIXTURE_PASSWORD)
}

#[test]
fn test_encryption_save_load_cycle() {
  let _capture_storage = TestCaptureStorage::new();
  let _dir = tempdir().unwrap();
  let vault_key = test_vault_key();

  // 1. Setup mock capture result
  let original_iq = vec![0xAAu8; 1024];
  let result = CaptureResult {
    job_id: "test_e2e".to_string(),
    channels: vec![CaptureChannel {
      center_freq_hz: 137.5e6,
      sample_rate_hz: 2.4e6,
      requested_min_freq_hz: None,
      requested_max_freq_hz: None,
      iq_data: original_iq.clone(),
      sample_encoding: Default::default(),
      spectrum_data: vec![],
      bins_per_frame: 1024,
      label: None,
    }],
    file_type: ".napt".to_string(),
    acquisition_mode: "stepwise".to_string(),
    duration_mode: "timed".to_string(),
    encrypted: true,
    fido_vault: false,
    vault_key: None,
    vault_key_recovery: None,
    fft_size: 1024,
    duration_s: 1.0,
    actual_frame_count: 1,
    fft_window: "Hanning".to_string(),
    gain: 1.0,
    ppm: 0,
    app_ppm: 0,
    use_app_ppm_correction: false,
    correction_applied: false,
    tuner_agc: false,
    rtl_agc: false,
    source_device: "Mock SDR".to_string(),
    hardware_sample_rate_hz: 2.4e6,
    overall_center_frequency_hz: 137.5e6,
    overall_capture_sample_rate_hz: 2.4e6,
    geolocation: None,
    frequency_range: None,
    ref_based_demod_baseline: None,
    capture_labels: None,
    is_mock_apt: true,
    is_ephemeral: false,
    dek: None, // Will be generated automatically
    bandwidth: None,
    bandwidth_center_frequency: None,
    frame_updates: Vec::new(),
    device_profile: None,
  };

  // 2. Save file
  let artifact =
    save_capture_file_multi(&result, &vault_key).expect("Save failed");

  // 3. Verify Checksum exists
  assert!(
    !artifact.checksum.is_empty(),
    "Checksum should be generated"
  );

  // 4. Read file back
  let file_bytes = fs::read(&artifact.path).expect("Read failed");

  // 5. Extract header and payload
  // Header is first 4096 bytes
  let header_bytes = &file_bytes[..4096];

  // 6. Parse Header
  let header_str = String::from_utf8_lossy(header_bytes);
  let header_json: serde_json::Value =
    serde_json::from_str(header_str.trim()).expect("Header parse failed");
  let payload_bytes = binary_payload(&file_bytes, &header_json);
  let wrapped_dek_b64 = header_json["metadata"]["wrapped_dek"]
    .as_str()
    .expect("wrapped_dek missing");
  let wrapped_dek_bytes =
    crypto::from_base64(wrapped_dek_b64).expect("Base64 decode failed");

  // 7. Unwrap DEK using Vault Key
  let dek_bytes =
    crypto::decrypt_payload_binary(&vault_key, &wrapped_dek_bytes)
      .expect("DEK unwrap failed");
  let mut dek = [0u8; 32];
  dek.copy_from_slice(&dek_bytes);

  // 8. Decrypt Payload using DEK
  let decrypted_payload = crypto::decrypt_payload_binary_aad(&dek, payload_bytes, &crypto::capture_aad(&file_bytes,4096,payload_bytes.len()).unwrap())
    .expect("Payload decryption failed");

  // 9. Compare with original
  assert_eq!(decrypted_payload, original_iq, "Decrypted IQ data mismatch");

  // 10. Verify Checksum manually
  use sha2::Digest;
  let mut hasher = sha2::Sha256::new();
  hasher.update(&file_bytes);
  let expected_checksum = hasher
    .finalize()
    .iter()
    .map(|b| format!("{:02x}", b))
    .collect::<String>();
  assert_eq!(
    artifact.checksum, expected_checksum,
    "Checksum verification failed"
  );
}

#[test]
fn test_derive_key_trimming() {
  let key1 = derive_key("mypassword");
  let key2 = derive_key("  mypassword  \n");
  let key3 = derive_key("\tmypassword\r\n");
  assert_eq!(
    key1, key2,
    "derive_key should be invariant to leading/trailing space/newline"
  );
  assert_eq!(
    key1, key3,
    "derive_key should be invariant to leading/trailing tab/carriage return"
  );
}

#[test]
fn password_auth_and_vault_keys_match_cross_language_golden_vectors() {
  let password = "cross-language-auth-vector";
  let auth_key = crypto::derive_auth_key(password);
  let vault_key = crypto::derive_key(password);
  assert_eq!(
    auth_key,
    [
      4, 124, 198, 182, 4, 125, 215, 4, 104, 163, 184, 219, 237, 11, 65, 161,
      163, 83, 23, 5, 220, 72, 191, 136, 254, 114, 120, 181, 246, 126, 235, 61,
    ],
    "auth PBKDF2 derivation must match the TypeScript WebCrypto vector"
  );
  assert_eq!(
    vault_key,
    [
      4, 86, 103, 243, 81, 136, 80, 195, 240, 249, 53, 42, 123, 46, 223, 145,
      9, 239, 38, 246, 229, 125, 238, 80, 214, 41, 159, 46, 185, 245, 211, 112,
    ],
    "vault PBKDF2 bytes must remain compatible with existing encrypted files"
  );
  assert_ne!(auth_key, vault_key);
  assert_eq!(
    crypto::to_base64(&crypto::compute_hmac(&auth_key, b"fixed-login-nonce")),
    "T8+gz6PFk/iguPJLGLcuFxo9QYBlaY5gS6FqkT+2Eu8=",
    "Rust login proof must match the TypeScript HMAC vector"
  );
}

#[test]
fn test_checksum_integrity_and_corruption() {
  let _capture_storage = TestCaptureStorage::new();
  let _dir = tempdir().unwrap();
  let vault_key = test_vault_key();

  let result = CaptureResult {
    job_id: "test_integrity".to_string(),
    channels: vec![CaptureChannel {
      center_freq_hz: 137.5e6,
      sample_rate_hz: 2.4e6,
      requested_min_freq_hz: None,
      requested_max_freq_hz: None,
      iq_data: vec![0xCC; 100],
      sample_encoding: Default::default(),
      spectrum_data: vec![],
      bins_per_frame: 100,
      label: None,
    }],
    file_type: ".napt".to_string(),
    acquisition_mode: "stepwise".to_string(),
    duration_mode: "timed".to_string(),
    encrypted: true,
    fido_vault: false,
    vault_key: None,
    vault_key_recovery: None,
    fft_size: 1024,
    duration_s: 1.0,
    actual_frame_count: 1,
    fft_window: "Hanning".to_string(),
    gain: 1.0,
    ppm: 0,
    app_ppm: 0,
    use_app_ppm_correction: false,
    correction_applied: false,
    tuner_agc: false,
    rtl_agc: false,
    source_device: "Mock SDR".to_string(),
    hardware_sample_rate_hz: 2.4e6,
    overall_center_frequency_hz: 137.5e6,
    overall_capture_sample_rate_hz: 2.4e6,
    geolocation: None,
    frequency_range: None,
    ref_based_demod_baseline: None,
    capture_labels: None,
    is_mock_apt: true,
    is_ephemeral: false,
    dek: None,
    bandwidth: None,
    bandwidth_center_frequency: None,
    frame_updates: Vec::new(),
    device_profile: None,
  };

  let artifact =
    save_capture_file_multi(&result, &vault_key).expect("Save failed");
  let original_checksum = artifact.checksum.clone();

  // 1. Corrupt the file (flip a bit in the encrypted payload)
  let mut file_bytes = fs::read(&artifact.path).expect("Read failed");
  let header_json: serde_json::Value =
    serde_json::from_str(String::from_utf8_lossy(&file_bytes[..4096]).trim())
      .expect("Header parse failed");
  let binary_length = header_json["metadata"]["sections"]["binary"]
    ["length_bytes"]
    .as_u64()
    .expect("binary section length missing") as usize;
  let corruption_idx = 4096 + binary_length - 1;
  file_bytes[corruption_idx] ^= 0x01;
  fs::write(&artifact.path, &file_bytes).expect("Write failed");

  // 2. Calculate new checksum
  use sha2::Digest;
  let mut hasher = sha2::Sha256::new();
  hasher.update(&file_bytes);
  let new_checksum = hasher
    .finalize()
    .iter()
    .map(|b| format!("{:02x}", b))
    .collect::<String>();

  // 3. Verify checksum changed
  assert_ne!(
    original_checksum, new_checksum,
    "Checksum should have changed after corruption"
  );

  // 4. Verify decryption fails due to corrupted payload (AES-GCM tag check)
  let header_bytes = &file_bytes[..4096];
  let header_str = String::from_utf8_lossy(header_bytes);
  let header_json: serde_json::Value =
    serde_json::from_str(header_str.trim()).unwrap();
  let payload_bytes = binary_payload(&file_bytes, &header_json);
  let wrapped_dek_b64 =
    header_json["metadata"]["wrapped_dek"].as_str().unwrap();
  let wrapped_dek_bytes = crypto::from_base64(wrapped_dek_b64).unwrap();
  let dek_bytes =
    crypto::decrypt_payload_binary(&vault_key, &wrapped_dek_bytes).unwrap();

  let mut dek = [0u8; 32];
  dek.copy_from_slice(&dek_bytes);

  let decrypt_result = crypto::decrypt_payload_binary(&dek, payload_bytes);
  assert!(
    decrypt_result.is_err(),
    "Decryption should fail after payload corruption"
  );
}

#[test]
fn test_legacy_format_decryption() {
  let _dir = tempdir().unwrap();
  let vault_key = test_vault_key();

  // 1. Manually create a legacy file (encrypted with vault key directly, no wrapped_dek)
  let original_iq = vec![0xBB; 200];
  let encrypted_payload =
    crypto::encrypt_payload_binary(&vault_key, &original_iq).unwrap();

  // Header without wrapped_dek
  let header_json = serde_json::json!({
      "metadata": {
          "job_id": "legacy_test",
          "encrypted": true
          // wrapped_dek is missing
      }
  });
  let mut header_str = header_json.to_string();
  header_str.push_str(&" ".repeat(4096 - header_str.len()));

  let mut file_bytes = header_str.into_bytes();
  file_bytes.extend_from_slice(&encrypted_payload);

  // 2. Simulate worker logic for legacy files
  let header_bytes = &file_bytes[..4096];
  let payload_bytes = &file_bytes[4096..];
  let header_json: serde_json::Value =
    serde_json::from_str(String::from_utf8_lossy(header_bytes).trim()).unwrap();

  let decrypted_iq = if let Some(wrapped_dek_b64) =
    header_json["metadata"]["wrapped_dek"].as_str()
  {
    let wrapped_dek = crypto::from_base64(wrapped_dek_b64).unwrap();
    let dek_bytes =
      crypto::decrypt_payload_binary(&vault_key, &wrapped_dek).unwrap();
    let mut dek = [0u8; 32];
    dek.copy_from_slice(&dek_bytes);
    crypto::decrypt_payload_binary(&dek, payload_bytes).unwrap()
  } else {
    // Fallback to vault key (Legacy)
    crypto::decrypt_payload_binary(&vault_key, payload_bytes).unwrap()
  };

  assert_eq!(
    decrypted_iq, original_iq,
    "Legacy decryption fallback failed"
  );
}

#[test]
fn generate_test_artifacts() {
  let _capture_storage = TestCaptureStorage::new();
  let vault_key = test_vault_key();

  let original_iq = vec![0xDE, 0xAD, 0xBE, 0xEF, 0xCA, 0xFE];
  let result = CaptureResult {
    job_id: "e2e_artifact_test".to_string(),
    channels: vec![CaptureChannel {
      center_freq_hz: 137.5e6,
      sample_rate_hz: 2.4e6,
      requested_min_freq_hz: None,
      requested_max_freq_hz: None,
      iq_data: original_iq.clone(),
      sample_encoding: Default::default(),
      spectrum_data: vec![],
      bins_per_frame: 1024,
      label: Some("Artifact Test".to_string()),
    }],
    file_type: ".napt".to_string(),
    acquisition_mode: "stepwise".to_string(),
    duration_mode: "timed".to_string(),
    encrypted: true,
    fido_vault: false,
    vault_key: None,
    vault_key_recovery: None,
    fft_size: 1024,
    duration_s: 1.0,
    actual_frame_count: 1,
    fft_window: "Hanning".to_string(),
    gain: 1.0,
    ppm: 0,
    app_ppm: 0,
    use_app_ppm_correction: false,
    correction_applied: false,
    tuner_agc: false,
    rtl_agc: false,
    source_device: "Mock SDR".to_string(),
    hardware_sample_rate_hz: 2.4e6,
    overall_center_frequency_hz: 137.5e6,
    overall_capture_sample_rate_hz: 2.4e6,
    geolocation: None,
    frequency_range: None,
    ref_based_demod_baseline: None,
    capture_labels: None,
    is_mock_apt: true,
    is_ephemeral: false,
    dek: None,
    bandwidth: None,
    bandwidth_center_frequency: None,
    frame_updates: Vec::new(),
    device_profile: None,
  };

  let artifact =
    save_capture_file_multi(&result, &vault_key).expect("Save failed");

  // Copy to a stable location for frontend tests
  let fixture_dir = std::path::Path::new("test/integration/fixtures");
  fs::create_dir_all(fixture_dir).unwrap();
  let dest_path = fixture_dir.join("encrypted_test.napt");
  fs::copy(&artifact.path, &dest_path).expect("Copy to fixtures failed");

  println!("Generated test artifact at: {:?}", dest_path);
}

use n_apt_backend::crypto::derive_key;
