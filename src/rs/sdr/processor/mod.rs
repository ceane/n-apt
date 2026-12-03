//! # SDR Processor
//!
//! Main signal processing pipeline that uses the abstract SDR interface.
//! Handles both mock and real SDR devices seamlessly.

use anyhow::Result;
use log::{info, warn};
use rustfft::num_complex::Complex;
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Instant;

use crate::server::types::ChannelSpec;
use crate::signal_port::fft::{
  CorrelationMethod, CorrelationResult, FFTProcessor, PhaseCoherenceResult,
  StitchingValidationResult,
};
use crate::stitching::SignalStitcher;

use super::{SdrDevice, SdrDeviceFactory};

fn append_capture_bytes(
  iq_data: &mut Vec<u8>,
  updates: &mut Vec<crate::server::iq_format::FrameUpdate>,
  frame_updates: impl IntoIterator<Item = crate::server::iq_format::FrameUpdate>,
  frame_bytes: &[u8],
) {
  for update in frame_updates {
    updates.push(update);
  }
  iq_data.extend_from_slice(frame_bytes);
}

fn store_last_frame_iq(
  device: &mut dyn SdrDevice,
  frame: &mut SdrFrameState,
  display_iq: Vec<u8>,
  demod_iq: Option<Vec<u8>>,
  sample_encoding: crate::signal_port::fft::types::IqSampleEncoding,
) {
  let previous_display =
    std::mem::replace(&mut frame.last_frame_raw_iq, display_iq);
  if let Some(demod_iq) = demod_iq {
    let previous_demod =
      std::mem::replace(&mut frame.last_frame_demod_iq, demod_iq);
    frame.last_frame_iq_encoding = sample_encoding;
    if !previous_demod.is_empty() {
      device.recycle_read_buffer(previous_demod);
    }
  } else {
    frame.last_frame_demod_iq.clear();
    frame.last_frame_iq_encoding = Default::default();
    if !previous_display.is_empty() {
      device.recycle_read_buffer(previous_display);
    }
  }
}

fn should_retire_device_synchronously(device_type: &str) -> bool {
  let device_type = device_type.to_ascii_lowercase();
  device_type.contains("rtl") || device_type.contains("hackrf")
}

/// Quiesce a warm device without conflating receive-only teardown with the
/// HackRF pre-Tx standby state. Reused by the source lifecycle warm pool.
pub(crate) fn stop_warm_device(device: &mut dyn SdrDevice) -> Result<()> {
  if device.device_type().to_ascii_lowercase().contains("rtl") {
    return device.cleanup();
  }
  let retry_until = Instant::now() + std::time::Duration::from_secs(2);
  loop {
    match device.enter_standby() {
      Ok(()) => return Ok(()),
      Err(error)
        if should_retire_device_synchronously(device.device_type())
          && error.to_string().contains("still stopping")
          && Instant::now() < retry_until =>
      {
        std::thread::sleep(std::time::Duration::from_millis(10));
      }
      Err(error) => return Err(error),
    }
  }
}

fn _keep_stitch_types(_result: &CorrelationResult, _method: CorrelationMethod) {
}

/// Hot per-frame state that changes on every read cycle.
#[derive(Debug)]
pub struct SdrFrameState {
  pub frame_counter: u64,
  pub avg_spectrum: Option<Vec<f32>>,
  pub avg_alpha: f32,
  pub iq_accumulator: Vec<u8>,
  pub iq_offset: usize,
  pub iq_frame: Vec<u8>,
  pub last_read_instant: Option<Instant>,
  pub pending_freq: Option<u32>,
  pub last_retune_at: Option<Instant>,
  pub retune_cooldown_until: Option<Instant>,
  pub post_retune_discard_frames: usize,
  pub last_stable_spectrum: Option<Vec<f32>>,
  pub last_stable_center_frequency: u32,
  pub published_held_spectrum: bool,
  pub last_frame_raw_iq: Vec<u8>,
  /// Exact backend samples when a source uses more than the legacy U8 format.
  pub last_frame_demod_iq: Vec<u8>,
  /// Encoding for `last_frame_demod_iq`; the display buffer remains U8.
  pub last_frame_iq_encoding: crate::signal_port::fft::types::IqSampleEncoding,
  /// Raw sibling used by the frontend WebGPU spectrum when app PPM is active.
  pub last_frame_spectrum_iq: Vec<u8>,
  pub last_frame_spectrum_ppm_correction:
    Option<crate::signal_port::fft::types::PpmSpectrumCorrection>,
  pub raw_iq_history: VecDeque<Vec<u8>>,
  pub raw_iq_history_capacity: usize,
  pub spectrum_buffer: Vec<f32>,
}

// Helper: trim a list of CaptureChannel to a subset matching ChannelSpec[]
pub fn trim_channels_by_spec(
  all: &[CaptureChannel],
  selected: &[ChannelSpec],
) -> Vec<CaptureChannel> {
  if selected.is_empty() {
    return all.to_vec();
  }
  let mut out: Vec<CaptureChannel> = Vec::new();
  for cs in selected {
    // Try to match by center frequency in Hz with a small tolerance
    let mut found = None;
    for ch in all {
      if (ch.center_freq_hz - (cs.center_freq_hz as f64)).abs() < 1000.0 {
        found = Some(ch.clone());
        break;
      }
    }
    if let Some(ch) = found {
      let mut c = ch.clone();
      c.label = cs.label.clone();
      out.push(c);
    }
  }
  out
}

/// Prefer the last real FFT over a synthetic -120 dB row during a live retune gap.
pub fn resolve_held_live_spectrum(
  fft_size: usize,
  last_stable: Option<&[f32]>,
  avg: Option<&[f32]>,
) -> Option<Vec<f32>> {
  if let Some(held) = last_stable {
    if held.len() == fft_size && !held.is_empty() {
      return Some(held.to_vec());
    }
  }
  if let Some(held) = avg {
    if held.len() == fft_size && !held.is_empty() {
      return Some(held.to_vec());
    }
  }
  None
}

#[cfg(test)]
mod patch_b_tests {
  use super::*;
  use crate::server::types::ChannelSpec;

  #[test]
  fn test_trim_channels_by_spec_basic() {
    let ch1 = CaptureChannel {
      center_freq_hz: 1_000_000.0,
      sample_rate_hz: 2_000_000.0,
      requested_min_freq_hz: None,
      requested_max_freq_hz: None,
      iq_data: vec![0u8; 4],
      sample_encoding: Default::default(),
      spectrum_data: vec![0.0f32],
      bins_per_frame: 1,
      label: None,
    };
    let ch2 = CaptureChannel {
      center_freq_hz: 1_010_000.0,
      sample_rate_hz: 2_000_000.0,
      requested_min_freq_hz: None,
      requested_max_freq_hz: None,
      iq_data: vec![1u8; 4],
      sample_encoding: Default::default(),
      spectrum_data: vec![0.0f32],
      bins_per_frame: 1,
      label: None,
    };
    let all = vec![ch1.clone(), ch2.clone()];
    let cs = ChannelSpec {
      center_freq_hz: 1_000_000,
      size_hz: 2_000_000,
      offset_bytes: None,
      iq_length_bytes: None,
      label: None,
    };
    let trimmed = trim_channels_by_spec(&all, &[cs]);
    assert_eq!(trimmed.len(), 1);
    assert_eq!(trimmed[0].center_freq_hz, ch1.center_freq_hz);
  }
}

impl SdrFrameState {
  fn new(fft_size: usize, sample_rate: u32, max_fft_size: usize) -> Self {
    let reserve = max_fft_size.max(1).saturating_mul(2);
    let raw_iq_history_capacity =
      Self::default_raw_iq_history_capacity(fft_size, sample_rate);
    Self {
      frame_counter: 0,
      avg_spectrum: None,
      avg_alpha: 0.3,
      iq_accumulator: Vec::with_capacity(reserve),
      iq_offset: 0,
      iq_frame: Vec::with_capacity(reserve),
      last_read_instant: None,
      pending_freq: None,
      last_retune_at: None,
      retune_cooldown_until: None,
      post_retune_discard_frames: 0,
      last_stable_spectrum: None,
      last_stable_center_frequency: 0,
      published_held_spectrum: false,
      last_frame_raw_iq: Vec::with_capacity(reserve),
      last_frame_demod_iq: Vec::new(),
      last_frame_iq_encoding: Default::default(),
      last_frame_spectrum_iq: Vec::with_capacity(reserve + 8),
      last_frame_spectrum_ppm_correction: None,
      raw_iq_history: VecDeque::with_capacity(raw_iq_history_capacity),
      raw_iq_history_capacity,
      spectrum_buffer: Vec::with_capacity(max_fft_size),
    }
  }

  fn default_raw_iq_history_capacity(
    fft_size: usize,
    sample_rate: u32,
  ) -> usize {
    let bytes_per_frame = fft_size.max(1).saturating_mul(2);
    let target_seconds = 20usize;
    let max_frame_rate =
      SdrProcessor::calculate_valid_frame_rate(fft_size, sample_rate).max(1)
        as usize;
    target_seconds
      .saturating_mul(max_frame_rate)
      .max(1)
      .min(12_000)
      .max(1)
      .min(usize::MAX / bytes_per_frame.max(1))
  }

  fn resize_raw_iq_history(&mut self, fft_size: usize, sample_rate: u32) {
    let desired_capacity =
      Self::default_raw_iq_history_capacity(fft_size, sample_rate);
    self.raw_iq_history_capacity = desired_capacity;

    while self.raw_iq_history.len() > desired_capacity {
      self.raw_iq_history.pop_front();
    }

    if self.raw_iq_history.capacity() < desired_capacity {
      let mut resized = VecDeque::with_capacity(desired_capacity);
      resized.extend(self.raw_iq_history.drain(..));
      self.raw_iq_history = resized;
    }
  }
}

/// One captured channel's data
#[derive(Debug, Clone)]
pub struct CaptureChannel {
  pub center_freq_hz: f64,
  pub sample_rate_hz: f64,
  pub requested_min_freq_hz: Option<f64>,
  pub requested_max_freq_hz: Option<f64>,
  pub iq_data: Vec<u8>,
  pub sample_encoding: crate::signal_port::fft::types::IqSampleEncoding,
  pub spectrum_data: Vec<f32>,
  pub bins_per_frame: u32,
  pub label: Option<String>,
}

/// Result returned from check_capture_completion
#[derive(Debug)]
pub struct CaptureResult {
  pub job_id: String,
  pub channels: Vec<CaptureChannel>,
  pub file_type: String,
  pub acquisition_mode: String,
  pub duration_mode: String,
  pub encrypted: bool,
  pub fido_vault: bool,
  pub vault_key: Option<[u8; 32]>,
  pub vault_key_recovery: Option<serde_json::Value>,
  pub fft_size: u32,
  pub duration_s: f64,
  pub actual_frame_count: u32,
  pub fft_window: String,
  pub gain: f64,
  pub ppm: i32,
  pub app_ppm: i32,
  pub use_app_ppm_correction: bool,
  pub correction_applied: bool,
  pub tuner_agc: bool,
  pub rtl_agc: bool,
  pub source_device: String,
  pub hardware_sample_rate_hz: f64,
  /// Center frequency of the overall requested capture range (not a single hop)
  pub overall_center_frequency_hz: f64,
  /// Total bandwidth of the overall requested capture range
  pub overall_capture_sample_rate_hz: f64,
  /// Geolocation data if available
  pub geolocation: Option<crate::server::types::GeolocationData>,
  /// Requested frequency range [min_hz, max_hz] from the original capture fragments
  pub frequency_range: Option<(f64, f64)>,
  /// Reference based demod baseline metadata
  pub ref_based_demod_baseline: Option<String>,
  /// User-provided stimulus labels
  pub capture_labels: Option<Vec<String>>,
  pub is_mock_apt: bool,
  pub is_ephemeral: bool,
  /// Per-file Data Encryption Key (DEK)
  pub dek: Option<[u8; 32]>,
  /// Manual bandwidth override
  pub bandwidth: Option<u64>,
  /// Center frequency of manual bandwidth override
  pub bandwidth_center_frequency: Option<u64>,
  pub frame_updates: Vec<crate::server::iq_format::FrameUpdate>,
  pub device_profile: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CaptureOptionsSnapshot {
  center_frequency_hz: u32,
  sample_rate_hz: u32,
  fft_size: usize,
  fft_window: String,
  gain_db: f64,
  ppm: i32,
  app_ppm: i32,
  use_app_ppm_correction: bool,
  correction_applied: bool,
  frame_rate_hz: u32,
}

fn changed_capture_options_patch(
  before: &CaptureOptionsSnapshot,
  after: &CaptureOptionsSnapshot,
) -> serde_json::Map<String, serde_json::Value> {
  let mut patch = serde_json::Map::new();
  if before.center_frequency_hz != after.center_frequency_hz {
    patch.insert("center_frequency_hz".into(), serde_json::json!(after.center_frequency_hz));
  }
  if before.sample_rate_hz != after.sample_rate_hz {
    patch.insert("sample_rate_hz".into(), serde_json::json!(after.sample_rate_hz));
  }
  if before.fft_size != after.fft_size {
    patch.insert("fft_size".into(), serde_json::json!(after.fft_size));
  }
  if before.fft_window != after.fft_window {
    patch.insert("fft_window".into(), serde_json::json!(after.fft_window));
  }
  if (before.gain_db - after.gain_db).abs() > 0.01 {
    patch.insert("gain".into(), serde_json::json!(after.gain_db));
  }
  if before.ppm != after.ppm {
    patch.insert("ppm".into(), serde_json::json!(after.ppm));
  }
  if before.app_ppm != after.app_ppm {
    patch.insert("app_ppm".into(), serde_json::json!(after.app_ppm));
  }
  if before.use_app_ppm_correction != after.use_app_ppm_correction {
    patch.insert(
      "use_app_ppm_correction".into(),
      serde_json::json!(after.use_app_ppm_correction),
    );
  }
  if before.correction_applied != after.correction_applied {
    patch.insert(
      "correction_applied".into(),
      serde_json::json!(after.correction_applied),
    );
  }
  if before.frame_rate_hz != after.frame_rate_hz {
    patch.insert("frame_rate_hz".into(), serde_json::json!(after.frame_rate_hz));
  }
  patch
}

impl SdrProcessor {
  fn capture_options_snapshot(&self) -> CaptureOptionsSnapshot {
    CaptureOptionsSnapshot {
      center_frequency_hz: self.device.get_center_frequency(),
      sample_rate_hz: self.device.get_sample_rate(),
      fft_size: self.fft_processor.config().fft_size,
      fft_window: self.fft_processor.config().window_type.to_string(),
      gain_db: if self.current_gain_db.is_finite() && self.current_gain_db > -100.0 {
        self.current_gain_db
      } else {
        self.capture_gain
      },
      ppm: if self.use_app_ppm_correction {
        self.current_app_ppm
      } else if self.current_ppm == i32::MIN {
        self.capture_ppm
      } else {
        self.current_ppm
      },
      app_ppm: self.current_app_ppm,
      use_app_ppm_correction: self.use_app_ppm_correction,
      correction_applied: device_type_is_rtl_sdr(self.device.device_type())
        && (self.use_app_ppm_correction || self.current_ppm != 0),
      frame_rate_hz: self.display_frame_rate,
    }
  }

  pub(crate) fn reset_capture_options_baseline(&mut self) {
    self.capture_last_frame_signature = Some(self.capture_options_snapshot());
  }

  fn note_capture_interruption(&mut self, reason: &str) {
    if self.capture_active
      && self.capture_pending_interruption.is_none()
      && self.capture_channels.iter().any(|channel| !channel.iq_data.is_empty())
    {
      self.capture_pending_interruption = Some(reason.to_string());
    }
  }
}

/// A device taken out of the processor so its native teardown can run without
/// holding the processor lock.
pub struct DetachedDevice {
  /// Generation the processor reached at detach time. Pass it back to
  /// [`SdrProcessor::attach_device`] so a stale installer is rejected.
  pub generation: u64,
  pub device: Box<dyn SdrDevice>,
}

/// Outcome of installing a device produced after a detach.
pub enum DeviceAttachOutcome {
  /// The replacement was installed and configured.
  Installed,
  /// A newer device was installed first. The handle was not taken and is
  /// returned so the caller can retire it off-lock.
  Superseded(Box<dyn SdrDevice>),
  /// The handle was installed but could not be configured.
  ConfigureFailed(anyhow::Error),
}

/// SDR processor that works with any SDR device implementation
pub struct SdrProcessor {
  /// The actual SDR device (mock or real hardware)
  device: Box<dyn SdrDevice>,
  /// Monotonic id of the installed device. Every replacement bumps it so a
  /// detach/attach pair cannot install a handle over a newer device.
  device_generation: u64,
  /// Sample rate the active device was running at when it was detached, so its
  /// replacement can preserve the rate the user was actually using.
  detached_sample_rate: Option<u32>,
  /// Whether the installed device is a detach placeholder rather than real
  /// hardware. Reads fail while set, so recovery cannot splatter the display
  /// with simulated frames.
  detached: bool,
  /// FFT processor for signal processing
  pub fft_processor: FFTProcessor,
  /// Hot per-frame state.
  pub frame: SdrFrameState,
  /// Display min/max dB
  pub display_min_db: i32,
  pub display_max_db: i32,
  /// Validated frame rate for display
  pub display_frame_rate: u32,
  pub max_frame_rate: u32,
  /// Whether training capture is active
  pub training_active: bool,
  /// Current training label
  pub training_label: Option<String>,
  /// Current training signal area
  pub training_signal_area: Option<String>,
  /// Signal stitcher for accumulating FFT frames during training
  pub training_stitcher: Option<SignalStitcher>,
  /// Accumulated training samples
  pub training_samples: Vec<crate::stitching::TrainingSample>,
  /// Whether capture is active
  pub capture_active: bool,
  /// Whether this capture uses manual stop mode (vs timed)
  pub capture_is_manual_mode: bool,
  /// Set to true when a stop command has been received for the active capture
  pub capture_manual_stop: bool,
  /// Current capture job ID
  pub capture_job_id: Option<String>,
  /// Capture start time
  pub capture_start: Option<Instant>,
  /// Capture duration in seconds
  pub capture_duration_s: f64,
  /// Capture file type
  pub capture_file_type: String,
  /// Capture acquisition mode ('stepwise' or 'interleaved')
  pub capture_acquisition_mode: String,
  /// List of fragments to capture (min_hz, max_hz)
  pub capture_fragments: Vec<(f64, f64)>,
  /// Index of the currently active capture fragment
  pub capture_current_fragment: usize,
  /// Last time the SDR hopped to a new fragment
  pub capture_last_hop: Option<Instant>,
  /// Whether capture should be encrypted
  pub capture_encrypted: bool,
  /// FIDO vault capture mode; per-capture Redis protection is not applied.
  pub capture_fido_vault: bool,
  pub capture_vault_key: Option<[u8; 32]>,
  pub capture_vault_recovery_wrapper: Option<serde_json::Value>,
  /// Whether to trigger playback after capture completion
  pub capture_playback: bool,
  /// Per-channel capture data
  pub capture_channels: Vec<CaptureChannel>,
  /// Actual frame count during capture (tracks drops)
  pub capture_actual_frames: u32,
  /// Snapshot of gain at capture start
  pub capture_gain: f64,
  /// Snapshot of PPM at capture start
  pub capture_ppm: i32,
  pub capture_app_ppm: i32,
  pub capture_use_app_ppm_correction: bool,
  pub capture_correction_applied: bool,
  /// Snapshot of FFT size at capture start
  pub capture_fft_size: usize,
  /// Snapshot of tuner AGC at capture start
  pub capture_tuner_agc: bool,
  /// Snapshot of RTL AGC at capture start
  pub capture_rtl_agc: bool,
  /// Snapshot of FFT window at capture start
  pub capture_fft_window: String,
  /// Geolocation data at capture start
  pub capture_geolocation: Option<crate::server::types::GeolocationData>,
  /// Overall center frequency of the requested capture range (Hz)
  pub capture_overall_center_hz: f64,
  /// Overall bandwidth of the requested capture range (Hz)
  pub capture_overall_span_hz: f64,
  /// Requested frequency range [min_hz, max_hz] from original fragments
  pub capture_requested_range: Option<(f64, f64)>,
  /// Metadata for reference based demod baseline
  pub capture_ref_based_demod_baseline: Option<String>,
  /// User-provided stimulus labels for the active capture
  pub capture_stimulus_labels: Option<Vec<String>>,
  /// Whether capture is ephemeral (not persisted to disk)
  pub capture_is_ephemeral: bool,
  /// Available spectrum bounds loaded from signals.yaml
  pub available_spectrum: Option<(f64, f64)>,
  /// Last read gain (dB)
  pub current_gain_db: f64,
  /// Last read PPM
  pub current_ppm: i32,
  /// App calibration currently sent to the software ingress corrector.
  pub current_app_ppm: i32,
  /// Whether RTL-SDR ingress uses software PPM correction.
  pub use_app_ppm_correction: bool,
  /// False during or after an unconfirmed correction transition.
  pub ppm_correction_ready: bool,
  /// Last applied Tuner AGC
  pub current_tuner_agc: bool,
  /// Last applied RTL AGC
  pub current_rtl_agc: bool,
  /// Last phase spectrum for phase coherence tracking
  pub last_phase_spectrum: Option<Vec<f32>>,
  /// Phase coherence history for stitching validation
  pub phase_coherence_history: Vec<PhaseCoherenceResult>,
  /// Whether to enable phase-based stitching validation
  pub enable_phase_stitching: bool,
  /// Center frequency saved before capture starts, restored after capture ends
  pub capture_pre_center_freq: Option<u32>,
  /// Requested capture bandwidth in Hz
  pub capture_bandwidth: Option<u64>,
  /// Requested capture bandwidth center frequency in Hz
  pub capture_bandwidth_center_frequency: Option<u64>,
  /// Current power scale mode for spectrum display (dB or dBm)
  pub power_scale: crate::server::types::PowerScale,
  pub capture_requested_channels: Option<Vec<ChannelSpec>>,
  pub capture_frame_updates: Vec<crate::server::iq_format::FrameUpdate>,
  capture_pending_interruption: Option<String>,
  pub(crate) capture_last_frame_signature: Option<CaptureOptionsSnapshot>,
  /// Source bound to this capture; populated from the authoritative active source at start.
  pub capture_source_id: Option<String>,
}

fn device_type_is_rtl_sdr(device_type: &str) -> bool {
  device_type == "RTL-SDR"
}

impl SdrProcessor {
  pub fn transmit_iq(&mut self, samples: Option<&[u8]>) -> Result<()> {
    self.device.transmit_iq(samples)
  }

  pub fn transmit_iq_shared(
    &mut self,
    samples: Option<Arc<Vec<u8>>>,
  ) -> Result<()> {
    self.device.transmit_iq_shared(samples)
  }

  pub fn update_transmit_iq(&mut self, samples: &[u8]) -> Result<()> {
    self.device.update_transmit_iq(samples)
  }

  pub fn update_transmit_iq_shared(
    &mut self,
    samples: Arc<Vec<u8>>,
  ) -> Result<()> {
    self.device.update_transmit_iq_shared(samples)
  }

  pub fn tx_underrun_guard_status(
    &self,
  ) -> Option<crate::sdr::TxUnderrunGuardStatus> {
    self.device.tx_underrun_guard_status()
  }

  pub fn poll_transmit_health(&mut self) -> Option<crate::sdr::TxStreamHealth> {
    self.device.poll_transmit_health()
  }

  pub fn recover_transmit(&mut self) -> Result<bool> {
    self.device.recover_transmit()
  }

  pub fn set_sample_rate(&mut self, rate: u32) -> Result<()> {
    self.device.set_sample_rate(rate)
  }
  /// Create a new SDR processor with automatic device selection
  pub fn new() -> Result<Self> {
    let device = SdrDeviceFactory::create_device()?;
    Self::with_device(device)
  }

  /// Create a new SDR processor with a specific device
  pub fn with_device(device: Box<dyn SdrDevice>) -> Result<Self> {
    let sample_rate = device.get_sample_rate();
    let _center_freq = device.get_center_frequency();

    // Load settings from config, resolving with the correct hardware kind
    let kind = if device.device_type().to_ascii_lowercase().contains("hackrf") {
      "hackrf_one"
    } else if device.device_type() == "RTL-SDR" {
      "rtl_sdr"
    } else {
      "mock_apt"
    };
    let sdr_settings = {
      let mut s = crate::server::utils::load_sdr_settings();
      s.fft = crate::server::utils::resolve_fft_config(
        kind,
        sample_rate,
        Some(s.fft.default_size),
        Some(&s),
      );
      s
    };
    let available_spectrum = crate::server::utils::load_available_spectrum()
      .map(|range| (range.min_freq, range.max_freq));

    let fft_size = sdr_settings.fft.default_size;
    let min_db = sdr_settings.display.min_db;
    let max_db = sdr_settings.display.max_db;
    let default_frame_rate = sdr_settings.fft.default_frame_rate;

    let mut fft_processor =
      FFTProcessor::new_with_defaults(fft_size, sample_rate, min_db, max_db);

    // Align initial zoom width and size to config
    let mut cfg = fft_processor.config().clone();
    cfg.zoom_width = fft_size;

    // Set initial gain properly so baseline tuner gain maps to 0dB delta
    cfg.gain = 1.0;
    cfg.ppm = 0.0;

    fft_processor.update_config(cfg);

    let processor = Self {
      device,
      fft_processor,
      frame: SdrFrameState::new(
        fft_size,
        sample_rate,
        sdr_settings.fft.max_size,
      ),
      display_min_db: min_db,
      display_max_db: max_db,
      display_frame_rate: default_frame_rate,
      max_frame_rate: sdr_settings.fft.max_frame_rate,
      training_active: false,
      training_label: None,
      training_signal_area: None,
      training_stitcher: None,
      training_samples: Vec::new(),
      capture_active: false,
      capture_is_manual_mode: false,
      capture_manual_stop: false,
      capture_job_id: None,
      capture_start: None,
      capture_duration_s: 0.0,
      capture_file_type: String::new(),
      capture_acquisition_mode: String::from("stepwise"),
      capture_fragments: Vec::new(),
      capture_current_fragment: 0,
      capture_last_hop: None,
      capture_encrypted: false,
      capture_fido_vault: false,
      capture_vault_key: None,
      capture_vault_recovery_wrapper: None,
      capture_playback: false,
      capture_channels: Vec::new(),
      capture_actual_frames: 0,
      capture_gain: 0.0,
      capture_ppm: 0,
      capture_app_ppm: 0,
      capture_use_app_ppm_correction: false,
      capture_correction_applied: false,
      capture_fft_size: fft_size,
      capture_tuner_agc: false,
      capture_rtl_agc: false,
      capture_fft_window: String::from("Hanning"),
      capture_geolocation: None,
      capture_overall_center_hz: 0.0,
      capture_overall_span_hz: 0.0,
      capture_requested_range: None,
      capture_ref_based_demod_baseline: None,
      capture_stimulus_labels: None,
      capture_is_ephemeral: false,
      available_spectrum,
      current_gain_db: -999.0, // Force first update
      current_ppm: i32::MIN,   // Force first update
      current_app_ppm: 0,
      use_app_ppm_correction: false,
      ppm_correction_ready: false,
      current_tuner_agc: false,
      current_rtl_agc: false,
      device_generation: 1,
      detached_sample_rate: None,
      detached: false,
      last_phase_spectrum: None,
      phase_coherence_history: Vec::new(),
      enable_phase_stitching: true,
      capture_pre_center_freq: None,
      capture_bandwidth: None,
      capture_bandwidth_center_frequency: None,
      power_scale: crate::server::types::PowerScale::DB, // Default to dB mode
      capture_requested_channels: None,
      capture_frame_updates: Vec::new(),
      capture_pending_interruption: None,
      capture_last_frame_signature: None,
      capture_source_id: None,
    };

    let mut processor = processor;

    // Apply initial settings from config immediately to tune the hardware
    processor.apply_settings(crate::server::types::SdrProcessorSettings {
      fft_size: Some(sdr_settings.fft.default_size),
      frame_rate: Some(sdr_settings.fft.default_frame_rate),
      sample_rate: Some(sdr_settings.sample_rate),
      gain: Some(sdr_settings.gain.tuner_gain),
      hackrf_lna_gain: sdr_settings.gain.hackrf_lna_gain,
      hackrf_vga_gain: sdr_settings.gain.hackrf_vga_gain,
      hackrf_amp_enable: sdr_settings.gain.hackrf_amp_enable,
      ppm: Some(
        if device_type_is_rtl_sdr(processor.device.device_type())
          && sdr_settings.use_app_ppm_correction
        {
          0
        } else {
          sdr_settings.ppm.round().clamp(-200.0, 200.0) as i32
        },
      ),
      app_ppm: Some(
        sdr_settings
          .app_ppm
          .unwrap_or(sdr_settings.ppm)
          .round()
          .clamp(-200.0, 200.0) as i32,
      ),
      use_app_ppm_correction: Some(sdr_settings.use_app_ppm_correction),
      tuner_agc: Some(sdr_settings.gain.tuner_agc),
      rtl_agc: Some(sdr_settings.gain.rtl_agc),
      tuner_bandwidth: sdr_settings.gain.tuner_bandwidth,
      ..Default::default()
    })?;

    processor.set_center_frequency(sdr_settings.center_frequency)?;

    // Pre-warm SIMD processors and FFT plans for all dynamic size options
    for &size in sdr_settings.fft.size_to_frame_rate.keys() {
      processor.fft_processor.warm_simd_processor_for_size(size);
      processor.fft_processor.warm_fft_plans_for_size(size);
    }

    info!(
      "SDR processor created and synchronized with device: {}",
      processor.device.device_type()
    );
    Ok(processor)
  }

  /// Force mock APT mode
  pub fn new_mock_apt() -> Result<Self> {
    let device = SdrDeviceFactory::create_mock_device();
    Self::with_device(device)
  }

  /// Force RTL-SDR mode (will error if no device available)
  pub fn new_rtlsdr() -> Result<Self> {
    let device = SdrDeviceFactory::create_rtlsdr_device()?;
    Self::with_device(device)
  }

  /// Initialize the SDR processor and device
  pub fn initialize(&mut self) -> Result<()> {
    self.device.initialize()?;
    info!(
      "SDR processor initialized with {}",
      self.device.device_type()
    );
    Ok(())
  }

  /// Swap out the fundamental SDR device during execution (e.g. mock -> real)
  pub fn swap_device_keep_warm(
    &mut self,
    device: Box<dyn SdrDevice>,
  ) -> Result<Box<dyn SdrDevice>> {
    self.swap_device_keep_warm_with_sample_rate(device, None)
  }

  /// Swap devices while honoring a frontend-selected Whole Channel rate.
  ///
  /// Without an explicit rate, retain a configured incoming device's rate.
  /// A new device below the receive floor falls back to the outgoing rate.
  pub fn swap_device_keep_warm_with_sample_rate(
    &mut self,
    mut device: Box<dyn SdrDevice>,
    requested_sample_rate: Option<u32>,
  ) -> Result<Box<dyn SdrDevice>> {
    // A warm device may still have RX transfers in flight. Device settings
    // such as gain, AGC, PPM, and center frequency must be applied while RX is
    // stopped; librtlsdr rejects those calls during rtlsdr_read_async and the
    // same ordering is unsafe for HackRF RX. Restart the replacement only
    // after its configuration has been applied below.
    // `is_rx_active()` is false while an RTL reader's cancellation is still
    // unwinding, so always use the standby handshake for a warm replacement.
    // The bounded retry lets the old async reader finish before settings or a
    // new reader touch the same USB handle.
    stop_warm_device(device.as_mut())?;
    // Keep the incoming device's configured rate when it has one. Otherwise
    // carry over the live rate instead of resetting to the YAML default.
    let live_sample_rate = self.device.get_sample_rate();
    let incoming_sample_rate = device.get_sample_rate();
    let previous_device = std::mem::replace(&mut self.device, device);
    self.device_generation += 1;
    self.detached = false;
    let previous_gain_db = self.current_gain_db;
    let previous_ppm = self.current_ppm;
    let previous_app_ppm = self.current_app_ppm;
    let previous_app_mode = self.use_app_ppm_correction;
    let previous_ppm_ready = self.ppm_correction_ready;
    let previous_tuner_agc = self.current_tuner_agc;
    let previous_rtl_agc = self.current_rtl_agc;

    // Reset tracked state to force re-application to new hardware
    self.current_gain_db = -1.0;
    self.current_ppm = i32::MIN;
    self.ppm_correction_ready = false;

    // Push current config to the new hardware
    let settings = crate::server::utils::load_sdr_settings();
    let receive_floor = settings.min_receive_sample_rate.unwrap_or(3_200_000);
    let fallback_sample_rate = if incoming_sample_rate >= receive_floor {
      incoming_sample_rate
    } else if live_sample_rate > 0 {
      live_sample_rate
    } else {
      settings.sample_rate
    };
    let swap_result = (|| -> Result<()> {
      self.apply_settings(crate::server::types::SdrProcessorSettings {
        sample_rate: Some(
          requested_sample_rate.unwrap_or(fallback_sample_rate),
        ),
        gain: Some(settings.gain.tuner_gain),
        ppm: Some(settings.ppm.round().clamp(-200.0, 200.0) as i32),
        app_ppm: Some(
          settings
            .app_ppm
            .unwrap_or(settings.ppm)
            .round()
            .clamp(-200.0, 200.0) as i32,
        ),
        use_app_ppm_correction: Some(settings.use_app_ppm_correction),
        tuner_agc: Some(settings.gain.tuner_agc),
        rtl_agc: Some(settings.gain.rtl_agc),
        tuner_bandwidth: settings.gain.tuner_bandwidth,
        ..Default::default()
      })?;
      self.set_center_frequency(settings.center_frequency)?;

      self.device.initialize()?;

      info!(
        "SDR processor swapped and synchronized to {}",
        self.device.device_type()
      );

      self.frame.retune_cooldown_until =
        if self.device.device_type().contains("Mock") {
          None
        } else {
          Some(
            std::time::Instant::now() + std::time::Duration::from_millis(500),
          )
        };
      self.frame.post_retune_discard_frames =
        self.post_retune_discard_frame_count();
      self.flush_read_queue();
      Ok(())
    })();

    if let Err(error) = swap_result {
      // A failed source must not take down the source that was already
      // streaming. The replacement may have claimed USB or started a reader
      // before configuration failed, so clean it up while it is still owned,
      // then restore the original device and its processor bookkeeping.
      let mut failed_device =
        std::mem::replace(&mut self.device, previous_device);
      if let Err(cleanup_error) = failed_device.cleanup() {
        warn!(
          "Failed to clean up replacement SDR after transactional swap failure: {}",
          cleanup_error
        );
      }
      self.current_gain_db = previous_gain_db;
      self.current_ppm = previous_ppm;
      self.current_app_ppm = previous_app_ppm;
      self.use_app_ppm_correction = previous_app_mode;
      self.ppm_correction_ready = previous_ppm_ready;
      self.current_tuner_agc = previous_tuner_agc;
      self.current_rtl_agc = previous_rtl_agc;
      return Err(error);
    }

    self.note_capture_interruption("device-reclaimed");

    // Do not synchronously stop the previous receiver here. In particular,
    // hackrf_stop_rx can block in firmware and prevent the caller from ever
    // publishing the newly active source. The caller owns the returned handle
    // in its warm pool; keeping its bounded reader alive is intentional, and
    // this processor flushes that device's queued samples when it is selected
    // again.
    Ok(previous_device)
  }

  /// Swap devices and release the previous handle.
  pub fn swap_device(&mut self, device: Box<dyn SdrDevice>) -> Result<()> {
    // A recovery swap must preserve the rate the user was actually using.
    // Reloading signals.yaml here reverts a Whole Channel session to the
    // configured floor before the replacement device can produce a frame.
    let runtime_sample_rate = self.device.get_sample_rate();

    // USB SDRs must prove that their current reader has stopped before the
    // processor is replaced. Keep the old device in `self.device` while
    // waiting; replacing it first would drop a still-active libusb handle if
    // standby ultimately failed, which can abort inside libusb's mutex code.
    let retire_synchronously =
      should_retire_device_synchronously(self.device.device_type());
    if retire_synchronously {
      let deadline =
        std::time::Instant::now() + std::time::Duration::from_secs(2);
      loop {
        match stop_warm_device(self.device.as_mut()) {
          Ok(()) => break,
          Err(e) if std::time::Instant::now() < deadline => {
            log::debug!(
              "USB SDR is still stopping before swap; retrying standby: {}",
              e
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
          }
          Err(e) => {
            return Err(anyhow::anyhow!(
              "USB SDR did not finish stopping before swap: {}",
              e
            ));
          }
        }
      }
    }

    let mut previous_device = std::mem::replace(&mut self.device, device);
    self.device_generation += 1;
    self.detached = false;
    self.note_capture_interruption("device-reclaimed");

    // Reset tracked state to force re-application to new hardware
    self.current_gain_db = -1.0;
    self.current_ppm = i32::MIN;
    self.ppm_correction_ready = false;

    // USB SDRs own live libusb transfers until their RX paths have returned.
    // Retire them synchronously so a fast unplug/replug cannot open the
    // replacement while the old interface is still claimed. Other device
    // implementations retain the historical background retirement.
    if retire_synchronously {
      drop(previous_device);
    } else {
      // Perform standby and cleanup of the old device in a background thread
      std::thread::spawn(move || {
        if let Err(e) = previous_device.enter_standby() {
          log::warn!("Error placing swapped device into standby: {}", e);
        }
        // previous_device is dropped here at the end of the thread, releasing USB
      });
    }

    // Briefly yield in the main thread to allow the background thread to release USB.
    // If the device hangs, we won't block the swap (>500ms), but for normal cases
    // this 150ms is more than enough for libusb/FFI to free the interface.
    std::thread::sleep(std::time::Duration::from_millis(150));

    self.apply_runtime_config(runtime_sample_rate)
  }

  /// Take the active device out of the processor so its native teardown can run
  /// without holding the processor lock.
  ///
  /// A mock placeholder keeps the slot readable, so frame production, health
  /// polling, and hotplug reconciliation keep running while the old handle is
  /// retired. The placeholder is inert — [`SdrProcessor::read_and_process_frame`]
  /// fails until a replacement is installed — so recovery cannot splatter the
  /// display with simulated frames. Retiring a wedged USB handle can block for
  /// an unbounded time, so callers are expected to run the teardown somewhere
  /// they are willing to abandon; this method itself never blocks.
  pub fn detach_device(&mut self) -> DetachedDevice {
    self.note_capture_interruption("device-reclaimed");
    let runtime_sample_rate = self.device.get_sample_rate();
    let device = std::mem::replace(
      &mut self.device,
      SdrDeviceFactory::create_mock_device(),
    );
    self.device_generation += 1;
    self.detached_sample_rate = Some(runtime_sample_rate);
    self.detached = true;
    DetachedDevice {
      generation: self.device_generation,
      device,
    }
  }

  /// Install a device produced after [`SdrProcessor::detach_device`].
  ///
  /// Rejects the handle when a newer device has been installed in the meantime,
  /// so a late installer cannot clobber a fresher one.
  pub fn attach_device(
    &mut self,
    device: Box<dyn SdrDevice>,
    expected_generation: u64,
  ) -> DeviceAttachOutcome {
    if self.device_generation != expected_generation {
      return DeviceAttachOutcome::Superseded(device);
    }

    let runtime_sample_rate = self
      .detached_sample_rate
      .take()
      .unwrap_or_else(|| device.get_sample_rate());

    // The placeholder left by `detach_device` is a mock, so dropping it
    // releases no USB resources.
    drop(std::mem::replace(&mut self.device, device));
    self.device_generation += 1;
    self.detached = false;

    // Reset tracked state to force re-application to the new hardware
    self.current_gain_db = -1.0;
    self.current_ppm = i32::MIN;
    self.ppm_correction_ready = false;

    match self.apply_runtime_config(runtime_sample_rate) {
      Ok(()) => DeviceAttachOutcome::Installed,
      Err(error) => DeviceAttachOutcome::ConfigureFailed(error),
    }
  }

  /// Initialize the installed device and push the configuration the user was
  /// actually running onto it.
  fn apply_runtime_config(&mut self, runtime_sample_rate: u32) -> Result<()> {
    // Initialize the new device now that the old interface is released
    self.device.initialize()?;

    // Push current config to the new hardware
    let settings = crate::server::utils::load_sdr_settings();
    self.apply_settings(crate::server::types::SdrProcessorSettings {
      sample_rate: Some(if runtime_sample_rate > 0 {
        runtime_sample_rate
      } else {
        settings.sample_rate
      }),
      gain: Some(settings.gain.tuner_gain),
      ppm: Some(settings.ppm.round().clamp(-200.0, 200.0) as i32),
      app_ppm: Some(
        settings.app_ppm.unwrap_or(settings.ppm).round().clamp(-200.0, 200.0)
          as i32,
      ),
      use_app_ppm_correction: Some(settings.use_app_ppm_correction),
      tuner_agc: Some(settings.gain.tuner_agc),
      rtl_agc: Some(settings.gain.rtl_agc),
      tuner_bandwidth: settings.gain.tuner_bandwidth,
      ..Default::default()
    })?;
    self.set_center_frequency(settings.center_frequency)?;

    info!(
      "SDR processor swapped and synchronized to {}",
      self.device.device_type()
    );

    self.frame.retune_cooldown_until =
      if self.device.device_type().contains("Mock") {
        None
      } else {
        Some(std::time::Instant::now() + std::time::Duration::from_millis(500))
      };
    self.frame.post_retune_discard_frames =
      self.post_retune_discard_frame_count();
    self.flush_read_queue();

    Ok(())
  }

  /// Check if the current device is a mock device
  pub fn is_mock(&self) -> bool {
    self.device.device_type().contains("Mock")
  }

  /// Start or stop retaining a contiguous IQ stream for audio consumers.
  pub fn set_audio_iq_tap_enabled(&mut self, enabled: bool) {
    self.device.set_audio_iq_tap_enabled(enabled);
  }

  /// Take the contiguous IQ retained since the last call. Returns `None` when
  /// the tap is inactive or nothing new arrived.
  pub fn take_audio_iq(
    &mut self,
  ) -> Option<crate::sdr::audio_iq_tap::AudioIqBlock> {
    if self.detached {
      // Simulated audio would be demodulated as if it were the real signal.
      return None;
    }
    self.device.take_audio_iq()
  }

  /// Check if the underlying device is still healthy
  pub fn is_healthy(&self) -> bool {
    self.device.is_healthy()
  }

  /// Get detailed device info from the underlying hardware
  pub fn get_device_info(&self) -> String {
    self.device.get_device_info()
  }

  /// Get the last backend/device error if any.
  pub fn get_error(&self) -> Option<String> {
    self.device.get_error()
  }

  /// Get the device's USB serial number.
  pub fn get_serial_number(&self) -> String {
    self.device.get_serial_number()
  }

  /// Get the device's USB manufacturer string.
  pub fn get_manufacturer(&self) -> String {
    self.device.get_manufacturer()
  }

  /// Get the device's USB product string.
  pub fn get_product(&self) -> String {
    self.device.get_product()
  }

  /// Check if the device is ready for reading
  pub fn is_ready(&self) -> bool {
    self.device.is_ready()
      && (!device_type_is_rtl_sdr(self.device.device_type())
        || self.ppm_correction_ready)
  }

  /// Whether the underlying device currently has an active Rx reader.
  pub fn is_rx_active(&self) -> bool {
    self.device.is_rx_active()
  }

  /// Read and process one frame from the device
  pub fn read_and_process_frame(&mut self) -> Result<Vec<f32>> {
    self.read_and_process_frame_with_noise(false)
  }

  /// Read and process one frame from the device, optionally forcing noise.
  pub fn read_and_process_frame_with_noise(
    &mut self,
    force_noise: bool,
  ) -> Result<Vec<f32>> {
    self.read_and_process_frame_with_noise_and_iq_size(force_noise, None, true)
  }

  /// Acquire display IQ without computing a spectrum the browser will replace.
  /// Capture still computes and retains its own spectrum and metadata.
  pub fn read_iq_frame_with_noise(
    &mut self,
    force_noise: bool,
  ) -> Result<Vec<f32>> {
    self.read_and_process_frame_with_noise_and_iq_size(force_noise, None, false)
  }

  /// Read and process one live frame, optionally reading a larger raw IQ block
  /// than the FFT consumes. Streaming audio no longer needs this: it reads from
  /// the device's audio tap, which retains samples across frame boundaries.
  fn read_and_process_frame_with_noise_and_iq_size(
    &mut self,
    force_noise: bool,
    requested_iq_samples: Option<usize>,
    compute_spectrum: bool,
  ) -> Result<Vec<f32>> {
    // A detached device has no samples to give. This must precede the noise
    // fallbacks below: those return synthesized frames, which would splatter
    // the display with mock spectrum while real hardware is being reopened.
    if self.detached {
      return Err(anyhow::anyhow!("SDR device is detached for recovery"));
    }

    let fft_size = self.fft_processor.config().fft_size;
    let sample_rate = self.get_sample_rate();

    if force_noise || sample_rate == 0 {
      let noise =
        Self::synthesize_noise_frame(fft_size, self.frame.frame_counter);
      self.frame.last_frame_raw_iq.clear();
      self.frame.last_frame_demod_iq.clear();
      self.frame.last_frame_iq_encoding = Default::default();
      self.frame.last_frame_spectrum_iq.clear();
      self.frame.last_frame_spectrum_ppm_correction = None;
      self.frame.last_stable_spectrum = Some(noise.clone());
      return Ok(noise);
    }

    if let Some(freq) = self.frame.pending_freq {
      self.frame.pending_freq = None;

      if freq != self.get_center_frequency() {
        if let Err(e) = self.set_center_frequency_live(freq) {
          warn!("Failed to apply pending frequency: {}", e);
        }
      }
    }

    if let Some((min_freq, max_freq)) = self.available_spectrum {
      let center_freq = self.get_center_frequency() as f64;
      if center_freq < min_freq || center_freq > max_freq {
        let noise =
          Self::synthesize_noise_frame(fft_size, self.frame.frame_counter);
        self.frame.last_frame_raw_iq.clear();
        self.frame.last_frame_demod_iq.clear();
        self.frame.last_frame_iq_encoding = Default::default();
        self.frame.last_frame_spectrum_iq.clear();
        self.frame.last_frame_spectrum_ppm_correction = None;
        self.frame.last_stable_spectrum = Some(noise.clone());
        return Ok(noise);
      }
    }

    // If we're in a retune cooldown window, avoid touching the device after
    // queued retunes have been applied. A new pending tune must never wait
    // behind old cooldown data.
    if let Some(until) = self.frame.retune_cooldown_until {
      if Instant::now() < until {
        return Ok(self.publish_held_live_spectrum(fft_size));
      }
      self.frame.retune_cooldown_until = None;
    }

    // 0. Handle capture fragment hopping
    if self.capture_active && self.capture_fragments.len() > 1 {
      let elapsed = self
        .capture_start
        .map(|s| s.elapsed().as_secs_f64())
        .unwrap_or(0.0);

      let expected_segment = if self.capture_acquisition_mode == "interleaved" {
        let num_segments = self.capture_fragments.len();
        let slice_duration = 1.0 / 63.0;
        let current_slice = (elapsed / slice_duration) as usize;
        current_slice % num_segments
      } else if self.capture_acquisition_mode == "whole_sample" {
        0
      } else {
        let time_per_segment =
          self.capture_duration_s / (self.capture_fragments.len() as f64);
        ((elapsed / time_per_segment) as usize)
          .min(self.capture_fragments.len() - 1)
      };

      if expected_segment != self.capture_current_fragment {
        self.capture_current_fragment = expected_segment;
        let &(min_freq, _max_freq) = &self.capture_fragments[expected_segment];

        let new_center_freq = ((min_freq) + (sample_rate as f64 / 2.0)) as u32;
        let mut retuned = false;
        if new_center_freq != self.get_center_frequency() {
          match self.set_center_frequency(new_center_freq) {
            Ok(()) => retuned = true,
            Err(e) => warn!("Failed to hop capture frequency: {}", e),
          }
        }
        self.capture_last_hop = Some(Instant::now());
        if retuned {
          self.frame.post_retune_discard_frames =
            self.post_retune_discard_frame_count();
        }
      }
    }

    // 1. Read one fresh block directly from the async layer. Capture paths
    // keep the historical FFT-sized block; live streaming may request a
    // larger block so the raw IQ covers one complete display-frame interval.
    let read_size = if self.capture_active {
      fft_size
    } else {
      requested_iq_samples.unwrap_or(fft_size).max(fft_size)
    };
    let mut samples = {
      let _read_span = crate::performance::ProfilingSpan::start(
        crate::performance::pipeline_metrics(),
        crate::performance::Stage::DeviceRead,
      );
      self.device.read_samples(read_size)?
    };

    if samples.data.is_empty() {
      return Ok(self.publish_held_live_spectrum(fft_size));
    }

    while self.frame.post_retune_discard_frames > 0 {
      self.frame.post_retune_discard_frames -= 1;

      let next_samples = {
        let _read_span = crate::performance::ProfilingSpan::start(
          crate::performance::pipeline_metrics(),
          crate::performance::Stage::DeviceRead,
        );
        self.device.read_samples(read_size)?
      };
      if next_samples.data.is_empty() {
        return Ok(self.publish_held_live_spectrum(fft_size));
      }

      samples = next_samples;
    }

    samples.sample_rate = sample_rate;
    if samples.sample_encoding != self.device.iq_sample_encoding() {
      anyhow::bail!(
        "SDR backend returned samples that do not match its advertised IQ encoding"
      );
    }
    let spectrum_iq_data = samples.spectrum_iq_data.take();
    let spectrum_ppm_correction = samples.spectrum_ppm_correction.take();
    let sample_encoding = samples.sample_encoding.clone();
    let has_high_precision_iq =
      sample_encoding != crate::signal_port::fft::types::IqSampleEncoding::default();
    let mut display_iq = if has_high_precision_iq {
      Some(sample_encoding.to_display_u8(&samples.data)?)
    } else {
      None
    };

    if !compute_spectrum && !self.capture_active {
      let display_iq = display_iq
        .take()
        .unwrap_or_else(|| std::mem::take(&mut samples.data));
      let demod_iq = has_high_precision_iq.then(|| std::mem::take(&mut samples.data));
      store_last_frame_iq(
        self.device.as_mut(),
        &mut self.frame,
        display_iq,
        demod_iq,
        sample_encoding,
      );
      self.frame.last_stable_center_frequency = self.get_center_frequency();
      self.frame.published_held_spectrum = false;
      return Ok(Vec::new());
    }

    // Process the samples through FFT, keeping the hot live path allocation-free.
    {
      let _fft_span = crate::performance::ProfilingSpan::start(
        crate::performance::pipeline_metrics(),
        crate::performance::Stage::FftDsp,
      );
      self.fft_processor
        .process_samples_power(&samples, &mut self.frame.spectrum_buffer)?;
    }
    let capture_signature = self
      .capture_active
      .then(|| self.capture_options_snapshot());
    let spectrum = &mut self.frame.spectrum_buffer;

    // DC spike suppression (skip for mock devices as they don't have hardware DC offset)
    let len = spectrum.len();
    if len > 6 && !self.device.device_type().contains("Mock") {
      let center = len / 2;
      let left = spectrum[center - 3];
      let right = spectrum[center + 3];
      for i in 0..5 {
        let t = (i + 1) as f32 / 6.0;
        spectrum[center - 2 + i] = left * (1.0 - t) + right * t;
      }
    }

    // Frame averaging (exponential moving average)
    let alpha = self.frame.avg_alpha;
    if let Some(ref mut avg) = self.frame.avg_spectrum {
      if avg.len() == spectrum.len() {
        for (i, val) in spectrum.iter().enumerate() {
          avg[i] = alpha * val + (1.0 - alpha) * avg[i];
        }
      } else {
        *avg = spectrum.clone();
      }
    } else {
      self.frame.avg_spectrum = Some(spectrum.clone());
    }
    // Borrow the averaged spectrum for output (avoids extra clone)
    let final_spectrum = self
      .frame
      .avg_spectrum
      .as_ref()
      .cloned()
      .unwrap_or_else(|| spectrum.clone());

    if self.capture_active {
      let metrics = crate::performance::pipeline_metrics();
      let _capture_span = crate::performance::ProfilingSpan::start(
        metrics,
        crate::performance::Stage::CaptureQueue,
      );
      let ch_idx = self.capture_current_fragment;
      if ch_idx < self.capture_channels.len() {
        if self.capture_channels[ch_idx].sample_encoding != sample_encoding {
          anyhow::bail!(
            "IQ encoding changed during capture; stop and restart the capture"
          );
        }
        let signature = capture_signature
          .as_ref()
          .expect("active capture has an options snapshot")
          .clone();
        if self.capture_channels[ch_idx].bins_per_frame == 0 {
          self.capture_channels[ch_idx].bins_per_frame = signature.fft_size as u32;
        }
        let patch = self
          .capture_last_frame_signature
          .as_ref()
          .map(|previous| changed_capture_options_patch(previous, &signature))
          .unwrap_or_default();
        let byte_offset = self.capture_channels[ch_idx].iq_data.len() as u64;
        let timestamp_us = self
          .capture_start
          .map(|start| start.elapsed().as_micros() as u64)
          .unwrap_or(0);
        let frame_sequence = self.capture_actual_frames as u64;
        let mut frame_updates = Vec::with_capacity(3);
        frame_updates.push(crate::server::iq_format::FrameUpdate {
          sample_offset: byte_offset,
          timestamp_us,
          channel: Some(ch_idx as u32),
          kind: Some("Frame".into()),
          frame_sequence: Some(frame_sequence),
          source_id: self.capture_source_id.clone(),
          job_id: self.capture_job_id.clone(),
          patch: serde_json::json!({}),
        });
        if let Some(reason) = self.capture_pending_interruption.take() {
          frame_updates.push(crate::server::iq_format::FrameUpdate {
            sample_offset: byte_offset,
            timestamp_us,
            channel: Some(ch_idx as u32),
            kind: Some("StreamInterrupted".into()),
            frame_sequence: Some(frame_sequence),
            source_id: self.capture_source_id.clone(),
            job_id: self.capture_job_id.clone(),
            patch: serde_json::json!({ "code": 1, "reason": reason }),
          });
        }
        if !patch.is_empty() {
          frame_updates.push(crate::server::iq_format::FrameUpdate {
            sample_offset: byte_offset,
            timestamp_us,
            channel: Some(ch_idx as u32),
            kind: Some("PatchOptionsApplied".into()),
            frame_sequence: Some(frame_sequence),
            source_id: self.capture_source_id.clone(),
            job_id: self.capture_job_id.clone(),
            patch: serde_json::Value::Object(patch),
          });
        }
        append_capture_bytes(
          &mut self.capture_channels[ch_idx].iq_data,
          &mut self.capture_frame_updates,
          frame_updates,
          &samples.data,
        );
        self.capture_last_frame_signature = Some(signature);
        self.capture_channels[ch_idx]
          .spectrum_data
          .extend_from_slice(spectrum);
        metrics.increment(crate::performance::CounterKind::Copies, 2);
        metrics.increment(
          crate::performance::CounterKind::CopiedBytes,
          (samples.data.len() + std::mem::size_of_val(spectrum)) as u64,
        );
      }
      self.capture_actual_frames += 1;
    }

    let display_iq = display_iq
      .take()
      .unwrap_or_else(|| std::mem::take(&mut samples.data));
    let demod_iq = has_high_precision_iq.then(|| std::mem::take(&mut samples.data));
    store_last_frame_iq(
      self.device.as_mut(),
      &mut self.frame,
      display_iq,
      demod_iq,
      sample_encoding,
    );
    self.frame.last_frame_spectrum_iq = spectrum_iq_data.unwrap_or_default();
    self.frame.last_frame_spectrum_ppm_correction =
      if self.frame.last_frame_spectrum_iq.is_empty() {
        None
      } else {
        spectrum_ppm_correction
      };
    self.frame.last_stable_spectrum = Some(final_spectrum.clone());
    self.frame.last_stable_center_frequency = self.get_center_frequency();
    self.frame.published_held_spectrum = false;

    Ok(final_spectrum)
  }

  /// Keep the last real FFT on screen while USB/RX is empty after a live
  /// retune. Synthesizing a -120 dB row is what painted the leading-edge gap.
  fn publish_held_live_spectrum(&mut self, fft_size: usize) -> Vec<f32> {
    if let Some(held) = resolve_held_live_spectrum(
      fft_size,
      self.frame.last_stable_spectrum.as_deref(),
      self.frame.avg_spectrum.as_deref(),
    ) {
      self.frame.published_held_spectrum = true;
      return held;
    }
    // IQ-only acquisition deliberately has no CPU spectrum to cache. Its last
    // IQ block still owns the old tune axis during a reader gap.
    self.frame.published_held_spectrum =
      !self.frame.last_frame_raw_iq.is_empty();
    vec![-120.0; fft_size]
  }

  pub fn displayed_center_frequency(&self) -> u32 {
    if self.frame.published_held_spectrum
      && self.frame.last_stable_center_frequency > 0
    {
      self.frame.last_stable_center_frequency
    } else {
      self.get_center_frequency()
    }
  }

  fn synthesize_noise_frame(fft_size: usize, frame_counter: u64) -> Vec<f32> {
    let base_noise = -112.0f32;
    let span = 8.0f32;
    (0..fft_size)
      .map(|idx| {
        let phase = (idx as f32 * 0.11) + (frame_counter as f32 * 0.017);
        base_noise + phase.sin() * span + (phase * 0.37).cos() * (span * 0.35)
      })
      .collect()
  }

  /// Apply settings to both the device and FFT processor
  pub fn apply_settings(
    &mut self,
    settings: crate::server::types::SdrProcessorSettings,
  ) -> Result<()> {
    let mut config = self.fft_processor.config().clone();
    let mut config_changed = false;

    let fft_size = settings.fft_size;
    let fft_window = settings.fft_window;
    let frame_rate = settings.frame_rate;
    if let Some(max_rate) = settings.max_frame_rate {
      self.max_frame_rate = max_rate.max(1);
      self.display_frame_rate =
        self.display_frame_rate.min(self.max_frame_rate);
    }
    let sample_rate = settings.sample_rate;
    let gain = settings.gain;
    let hackrf_lna_gain = settings.hackrf_lna_gain;
    let hackrf_vga_gain = settings.hackrf_vga_gain;
    let hackrf_amp_enable = settings.hackrf_amp_enable;
    let ppm = settings.ppm;
    let app_ppm = settings.app_ppm;
    let use_app_ppm_correction = settings.use_app_ppm_correction;
    let tuner_agc = settings.tuner_agc;
    let rtl_agc = settings.rtl_agc;
    let is_hackrf = self.device.device_type() == "hackrf_one";
    let is_rtl_sdr = device_type_is_rtl_sdr(self.device.device_type());

    // Always ensure the FFT processor sample rate matches the device
    let mut device_sample_rate = self.device.get_sample_rate();
    if config.sample_rate != device_sample_rate {
      config.sample_rate = device_sample_rate;
      if let Some(ref mut simd) = self.fft_processor.simd_processor_mut() {
        let _: () = simd.set_sample_rate(device_sample_rate);
      }
      config_changed = true;
      info!(
        "Updated FFT processor sample rate to {} Hz",
        device_sample_rate
      );
    }

    // Sample rate (Hardware)
    if let Some(rate) = sample_rate {
      let max_rate = self.device.get_max_sample_rate().max(1);
      let min_rate = 1;
      let clamped_rate = rate.clamp(min_rate, max_rate);
      if clamped_rate != rate {
        warn!(
          "Requested sample rate {} Hz out of bounds [{}, {}], clamping to {}",
          rate, min_rate, max_rate, clamped_rate
        );
      }
      if self.device.get_sample_rate() != clamped_rate {
        self.device.set_sample_rate(clamped_rate)?;
        config.sample_rate = clamped_rate;
        device_sample_rate = clamped_rate;
        if let Some(ref mut simd) = self.fft_processor.simd_processor_mut() {
          let _: () = simd.set_sample_rate(clamped_rate);
        }
        config_changed = true;
        info!("Sample rate set to {} Hz", clamped_rate);
      }
    }

    // FFT size
    if let Some(size) = fft_size {
      if size > 0 && (size & (size - 1)) == 0 {
        if config.fft_size != size {
          info!("Updating FFT size to {}", size);
          config.fft_size = size;
          config.zoom_width = size;
          self.display_frame_rate =
            Self::calculate_valid_frame_rate(size, device_sample_rate);
          self.frame.resize_raw_iq_history(size, device_sample_rate);

          // Pre-reserve large contiguous blocks for raw IQ processing.
          // This is critical on macOS to prevent aggressive memory compression/optimization
          // from triggering page faults during high-speed DSP cycles.
          let reserve_samples = size.saturating_mul(2); // I+Q
          self.frame.iq_accumulator.reserve_exact(reserve_samples);
          self.frame.iq_frame.reserve_exact(reserve_samples);
          self.frame.last_frame_raw_iq.reserve_exact(reserve_samples);
          self.frame.spectrum_buffer.reserve_exact(size);

          config_changed = true;
        }
      } else {
        warn!("Invalid FFT size {} (must be power of 2), ignoring", size);
      }
    }

    // FFT window
    if let Some(ref window_name) = fft_window {
      let window_type = match window_name.to_lowercase().as_str() {
        "rectangular" | "none" => {
          crate::signal_port::fft::WindowType::Rectangular
        }
        "hanning" | "hann" => crate::signal_port::fft::WindowType::Hanning,
        "hamming" => crate::signal_port::fft::WindowType::Hamming,
        "blackman" => crate::signal_port::fft::WindowType::Blackman,
        "nuttall" => crate::signal_port::fft::WindowType::Nuttall,
        _ => {
          warn!("Unknown window type '{}', using Rectangular", window_name);
          crate::signal_port::fft::WindowType::Rectangular
        }
      };
      if config.window_type != window_type {
        config.window_type = window_type;
        config_changed = true;
        info!("FFT window changed to {:?}", window_type);
      }
    }

    // Frame rate
    if let Some(requested_rate) = frame_rate {
      let max_rate =
        Self::calculate_valid_frame_rate(config.fft_size, device_sample_rate)
          .min(self.max_frame_rate);
      let requested_rate = if is_hackrf && requested_rate == 1 && max_rate > 1 {
        max_rate
      } else {
        requested_rate
      };
      let clamped_rate = requested_rate.clamp(1, max_rate);
      if clamped_rate != requested_rate {
        warn!(
          "Requested frame rate {} fps exceeds maximum {} fps, clamping to {}",
          requested_rate, max_rate, clamped_rate
        );
      }
      self.display_frame_rate = clamped_rate;
      info!("Frame rate set to {} fps", clamped_rate);
    }

    // Device settings
    let mut hardware_gain_changed = false;
    if is_hackrf {
      if let Some(lna_gain) = hackrf_lna_gain {
        if let Err(e) = self.device.set_lna_gain(lna_gain) {
          warn!("Failed to set HackRF LNA gain: {}", e);
        } else {
          hardware_gain_changed = true;
        }
      }
      if let Some(vga_gain) = hackrf_vga_gain {
        if let Err(e) = self.device.set_vga_gain(vga_gain) {
          warn!("Failed to set HackRF VGA gain: {}", e);
        } else {
          hardware_gain_changed = true;
        }
      }
      if let Some(amp_enabled) = hackrf_amp_enable {
        if let Err(e) = self.device.set_amp_enable(amp_enabled) {
          warn!("Failed to set HackRF amp enable: {}", e);
        } else {
          hardware_gain_changed = true;
        }
      }

      if hardware_gain_changed {
        let effective_lna = hackrf_lna_gain.unwrap_or(0.0);
        let effective_vga = hackrf_vga_gain.unwrap_or(0.0);
        let effective_amp = if hackrf_amp_enable.unwrap_or(false) {
          14.0
        } else {
          0.0
        };
        self.current_gain_db = effective_lna + effective_vga + effective_amp;
        if config.gain != 1.0 {
          config.gain = 1.0;
          config_changed = true;
        }
      } else if let Some(g_db) = gain {
        if (self.current_gain_db - g_db).abs() > 0.01 {
          if let Err(e) = self.device.set_gain(g_db) {
            warn!("Failed to set hardware gain: {}", e);
          }
          self.current_gain_db = g_db;
        }
        if config.gain != 1.0 {
          config.gain = 1.0;
          config_changed = true;
        }
      }
    } else if let Some(g_db) = gain {
      if (self.current_gain_db - g_db).abs() > 0.01 {
        if let Err(e) = self.device.set_gain(g_db) {
          warn!("Failed to set hardware gain: {}", e);
        }
        self.current_gain_db = g_db;
      }

      // SIMD gain is always 1.0 (passthrough).
      // Mock devices handle gain internally in IQ generation (signal amplitude
      // scales with gain, noise floor stays fixed). Real hardware gain is
      // applied by the physical tuner before ADC sampling.
      if config.gain != 1.0 {
        config.gain = 1.0;
        config_changed = true;
      }
    }

    let next_app_ppm = app_ppm.unwrap_or(self.current_app_ppm).clamp(-200, 200);
    let next_use_app_ppm_correction =
      use_app_ppm_correction.unwrap_or(self.use_app_ppm_correction);
    let requested_hardware_ppm = ppm.unwrap_or_else(|| {
      if self.current_ppm == i32::MIN {
        0
      } else {
        self.current_ppm
      }
    });
    let effective_hardware_ppm = if is_rtl_sdr && next_use_app_ppm_correction {
      0
    } else {
      requested_hardware_ppm.clamp(-200, 200)
    };
    let ppm_transition = self.current_ppm != effective_hardware_ppm
      || self.current_app_ppm != next_app_ppm
      || self.use_app_ppm_correction != next_use_app_ppm_correction
      || (is_rtl_sdr && !self.ppm_correction_ready);

    if is_rtl_sdr && ppm_transition {
      // A failed hardware/software transition must stop readiness until a
      // later retry confirms the complete effective mode.
      self.ppm_correction_ready = false;
    }

    if self.current_ppm != effective_hardware_ppm {
      self.device.set_ppm(effective_hardware_ppm)?;
      self.current_ppm = effective_hardware_ppm;
    }

    if is_rtl_sdr {
      if ppm_transition {
        self.device.set_software_ppm_correction(
          next_use_app_ppm_correction.then_some(next_app_ppm),
        )?;
        self.frame.last_frame_raw_iq.clear();
        self.frame.last_frame_demod_iq.clear();
        self.frame.last_frame_iq_encoding = Default::default();
        self.frame.last_frame_spectrum_iq.clear();
        self.frame.last_frame_spectrum_ppm_correction = None;
      }
      self.current_app_ppm = next_app_ppm;
      self.use_app_ppm_correction = next_use_app_ppm_correction;
      self.ppm_correction_ready = true;

      // Native ingress supplies corrected data to backend FFT/audio/capture
      // consumers. The browser gets a raw spectrum sibling plus model values
      // for its WGSL pre-FFT correction. Keep the backend FFT PPM at zero so
      // its already-corrected samples are not shifted a second time.
      if config.ppm != 0.0 {
        config.ppm = 0.0;
        config_changed = true;
      }
    } else {
      self.current_app_ppm = next_app_ppm;
      self.use_app_ppm_correction = next_use_app_ppm_correction;
      self.ppm_correction_ready = true;
      if ppm.is_some() {
        let config_ppm = if self.is_mock() {
          effective_hardware_ppm as f32
        } else {
          0.0
        };
        if config.ppm != config_ppm {
          config.ppm = config_ppm;
          config_changed = true;
        }
      }
    }

    if let Some(tuner_agc) = tuner_agc {
      if self.current_tuner_agc != tuner_agc {
        self.device.set_tuner_agc(tuner_agc)?;
        self.current_tuner_agc = tuner_agc;
      }
    }

    if let Some(rtl_agc) = rtl_agc {
      if self.current_rtl_agc != rtl_agc {
        self.device.set_rtl_agc(rtl_agc)?;
        self.current_rtl_agc = rtl_agc;
      }
    }

    if let Some(offset_tuning) = settings.offset_tuning {
      self.device.set_offset_tuning(offset_tuning)?;
    }

    if let Some(direct_sampling) = settings.direct_sampling {
      self.device.set_direct_sampling(direct_sampling)?;
    }

    // A zero width is not a valid hardware filter (the MAX2837 has discrete
    // widths starting at 1.75 MHz): it is the UI's "resume auto" sentinel.
    // Forwarding it to the device fails the retune and tears the stream down,
    // so treat it as "leave the filter alone".
    if let Some(bandwidth) = settings.tuner_bandwidth.filter(|bw| *bw > 0) {
      self.device.set_tuner_bandwidth(bandwidth)?;
    }

    if config_changed {
      self.fft_processor.update_config(config);
      if let Some(size) = fft_size {
        self.fft_processor.warm_simd_processor_for_size(size);
        self.fft_processor.warm_fft_plans_for_size(size);
      }
    }

    Ok(())
  }

  /// Calculate maximum frame rate for given FFT size and sample rate
  pub fn calculate_valid_frame_rate(fft_size: usize, sample_rate: u32) -> u32 {
    if fft_size == 0 {
      return crate::server::types::MAX_LOGICAL_FRAME_RATE;
    }
    (((sample_rate as f64) / (fft_size as f64)).floor() as u32).max(1)
  }

  fn post_retune_discard_frame_count(&self) -> usize {
    if self.is_mock() {
      0
    } else {
      3
    }
  }

  /// Apply a user VFO tune without creating a display gap.
  ///
  /// The live reader is continuous: the next `read_samples` call already
  /// drains the device queue and keeps its freshest complete block. Clearing
  /// that queue here, then throwing away three more FFT blocks, makes a
  /// pointer gesture look like a stopped stream. Frames carry the updated
  /// center-frequency metadata, so the presentation layer can reject a stale
  /// frame while the hardware settles without starving the renderer.
  pub fn set_center_frequency_live(&mut self, freq: u32) -> Result<()> {
    let metrics = crate::performance::pipeline_metrics();
    let _span = crate::performance::ProfilingSpan::start(
      metrics,
      crate::performance::Stage::HardwareRetune,
    );
    self.device.set_center_frequency_live(freq)?;
    self.fft_processor.set_center_frequency(freq);
    self.frame.avg_spectrum = None;
    self.frame.last_retune_at = Some(std::time::Instant::now());
    self.frame.post_retune_discard_frames = 0;
    Ok(())
  }

  /// Set center frequency
  pub fn set_center_frequency(&mut self, freq: u32) -> Result<()> {
    self.device.set_center_frequency(freq)?;
    self.fft_processor.set_center_frequency(freq);
    self.frame.avg_spectrum = None;
    self.flush_read_queue();
    self.frame.last_retune_at = Some(std::time::Instant::now());
    self.frame.post_retune_discard_frames =
      self.post_retune_discard_frame_count();
    Ok(())
  }

  /// Queue a center frequency change for the next stable window instead of applying immediately.
  pub fn queue_center_frequency(&mut self, freq: u32) {
    self.frame.pending_freq = Some(freq);
  }

  /// Flush the underlying device read queue and clear software buffers
  pub fn flush_read_queue(&mut self) {
    self.device.flush_read_queue();
    self.frame.iq_accumulator.clear();
    self.frame.iq_frame.clear();
    self.frame.raw_iq_history.clear();
  }

  /// Validate stitching between two captured channels using correlation
  pub fn validate_channel_stitching(
    &mut self,
    channel1_idx: usize,
    channel2_idx: usize,
    overlap_samples: usize,
  ) -> Result<StitchingValidationResult> {
    if channel1_idx >= self.capture_channels.len()
      || channel2_idx >= self.capture_channels.len()
    {
      return Err(anyhow::anyhow!("Invalid channel indices"));
    }

    let channel1 = &self.capture_channels[channel1_idx];
    let channel2 = &self.capture_channels[channel2_idx];
    if channel1.sample_encoding != channel2.sample_encoding {
      anyhow::bail!("Cannot stitch channels with different IQ encodings");
    }

    let validation_result = self.fft_processor.validate_stitching_with_encoding(
      &channel1.iq_data,
      &channel2.iq_data,
      overlap_samples,
      &channel1.sample_encoding,
    )?;

    info!(
      "Stitching validation: ch{} <-> ch{} = {:.3} (method: {:?}, quality: {:.3})",
      channel1_idx,
      channel2_idx,
      validation_result.primary_correlation.correlation_score,
      validation_result.primary_correlation.method,
      validation_result.overall_quality
    );

    Ok(validation_result)
  }

  /// Validate stitching with automatic overlap detection
  pub fn validate_stitching_auto(
    &mut self,
    channel1_idx: usize,
    channel2_idx: usize,
  ) -> Result<StitchingValidationResult> {
    if channel1_idx >= self.capture_channels.len()
      || channel2_idx >= self.capture_channels.len()
    {
      return Err(anyhow::anyhow!("Invalid channel indices"));
    }

    let channel1 = &self.capture_channels[channel1_idx];
    let channel2 = &self.capture_channels[channel2_idx];

    let freq_diff = (channel2.center_freq_hz - channel1.center_freq_hz).abs();
    let sample_rate = channel1.sample_rate_hz;
    let overlap_ratio = 1.0 - (freq_diff / sample_rate);
    let bytes_per_sample = channel1
      .sample_encoding
      .bytes_per_element()
      .ok_or_else(|| anyhow::anyhow!("Unsupported IQ storage width"))?
      * 2;
    let available_samples = channel1.iq_data.len() / bytes_per_sample;
    let overlap_samples = if overlap_ratio > 0.1 && overlap_ratio < 0.9 {
      (available_samples as f64 * overlap_ratio) as usize
    } else {
      available_samples / 8
    };

    info!(
      "Auto overlap detection: freq_diff={:.1}kHz, overlap_ratio={:.3}, overlap_samples={}",
      freq_diff / 1000.0,
      overlap_ratio,
      overlap_samples
    );

    self.validate_channel_stitching(channel1_idx, channel2_idx, overlap_samples)
  }

  /// Apply stitching correction based on validation result
  pub fn apply_stitching_correction(
    &mut self,
    channel_idx: usize,
    validation_result: &StitchingValidationResult,
  ) -> Result<()> {
    if channel_idx >= self.capture_channels.len() {
      return Err(anyhow::anyhow!("Invalid channel index"));
    }

    match validation_result.recommendation.clone() {
      crate::signal_port::fft::StitchingRecommendation::Accept => {
        info!("Channel {} stitching accepted", channel_idx);
      }
      crate::signal_port::fft::StitchingRecommendation::ApplyTimeCorrection(
        time_offset,
      ) => {
        info!(
          "Applying time correction to channel {}: {:.6} seconds",
          channel_idx, time_offset
        );
        let channel = &mut self.capture_channels[channel_idx];
        let total_sample_offset = time_offset * channel.sample_rate_hz;
        let bytes_per_sample = channel
          .sample_encoding
          .bytes_per_element()
          .ok_or_else(|| anyhow::anyhow!("Unsupported IQ storage width"))?
          * 2;
        let sample_count = channel.iq_data.len() / bytes_per_sample;

        let integer_offset = total_sample_offset.floor() as isize;
        let fractional_offset =
          (total_sample_offset - total_sample_offset.floor()) as f32;

        if integer_offset != 0 && integer_offset.unsigned_abs() < sample_count / 4 {
          let bytes_to_shift = integer_offset.unsigned_abs() * bytes_per_sample;
          if integer_offset > 0 {
            let zero_samples = vec![Complex::new(0.0, 0.0); integer_offset as usize];
            let padding = channel.sample_encoding.encode_iq(&zero_samples)?;
            channel.iq_data.splice(0..0, padding);
          } else {
            channel.iq_data.drain(0..bytes_to_shift);
          }
        }

        if fractional_offset.abs() > 0.001 {
          let complex_samples = self.fft_processor.iq_to_complex_with_encoding(
            &channel.iq_data,
            &channel.sample_encoding,
          )?;
          let mut interpolated = Vec::with_capacity(complex_samples.len());

          for i in 0..complex_samples.len() - 1 {
            let s1 = complex_samples[i];
            let s2 = complex_samples[i + 1];
            let s_interp =
              s1 * (1.0 - fractional_offset) + s2 * fractional_offset;
            interpolated.push(s_interp);
          }
          if let Some(&last) = complex_samples.last() {
            interpolated.push(last);
          }

          channel.iq_data = channel.sample_encoding.encode_iq(&interpolated)?;
        }
      }
      crate::signal_port::fft::StitchingRecommendation::ApplyPhaseCorrection(
        phase_offset,
      ) => {
        info!(
          "Applying phase correction to channel {}: {:.3} radians",
          channel_idx, phase_offset
        );
        let channel = &mut self.capture_channels[channel_idx];
        let complex_samples = self.fft_processor.iq_to_complex_with_encoding(
          &channel.iq_data,
          &channel.sample_encoding,
        )?;
        let rotation = Complex::new(phase_offset.cos(), phase_offset.sin());

        let corrected_samples: Vec<Complex<f32>> = complex_samples
          .iter()
          .map(|c| {
            c * rotation
          })
          .collect();

        channel.iq_data = channel.sample_encoding.encode_iq(&corrected_samples)?;
      }
      crate::signal_port::fft::StitchingRecommendation::Reject => {
        warn!(
          "Channel {} stitching rejected - poor correlation",
          channel_idx
        );
        return Err(anyhow::anyhow!("Stitching quality too poor"));
      }
      crate::signal_port::fft::StitchingRecommendation::ApplyGainNormalization(
        gain_db,
      ) => {
        info!(
          "Applying gain normalization to channel {}: {:.3} dB",
          channel_idx, gain_db
        );
      }
      crate::signal_port::fft::StitchingRecommendation::ApplySpectralFlattening(
        _flattening,
      ) => {
        info!("Applying spectral flattening to channel {}", channel_idx);
      }
      crate::signal_port::fft::StitchingRecommendation::UseAlternativeMethod(method) => {
        info!(
          "Retrying channel {} with alternative method: {:?}",
          channel_idx, method
        );
        let channel = &self.capture_channels[channel_idx];
        let bytes_per_sample = channel
          .sample_encoding
          .bytes_per_element()
          .ok_or_else(|| anyhow::anyhow!("Unsupported IQ storage width"))?
          * 2;
        let overlap_samples = channel.iq_data.len() / bytes_per_sample / 8;

        if channel_idx > 0 {
          let previous = &self.capture_channels[channel_idx - 1];
          if previous.sample_encoding != channel.sample_encoding {
            anyhow::bail!("Cannot stitch channels with different IQ encodings");
          }
          let alt_validation = self.fft_processor.correlate_signals_with_encoding(
            &previous.iq_data,
            &channel.iq_data,
            overlap_samples,
            method,
            &channel.sample_encoding,
          )?;

          if alt_validation.is_acceptable {
            info!("Alternative method succeeded for channel {}", channel_idx);
          } else {
            warn!("Alternative method also failed for channel {}", channel_idx);
            return Err(anyhow::anyhow!("All correlation methods failed"));
          }
        }
      }
    }

    Ok(())
  }

  /// Validate and correct all channel stitching in capture
  pub fn validate_and_correct_all_stitching(
    &mut self,
  ) -> Result<Vec<StitchingValidationResult>> {
    let mut validation_results = Vec::new();

    if self.capture_channels.len() < 2 {
      return Ok(validation_results);
    }

    info!(
      "Validating stitching for {} channels",
      self.capture_channels.len()
    );

    for i in 0..self.capture_channels.len() - 1 {
      match self.validate_stitching_auto(i, i + 1) {
        Ok(validation) => {
          validation_results.push(validation.clone());

          if let Err(e) = self.apply_stitching_correction(i + 1, &validation) {
            warn!("Failed to apply correction to channel {}: {}", i + 1, e);
          }
        }
        Err(e) => {
          warn!(
            "Failed to validate stitching between channels {} and {}: {}",
            i,
            i + 1,
            e
          );
        }
      }
    }

    let acceptable_count = validation_results
      .iter()
      .filter(|v| v.primary_correlation.is_acceptable)
      .count();

    warn!(
      "Stitching validation complete: {}/{} channel pairs acceptable",
      acceptable_count,
      validation_results.len()
    );

    Ok(validation_results)
  }

  /// Get current center frequency
  pub fn get_center_frequency(&self) -> u32 {
    self.device.get_center_frequency()
  }

  /// Get current sample rate
  pub fn get_sample_rate(&self) -> u32 {
    self.device.get_sample_rate()
  }

  /// Set power scale mode (dB or dBm)
  pub fn set_power_scale(&mut self, scale: crate::server::types::PowerScale) {
    info!("Power scale set to: {:?}", scale);
    self.power_scale = scale;
  }

  /// Get current power scale mode
  pub fn get_power_scale(&self) -> crate::server::types::PowerScale {
    self.power_scale.clone()
  }

  /// Get device type information
  pub fn device_type(&self) -> &'static str {
    self.device.device_type()
  }

  /// Current source format and the precision levels exposed by its backend.
  pub fn iq_format(&self) -> crate::server::types::IqFormat {
    let sample_encoding = self.device.iq_sample_encoding();
    crate::server::types::IqFormat {
      element_type: if sample_encoding.bits_per_element == 8
        && sample_encoding.storage_bits_per_element == 8
        && !sample_encoding.signed
      {
        "u8".to_string()
      } else {
        "integer".to_string()
      },
      layout: "interleaved_iq".to_string(),
      typed_array: "Uint8Array".to_string(),
      sample_encoding,
      supported_bits_per_element: self.device.supported_iq_bits_per_element(),
    }
  }

  /// Reset device buffers
  pub fn reset_buffer(&mut self) -> Result<()> {
    self.device.reset_buffer()?;
    self.device.reset_ppm_correction();
    self.frame.iq_accumulator.clear();
    self.frame.iq_offset = 0;
    self.frame.last_frame_raw_iq.clear();
    self.frame.last_frame_demod_iq.clear();
    self.frame.last_frame_iq_encoding = Default::default();
    self.frame.last_frame_spectrum_iq.clear();
    self.frame.last_frame_spectrum_ppm_correction = None;
    self.frame.avg_spectrum = None;
    self.frame.raw_iq_history.clear();
    Ok(())
  }

  /// Cleanup resources
  pub fn cleanup(&mut self) -> Result<()> {
    self.device.cleanup()?;
    info!("SDR processor cleanup completed");
    Ok(())
  }

  /// Start a new capture job (helper for tests and centralizing logic)
  pub fn start_capture(
    &mut self,
    request: crate::server::types::CaptureRequest,
  ) -> Result<()> {
    if self.capture_active {
      return Err(anyhow::anyhow!("Capture already active"));
    }
    if !self.is_ready() {
      return Err(anyhow::anyhow!(
        "Capture is unavailable until frequency correction is confirmed"
      ));
    }

    let hw_sample_rate = self.get_sample_rate() as f64;
    let hw_bw_hz = hw_sample_rate;
    const USABLE_BW_FRACTION: f64 = 0.75;
    let usable_bw_hz = hw_bw_hz * USABLE_BW_FRACTION;

    // Validate fragments
    for frag in &request.fragments {
      if frag.min_freq_mhz < 0.0 || frag.max_freq_mhz < 0.0 {
        return Err(anyhow::anyhow!(
          "Invalid frequency fragment: frequencies must be non-negative"
        ));
      }
      if frag.max_freq_mhz < frag.min_freq_mhz {
        return Err(anyhow::anyhow!(
          "Invalid frequency fragment: max frequency must be >= min frequency"
        ));
      }
      // Basic RTL-SDR limits check (24MHz - 1766MHz)
      if frag.max_freq_mhz > 1766.0 {
        return Err(anyhow::anyhow!(
          "Frequency exceeds device maximum (1766MHz)"
        ));
      }
    }

    let mut capture_channels = Vec::new();
    let mut all_hops = Vec::new();
    let mut overall_min = f64::MAX;
    let mut overall_max = f64::MIN;

    let mode_str = match request.acquisition_mode.as_str() {
      "stepwise" => "stepwise_naive".to_string(),
      "interleaved" => "interleaved".to_string(),
      _ => "whole_sample".to_string(),
    };

    for frag in &request.fragments {
      let min_freq = frag.min_freq_mhz * 1_000_000.0;
      let max_freq = frag.max_freq_mhz * 1_000_000.0;
      overall_min = overall_min.min(min_freq);
      overall_max = overall_max.max(max_freq);

      let span = max_freq - min_freq;

      if mode_str == "whole_sample" {
        if span > hw_sample_rate {
          return Err(anyhow::anyhow!(
             "Requested bandwidth ({:.2}MHz) exceeds hardware sample rate ({:.2}MHz) in whole_sample mode",
             span / 1_000_000.0,
             hw_sample_rate / 1_000_000.0
           ));
        }
        let center = (min_freq + max_freq) / 2.0;
        let hop_start = center - hw_bw_hz / 2.0;
        all_hops.push((hop_start, hop_start + hw_bw_hz));
        capture_channels.push(CaptureChannel {
          center_freq_hz: center,
          sample_rate_hz: hw_sample_rate,
          requested_min_freq_hz: Some(min_freq),
          requested_max_freq_hz: Some(max_freq),
          iq_data: Vec::new(),
          sample_encoding: self.device.iq_sample_encoding(),
          spectrum_data: Vec::new(),
          bins_per_frame: 0,
          label: None,
        });
      } else if span <= usable_bw_hz {
        // Small span: center the window on the requested range
        let center = (min_freq + max_freq) / 2.0;
        let hop_start = center - hw_bw_hz / 2.0;
        all_hops.push((hop_start, hop_start + hw_bw_hz));
        capture_channels.push(CaptureChannel {
          center_freq_hz: center,
          sample_rate_hz: hw_sample_rate,
          requested_min_freq_hz: Some(min_freq),
          requested_max_freq_hz: Some(max_freq),
          iq_data: Vec::new(),
          sample_encoding: self.device.iq_sample_encoding(),
          spectrum_data: Vec::new(),
          bins_per_frame: 0,
          label: None,
        });
      } else {
        // Multi-hop needed
        let num_hops = (span / usable_bw_hz).ceil() as usize;
        for i in 0..num_hops {
          let center = if num_hops == 1 {
            (min_freq + max_freq) / 2.0
          } else {
            // Distribute hops so that the "usable" centers cover the range.
            min_freq + (usable_bw_hz / 2.0) + (i as f64 * usable_bw_hz)
          };

          let hop_start = center - hw_bw_hz / 2.0;
          all_hops.push((hop_start, hop_start + hw_bw_hz));
          capture_channels.push(CaptureChannel {
            center_freq_hz: center,
            sample_rate_hz: hw_sample_rate,
            requested_min_freq_hz: Some(min_freq),
            requested_max_freq_hz: Some(max_freq),
            iq_data: Vec::new(),
            sample_encoding: self.device.iq_sample_encoding(),
            spectrum_data: Vec::new(),
            bins_per_frame: 0,
            label: None,
          });
        }
      }
    }

    self.capture_job_id = Some(request.job_id);
    self.capture_duration_s = request.duration_s;
    self.capture_is_manual_mode = request.duration_mode == "manual";
    self.capture_file_type = request.file_type;
    self.capture_acquisition_mode = mode_str;

    self.capture_encrypted = request.encrypted;
    self.capture_fido_vault = request.fido_vault;
    self.capture_fft_size = request.fft_size;
    self.capture_fft_window = request.fft_window;
    let effective_ppm = if self.use_app_ppm_correction {
      self.current_app_ppm
    } else {
      self.current_ppm
    };
    self.capture_ppm = effective_ppm;
    self.capture_app_ppm = self.current_app_ppm;
    self.capture_use_app_ppm_correction = self.use_app_ppm_correction;
    self.capture_correction_applied = device_type_is_rtl_sdr(self.device.device_type())
      && (self.use_app_ppm_correction || self.current_ppm != 0);
    self.capture_gain = self.current_gain_db;
    self.capture_tuner_agc = self.current_tuner_agc;
    self.capture_rtl_agc = self.current_rtl_agc;
    self.capture_geolocation = request.geolocation;
    self.capture_fragments = all_hops;
    self.capture_channels = capture_channels;
    self.capture_overall_center_hz = (overall_min + overall_max) / 2.0;
    self.capture_overall_span_hz = overall_max - overall_min;
    self.capture_requested_range = Some((overall_min, overall_max));
    self.capture_start = Some(std::time::Instant::now());
    self.capture_bandwidth = request.bandwidth;
    self.capture_bandwidth_center_frequency =
      request.bandwidth_center_frequency;
    self.capture_active = true;
    self.capture_manual_stop = false;
    self.capture_actual_frames = 0;
    self.capture_frame_updates.clear();
    self.capture_pending_interruption = None;
    self.capture_last_frame_signature = None;

    // Tune to first hop
    if let Some(&(min, max)) = self.capture_fragments.first() {
      let center = ((min + max) / 2.0) as u32;
      self.set_center_frequency(center)?;
    }

    Ok(())
  }

  /// Stop an active capture immediately.
  pub fn stop_capture(&mut self) -> Option<CaptureResult> {
    if !self.capture_active {
      return None;
    }

    self.capture_manual_stop = true;
    self.check_capture_completion()
  }

  /// Check capture completion and return multi-channel result
  pub fn check_capture_completion(&mut self) -> Option<CaptureResult> {
    if !self.capture_active {
      return None;
    }

    if !self.capture_manual_stop {
      if self.capture_is_manual_mode {
        return None;
      }
      if let Some(start) = self.capture_start {
        if start.elapsed().as_secs_f64() < self.capture_duration_s {
          return None;
        }
      } else {
        return None;
      }
    }

    self.capture_active = false;
    let duration_mode = if self.capture_is_manual_mode {
      "manual"
    } else {
      "timed"
    }
    .to_string();
    let actual_duration_s =
      if self.capture_is_manual_mode || self.capture_manual_stop {
        self
          .capture_start
          .map(|start| start.elapsed().as_secs_f64())
          .unwrap_or(self.capture_duration_s)
      } else {
        self.capture_duration_s
      };
    self.capture_is_manual_mode = false;
    self.capture_manual_stop = false;
    let job_id = self
      .capture_job_id
      .take()
      .unwrap_or_else(|| "unknown".to_string());

    if let Some(pre_freq) = self.capture_pre_center_freq.take() {
      if pre_freq != self.get_center_frequency() {
        if let Err(e) = self.set_center_frequency(pre_freq) {
          warn!("Failed to restore pre-capture center frequency: {}", e);
        }
      }
    }

    self.capture_last_hop = None;
    self.capture_fragments.clear();
    self.capture_current_fragment = 0;
    self.capture_start = None;

    let mut channels = std::mem::take(&mut self.capture_channels);
    // Apply frontend channel selection trimming if provided (Patch B)
    if let Some(sel) = self.capture_requested_channels.as_ref() {
      channels = trim_channels_by_spec(&channels, sel);
    }

    info!(
      "[CAPTURE COMPLETE] job={}, mode={}, num_channels={}",
      job_id,
      self.capture_acquisition_mode,
      channels.len()
    );

    let fft_size_dbg = self.fft_processor.config().fft_size;
    for (idx, ch) in channels.iter().enumerate() {
      let num_frames = if fft_size_dbg > 0 {
        ch.spectrum_data.len() / fft_size_dbg
      } else {
        0
      };
      info!(
        "  ch[{}]: center={:.3}Hz, sr={:.3}Hz, spectrum_frames={}, iq_bytes={}",
        idx,
        ch.center_freq_hz,
        ch.sample_rate_hz,
        num_frames,
        ch.iq_data.len()
      );
    }

    if channels.len() > 1 {
      let fft_size = self.fft_processor.config().fft_size;
      for ch in &mut channels {
        if ch.bins_per_frame == 0 {
          ch.bins_per_frame = fft_size as u32;
        }
      }

      for i in 1..channels.len() {
        let (previous, rest) = channels.split_at_mut(i);
        let prev = &previous[i - 1];
        let curr = &mut rest[0];
        if prev.spectrum_data.is_empty()
          || curr.spectrum_data.is_empty()
          || prev.bins_per_frame == 0
          || curr.bins_per_frame == 0
        {
          continue;
        }

        let prev_bins = prev.bins_per_frame as usize;
        let curr_bins = curr.bins_per_frame as usize;
        let prev_frame_start =
          prev.spectrum_data.len().saturating_sub(prev_bins);
        let curr_frame_end = curr_bins.min(curr.spectrum_data.len());
        let seam_bins = prev_bins.min(curr_bins).min(128);

        crate::signal_port::fft::match_noise_floor_db(
          &prev.spectrum_data[prev_frame_start..],
          &mut curr.spectrum_data[..curr_frame_end],
          seam_bins,
        );
      }
    }

    if !channels.is_empty() && channels[0].bins_per_frame == 0 {
      channels[0].bins_per_frame = self.fft_processor.config().fft_size as u32;
    }

    Some(CaptureResult {
      job_id,
      channels,
      file_type: self.capture_file_type.clone(),
      acquisition_mode: self.capture_acquisition_mode.clone(),
      duration_mode,
      encrypted: self.capture_encrypted,
      fido_vault: self.capture_fido_vault,
      vault_key: self.capture_vault_key.take(),
      vault_key_recovery: self.capture_vault_recovery_wrapper.take(),
      fft_size: self.capture_fft_size as u32,
      duration_s: actual_duration_s,
      actual_frame_count: self.capture_actual_frames,
      fft_window: self.capture_fft_window.clone(),
      gain: self.capture_gain,
      ppm: self.capture_ppm,
      app_ppm: self.capture_app_ppm,
      use_app_ppm_correction: self.capture_use_app_ppm_correction,
      correction_applied: self.capture_correction_applied,
      tuner_agc: self.capture_tuner_agc,
      rtl_agc: self.capture_rtl_agc,
      source_device: self.device_type().to_string(),
      hardware_sample_rate_hz: self.get_sample_rate() as f64,
      overall_center_frequency_hz: self.capture_overall_center_hz,
      overall_capture_sample_rate_hz: self.capture_overall_span_hz,
      geolocation: self.capture_geolocation.clone(),
      frequency_range: self.capture_requested_range,
      ref_based_demod_baseline: self.capture_ref_based_demod_baseline.take(),
      capture_labels: self.capture_stimulus_labels.take(),
      is_mock_apt: self.device.device_type().contains("Mock"),
      is_ephemeral: self.capture_is_ephemeral,
      dek: if self.capture_encrypted {
        Some(crate::crypto::generate_key())
      } else {
        None
      },
      bandwidth: self.capture_bandwidth.take(),
      bandwidth_center_frequency: self
        .capture_bandwidth_center_frequency
        .take(),
      frame_updates: std::mem::take(&mut self.capture_frame_updates),
      device_profile: Some(serde_json::json!({
        "kind": self.device_type(),
        "serial_number": self.device.get_serial_number(),
        "manufacturer": self.device.get_manufacturer(),
        "model": self.device.get_product(),
        "firmware_version": self.device.get_firmware_version(),
        "iq_format": self.iq_format(),
      })),
    })
  }
}

#[cfg(test)]
mod hackrf_settings_tests {
  use super::*;
  use crate::server::types::SdrProcessorSettings;
  use crate::signal_port::fft::types::RawSamples;
  use std::sync::{Arc, Mutex};

  #[test]
  fn changed_capture_options_produce_a_sparse_patch() {
    let before = CaptureOptionsSnapshot {
      center_frequency_hz: 100,
      sample_rate_hz: 1_000,
      fft_size: 256,
      fft_window: "Hanning".into(),
      gain_db: 12.0,
      ppm: 1,
      app_ppm: 1,
      use_app_ppm_correction: false,
      correction_applied: true,
      frame_rate_hz: 20,
    };
    let after = CaptureOptionsSnapshot {
      center_frequency_hz: 200,
      sample_rate_hz: 2_000,
      fft_size: 512,
      fft_window: "Blackman".into(),
      gain_db: 15.0,
      ppm: 2,
      app_ppm: 2,
      use_app_ppm_correction: false,
      correction_applied: true,
      frame_rate_hz: 10,
    };

    let patch = changed_capture_options_patch(&before, &after);
    assert_eq!(patch["center_frequency_hz"], 200);
    assert_eq!(patch["sample_rate_hz"], 2_000);
    assert_eq!(patch["fft_size"], 512);
    assert_eq!(patch["fft_window"], "Blackman");
    assert_eq!(patch["gain"], 15.0);
    assert_eq!(patch["ppm"], 2);
    assert_eq!(patch["app_ppm"], 2);
    assert_eq!(patch["frame_rate_hz"], 10);
    assert_eq!(patch.len(), 8);
    assert!(changed_capture_options_patch(&after, &after).is_empty());
  }

  #[test]
  fn iq_only_acquisition_skips_spectrum_work() {
    let mut processor = SdrProcessor::new_mock_apt().expect("mock processor");
    processor.frame.spectrum_buffer.fill(42.0);
    processor.read_iq_frame_with_noise(false).expect("IQ frame");
    assert!(!processor.frame.last_frame_raw_iq.is_empty());
    assert!(processor
      .frame
      .spectrum_buffer
      .iter()
      .all(|value| *value == 42.0));
    assert!(processor.frame.avg_spectrum.is_none());
    let original_center = processor.displayed_center_frequency();
    processor.frame.retune_cooldown_until =
      Some(std::time::Instant::now() + std::time::Duration::from_secs(1));
    processor
      .read_iq_frame_with_noise(false)
      .expect("held IQ frame");
    assert!(processor.frame.published_held_spectrum);
    assert_eq!(processor.displayed_center_frequency(), original_center);
    processor.frame.retune_cooldown_until = None;
    processor.read_and_process_frame().expect("spectrum frame");
    assert!(processor.frame.avg_spectrum.is_some());
  }

  #[test]
  fn effective_fft_gain_ppm_and_frame_rate_changes_are_captured() {
    let mut processor = SdrProcessor::new_mock_apt().expect("mock processor");
    let before = processor.capture_options_snapshot();
    processor
      .apply_settings(SdrProcessorSettings {
        fft_size: Some(1024),
        fft_window: Some("Blackman".into()),
        frame_rate: Some(12),
        sample_rate: Some(1_000_000),
        gain: Some(18.0),
        ppm: Some(5),
        ..Default::default()
      })
      .expect("apply dynamic options");
    let after = processor.capture_options_snapshot();

    let patch = changed_capture_options_patch(&before, &after);
    assert_eq!(patch["fft_size"], after.fft_size);
    assert_eq!(patch["fft_window"], after.fft_window);
    assert_eq!(patch["frame_rate_hz"], after.frame_rate_hz);
    assert_eq!(patch["sample_rate_hz"], after.sample_rate_hz);
    assert_eq!(patch["gain"], after.gain_db);
    assert_eq!(patch["ppm"], after.ppm);
  }

  #[test]
  fn capture_records_dynamic_options_at_the_first_changed_frame_boundary() {
    let mut processor = SdrProcessor::new_mock_apt().expect("mock processor");
    processor
      .start_capture(crate::server::types::CaptureRequest {
        job_id: "dynamic-options".into(),
        fragments: vec![crate::server::types::CaptureFragment {
          min_freq_mhz: 137.0,
          max_freq_mhz: 137.01,
        }],
        duration_s: 5.0,
        duration_mode: "manual".into(),
        file_type: ".iq".into(),
        acquisition_mode: "whole_sample".into(),
        encrypted: false,
        fido_vault: false,
        fft_size: 2048,
        fft_window: "Hanning".into(),
        geolocation: None,
        bandwidth: None,
        bandwidth_center_frequency: None,
      })
      .expect("start capture");
    processor.capture_source_id = Some("mock-apt".into());
    processor.reset_capture_options_baseline();
    processor
      .read_iq_frame_with_noise(false)
      .expect("initial frame");
    assert!(!processor.capture_channels[0].spectrum_data.is_empty());
    let first_frame_bytes = processor.capture_channels[0].iq_data.len();

    processor
      .apply_settings(SdrProcessorSettings {
        fft_size: Some(4096),
        fft_window: Some("Blackman".into()),
        frame_rate: Some(10),
        sample_rate: Some(1_600_000),
        gain: Some(18.0),
        ppm: Some(5),
        ..Default::default()
      })
      .expect("apply dynamic settings");
    processor
      .read_iq_frame_with_noise(false)
      .expect("frame after settings");

    let update = processor
      .capture_frame_updates
      .iter()
      .find(|update| update.kind.as_deref() == Some("PatchOptionsApplied"))
      .expect("sparse patch");
    assert_eq!(update.sample_offset, first_frame_bytes as u64);
    assert_eq!(update.timestamp_us > 0, true);
    assert_eq!(update.kind.as_deref(), Some("PatchOptionsApplied"));
    assert_eq!(update.source_id.as_deref(), Some("mock-apt"));
    assert_eq!(update.channel, Some(0));
    assert_eq!(update.patch["fft_size"], 4096);
    assert_eq!(update.patch["fft_window"], "Blackman");
    assert_eq!(update.patch["sample_rate_hz"], 1_600_000);
    assert!(update.patch.get("gain").is_some());
    assert!(update.patch.get("ppm").is_some());
    assert!(update.patch.get("frame_rate_hz").is_some());
  }

  #[test]
  fn capture_records_reclaimed_stream_interruption_at_the_next_frame_boundary() {
    let mut processor = SdrProcessor::with_device(Box::new(RecordingDevice {
      sample_rate: 2_400_000,
      center_frequency: 100_000_000,
      kind: Some("rtl-sdr"),
      ..Default::default()
    }))
    .expect("processor");
    processor
      .start_capture(crate::server::types::CaptureRequest {
        job_id: "reclaimed-stream".into(),
        fragments: vec![crate::server::types::CaptureFragment {
          min_freq_mhz: 137.0,
          max_freq_mhz: 137.01,
        }],
        duration_s: 5.0,
        duration_mode: "manual".into(),
        file_type: ".iq".into(),
        acquisition_mode: "whole_sample".into(),
        encrypted: false,
        fido_vault: false,
        fft_size: 2048,
        fft_window: "Rectangular".into(),
        geolocation: None,
        bandwidth: None,
        bandwidth_center_frequency: None,
      })
      .expect("start capture");
    processor.capture_source_id = Some("rtl-sdr-0".into());
    processor.reset_capture_options_baseline();
    processor.read_and_process_frame().expect("initial frame");
    let interrupted_at = processor.capture_channels[0].iq_data.len() as u64;
    assert!(interrupted_at > 0, "initial capture frame bytes");

    let detached = processor.detach_device();
    assert_eq!(processor.capture_pending_interruption.as_deref(), Some("device-reclaimed"));
    assert!(matches!(
      processor.attach_device(detached.device, detached.generation),
      DeviceAttachOutcome::Installed
    ));
    processor
      .read_and_process_frame()
      .expect("held frame during recovery cooldown");
    assert!(processor.frame.published_held_spectrum);
    assert_eq!(processor.capture_pending_interruption.as_deref(), Some("device-reclaimed"));
    assert!(!processor
      .capture_frame_updates
      .iter()
      .any(|update| update.kind.as_deref() == Some("StreamInterrupted")));

    // Recovery intentionally waits out the retune cooldown and drops initial
    // samples. The event belongs to the first subsequently captured frame.
    processor.frame.retune_cooldown_until = None;
    processor.read_and_process_frame().expect("recovered frame");

    let interruption = processor
      .capture_frame_updates
      .iter()
      .find(|update| update.kind.as_deref() == Some("StreamInterrupted"))
      .expect("stream interruption marker");
    let options_patch = processor
      .capture_frame_updates
      .iter()
      .find(|update| update.kind.as_deref() == Some("PatchOptionsApplied"))
      .expect("co-located applied-options patch");
    assert_eq!(interruption.patch["code"], 1);
    assert_eq!(interruption.patch["reason"], "device-reclaimed");
    assert_eq!(interruption.sample_offset, interrupted_at);
    assert_eq!(options_patch.sample_offset, interrupted_at);
    assert_eq!(options_patch.timestamp_us, interruption.timestamp_us);
    let frame_marker = processor
      .capture_frame_updates
      .iter()
      .find(|update| {
        update.kind.as_deref() == Some("Frame")
          && update.sample_offset == interrupted_at
      })
      .expect("per-frame timestamp marker");
    assert_eq!(frame_marker.sample_offset, interrupted_at);
    assert_eq!(frame_marker.timestamp_us, interruption.timestamp_us);
    assert_eq!(frame_marker.frame_sequence, Some(1));
    assert!(processor.capture_channels[0].iq_data.len() > interrupted_at as usize);
  }

  #[test]
  fn capture_update_byte_offset_and_processing_timestamp_precede_new_frame_bytes() {
    let mut iq_data = vec![1u8, 2, 3, 4];
    let mut updates = Vec::new();
    let processing_timestamp_us = 12_345;
    let update = crate::server::iq_format::FrameUpdate {
      sample_offset: iq_data.len() as u64,
      timestamp_us: processing_timestamp_us,
      channel: None,
      kind: Some("PatchOptionsApplied".into()),
      source_id: Some("rtl-sdr-0".into()),
      job_id: Some("capture-test".into()),
      frame_sequence: None,
      patch: serde_json::json!({ "center_frequency_hz": 137_100_000 }),
    };
    append_capture_bytes(&mut iq_data, &mut updates, [update], &[5, 6, 7, 8]);

    assert_eq!(updates[0].sample_offset, 4, "legacy sample_offset is a byte offset");
    assert_eq!(updates[0].timestamp_us, processing_timestamp_us);
    assert_eq!(&iq_data[updates[0].sample_offset as usize..], &[5, 6, 7, 8]);
  }

  #[derive(Clone, Default)]
  struct RecordingDevice {
    calls: Arc<Mutex<Vec<String>>>,
    sample_rate: u32,
    max_sample_rate: u32,
    center_frequency: u32,
    kind: Option<&'static str>,
    standby_error: bool,
    /// Simulates a native teardown that will not return promptly.
    standby_sleep: Option<std::time::Duration>,
    rx_active: bool,
    initialize_error: bool,
    ppm_error: Arc<std::sync::atomic::AtomicBool>,
  }

  impl RecordingDevice {
    fn record(&self, entry: impl Into<String>) {
      self.calls.lock().unwrap().push(entry.into());
    }
  }

  impl SdrDevice for RecordingDevice {
    fn device_type(&self) -> &'static str {
      self.kind.unwrap_or("hackrf_one")
    }

    fn get_device_info(&self) -> String {
      "HackRF One".to_string()
    }

    fn initialize(&mut self) -> Result<()> {
      self.record("initialize");
      if self.initialize_error {
        return Err(anyhow::anyhow!("replacement reader failed to start"));
      }
      self.rx_active = true;
      Ok(())
    }

    fn enter_standby(&mut self) -> Result<()> {
      self.record("standby");
      if let Some(delay) = self.standby_sleep {
        std::thread::sleep(delay);
      }
      if self.standby_error {
        return Err(anyhow::anyhow!("reader is still stopping"));
      }
      self.rx_active = false;
      Ok(())
    }

    fn is_ready(&self) -> bool {
      true
    }

    fn read_samples(&mut self, fft_size: usize) -> Result<RawSamples> {
      Ok(RawSamples {
        data: vec![0; fft_size.saturating_mul(2)],
        sample_encoding: Default::default(),
        sample_rate: self.sample_rate,
        spectrum_iq_data: None,
        spectrum_ppm_correction: None,
      })
    }

    fn set_sample_rate(&mut self, rate: u32) -> Result<()> {
      self.sample_rate = rate;
      self.record(format!("sample_rate:{rate}"));
      Ok(())
    }

    fn set_center_frequency(&mut self, freq: u32) -> Result<()> {
      self.center_frequency = freq;
      self.record(format!("center_frequency:{freq}"));
      Ok(())
    }

    fn set_gain(&mut self, gain: f64) -> Result<()> {
      self.record(format!("gain:{gain:.1}"));
      Ok(())
    }

    fn set_ppm(&mut self, ppm: i32) -> Result<()> {
      self.record(format!("ppm:{ppm}"));
      if self.ppm_error.load(std::sync::atomic::Ordering::Relaxed) {
        return Err(anyhow::anyhow!("hardware PPM failed"));
      }
      Ok(())
    }

    fn set_tuner_agc(&mut self, enabled: bool) -> Result<()> {
      self.record(format!("tuner_agc:{enabled}"));
      Ok(())
    }

    fn set_rtl_agc(&mut self, enabled: bool) -> Result<()> {
      self.record(format!("rtl_agc:{enabled}"));
      Ok(())
    }

    fn set_offset_tuning(&mut self, _enabled: bool) -> Result<()> {
      Ok(())
    }

    fn set_tuner_bandwidth(&mut self, _bw: u32) -> Result<()> {
      self.record(format!("tuner_bandwidth:{_bw}"));
      Ok(())
    }

    fn set_direct_sampling(&mut self, _mode: u8) -> Result<()> {
      Ok(())
    }

    fn get_center_frequency(&self) -> u32 {
      self.center_frequency
    }

    fn get_sample_rate(&self) -> u32 {
      self.sample_rate
    }

    fn get_max_sample_rate(&mut self) -> u32 {
      if self.max_sample_rate > 0 {
        self.max_sample_rate
      } else {
        self.sample_rate
      }
    }

    fn reset_buffer(&mut self) -> Result<()> {
      Ok(())
    }

    fn cleanup(&mut self) -> Result<()> {
      self.record("cleanup");
      Ok(())
    }

    fn is_healthy(&self) -> bool {
      true
    }

    fn is_rx_active(&self) -> bool {
      self.rx_active
    }

    fn get_error(&self) -> Option<String> {
      None
    }

    fn set_lna_gain(&mut self, gain: f64) -> Result<()> {
      self.record(format!("lna:{gain:.1}"));
      Ok(())
    }

    fn set_vga_gain(&mut self, gain: f64) -> Result<()> {
      self.record(format!("vga:{gain:.1}"));
      Ok(())
    }

    fn set_amp_enable(&mut self, enabled: bool) -> Result<()> {
      self.record(format!("amp:{enabled}"));
      Ok(())
    }
  }

  #[test]
  fn failed_ppm_write_does_not_advance_effective_settings() {
    let device = RecordingDevice::default();
    let fail = device.ppm_error.clone();
    let mut processor = SdrProcessor::with_device(Box::new(device)).unwrap();
    let before = processor.current_ppm;
    fail.store(true, std::sync::atomic::Ordering::Relaxed);
    let result = processor.apply_settings(SdrProcessorSettings {
      ppm: Some(before.saturating_add(1)),
      ..Default::default()
    });
    assert!(result.is_err());
    assert_eq!(processor.current_ppm, before);
  }

  #[test]
  fn apply_settings_routes_hackrf_gain_fields_to_hardware_calls() {
    let device = RecordingDevice::default();
    let calls = device.calls.clone();
    let mut processor =
      SdrProcessor::with_device(Box::new(device)).expect("processor");

    calls.lock().unwrap().clear();

    processor
      .apply_settings(SdrProcessorSettings {
        hackrf_lna_gain: Some(49.6),
        hackrf_vga_gain: Some(62.0),
        hackrf_amp_enable: Some(true),
        ..Default::default()
      })
      .expect("apply settings");

    assert_eq!(
      *calls.lock().unwrap(),
      vec![
        "lna:49.6".to_string(),
        "vga:62.0".to_string(),
        "amp:true".to_string(),
      ],
    );
  }

  #[test]
  fn detach_device_installs_a_placeholder_and_bumps_the_generation() {
    let mut processor = SdrProcessor::with_device(Box::new(RecordingDevice {
      sample_rate: 2_400_000,
      center_frequency: 100_000_000,
      ..Default::default()
    }))
    .expect("processor");
    let generation = processor.device_generation;

    let detached = processor.detach_device();

    assert_eq!(detached.generation, generation + 1);
    assert_eq!(detached.device.device_type(), "hackrf_one");
    assert!(
      processor.is_mock(),
      "a detached slot must keep producing a readable device"
    );
  }

  #[test]
  fn attach_device_rejects_a_handle_superseded_by_a_newer_device() {
    let mut processor = SdrProcessor::with_device(Box::new(RecordingDevice {
      sample_rate: 2_400_000,
      center_frequency: 100_000_000,
      ..Default::default()
    }))
    .expect("processor");
    let detached = processor.detach_device();

    // A newer replacement lands while the detached handle is being reopened.
    processor
      .swap_device(Box::new(RecordingDevice {
        sample_rate: 2_400_000,
        center_frequency: 100_000_000,
        ..Default::default()
      }))
      .expect("replacement swap");
    let generation_after_swap = processor.device_generation;

    match processor.attach_device(detached.device, detached.generation) {
      DeviceAttachOutcome::Superseded(device) => {
        assert_eq!(device.device_type(), "hackrf_one");
      }
      _ => panic!("a stale installer must not replace the newer device"),
    }
    assert_eq!(
      processor.device_generation, generation_after_swap,
      "a rejected install must leave the installed device untouched"
    );
  }

  #[test]
  fn attach_device_installs_a_matching_handle() {
    let mut processor = SdrProcessor::with_device(Box::new(RecordingDevice {
      sample_rate: 2_400_000,
      center_frequency: 100_000_000,
      ..Default::default()
    }))
    .expect("processor");
    let detached = processor.detach_device();

    let replacement = RecordingDevice {
      sample_rate: 2_400_000,
      center_frequency: 100_000_000,
      kind: Some("rtl-sdr"),
      ..Default::default()
    };

    let outcome =
      processor.attach_device(Box::new(replacement), detached.generation);

    assert!(matches!(outcome, DeviceAttachOutcome::Installed));
    assert_eq!(processor.device_type(), "rtl-sdr");
    assert!(!processor.is_mock());
    assert!(
      processor.device_generation > detached.generation,
      "an installed device must invalidate any other pending installer"
    );
  }

  #[test]
  fn a_detached_device_emits_no_frames() {
    let mut processor = SdrProcessor::with_device(Box::new(RecordingDevice {
      sample_rate: 2_400_000,
      center_frequency: 100_000_000,
      ..Default::default()
    }))
    .expect("processor");
    processor.detach_device();

    // The placeholder must not hand back simulated spectrum while real hardware
    // is being reopened.
    assert!(
      processor.read_and_process_frame().is_err(),
      "a detached device must not produce frames"
    );
    assert!(processor.take_audio_iq().is_none());
  }

  #[test]
  fn an_installed_device_resumes_emitting_frames() {
    let mut processor = SdrProcessor::with_device(Box::new(RecordingDevice {
      sample_rate: 2_400_000,
      center_frequency: 100_000_000,
      ..Default::default()
    }))
    .expect("processor");
    let detached = processor.detach_device();

    let replacement = RecordingDevice {
      sample_rate: 2_400_000,
      center_frequency: 100_000_000,
      ..Default::default()
    };
    assert!(matches!(
      processor.attach_device(Box::new(replacement), detached.generation),
      DeviceAttachOutcome::Installed
    ));

    assert!(
      processor.read_and_process_frame().is_ok(),
      "recovery must restore the frame stream"
    );
  }

  #[test]
  fn a_plain_mock_device_still_emits_frames() {
    // Suppression is scoped to a detached placeholder. Selecting the simulated
    // source is legitimate and must keep streaming.
    let mut processor = SdrProcessor::with_device(
      SdrDeviceFactory::create_mock_device(),
    )
    .expect("mock processor");

    assert!(processor.read_and_process_frame().is_ok());
  }

  #[test]
  fn live_vfo_tune_does_not_insert_a_discard_window() {
    let device = RecordingDevice {
      sample_rate: 3_200_000,
      center_frequency: 1_000_000,
      ..Default::default()
    };
    let calls = device.calls.clone();
    let mut processor =
      SdrProcessor::with_device(Box::new(device)).expect("processor");
    processor.frame.post_retune_discard_frames = 3;
    calls.lock().unwrap().clear();

    processor
      .set_center_frequency_live(1_100_000)
      .expect("live tune");

    assert_eq!(processor.get_center_frequency(), 1_100_000);
    assert_eq!(processor.frame.post_retune_discard_frames, 0);
    assert_eq!(
      *calls.lock().unwrap(),
      vec!["center_frequency:1100000".to_string()]
    );
  }

  #[test]
  fn apply_settings_routes_sample_rate_and_tuner_bandwidth_to_hardware_calls() {
    let device = RecordingDevice::default();
    let calls = device.calls.clone();
    let mut processor =
      SdrProcessor::with_device(Box::new(device)).expect("processor");

    calls.lock().unwrap().clear();

    processor
      .apply_settings(SdrProcessorSettings {
        sample_rate: Some(5_200_000),
        tuner_bandwidth: Some(5_200_000),
        ..Default::default()
      })
      .expect("apply settings");

    assert_eq!(
      *calls.lock().unwrap(),
      vec!["tuner_bandwidth:5200000".to_string(),],
    );
  }

  #[test]
  fn apply_settings_skips_a_zero_tuner_bandwidth_instead_of_touching_the_device() {
    let device = RecordingDevice::default();
    let calls = device.calls.clone();
    let mut processor =
      SdrProcessor::with_device(Box::new(device)).expect("processor");

    calls.lock().unwrap().clear();

    processor
      .apply_settings(SdrProcessorSettings {
        tuner_bandwidth: Some(0),
        ..Default::default()
      })
      .expect("apply settings");

    // Zero is the UI's "resume auto" sentinel, not a hardware width. Writing it
    // would fail the MAX2837 filter set and tear the live stream down.
    assert!(calls.lock().unwrap().is_empty());
  }

  #[test]
  fn warm_swap_returns_the_previous_device_without_waiting_for_standby() {
    let first = RecordingDevice::default();
    let first_calls = first.calls.clone();
    let mut processor =
      SdrProcessor::with_device(Box::new(first)).expect("processor");
    first_calls.lock().unwrap().clear();

    let previous = processor
      .swap_device_keep_warm(Box::new(RecordingDevice::default()))
      .expect("warm swap");

    assert!(!first_calls.lock().unwrap().contains(&"standby".to_string()));
    assert_eq!(previous.device_type(), "hackrf_one");
    assert_eq!(processor.device_type(), "hackrf_one");
  }

  #[test]
  fn failed_warm_swap_restores_the_current_streaming_device() {
    let first = RecordingDevice {
      kind: Some("rtl-sdr"),
      rx_active: true,
      ..Default::default()
    };
    let replacement = RecordingDevice {
      kind: Some("hackrf_one"),
      initialize_error: true,
      ..Default::default()
    };
    let replacement_calls = replacement.calls.clone();
    let mut processor =
      SdrProcessor::with_device(Box::new(first)).expect("processor");

    let result = processor.swap_device_keep_warm(Box::new(replacement));

    assert!(result.is_err());
    assert_eq!(processor.device_type(), "rtl-sdr");
    assert!(processor.device.is_rx_active());
    assert!(replacement_calls
      .lock()
      .unwrap()
      .contains(&"cleanup".to_string()));
  }

  #[test]
  fn warm_swap_stops_rx_before_reapplying_hardware_settings() {
    let first = RecordingDevice::default();
    let mut processor =
      SdrProcessor::with_device(Box::new(first)).expect("processor");
    let replacement = RecordingDevice {
      rx_active: true,
      ..Default::default()
    };
    let replacement_calls = replacement.calls.clone();

    processor
      .swap_device_keep_warm(Box::new(replacement))
      .expect("warm swap");

    let calls = replacement_calls.lock().unwrap();
    let standby = calls
      .iter()
      .position(|call| call == "standby")
      .expect("warm replacement should enter standby");
    let setting = calls
      .iter()
      .position(|call| call.starts_with("gain:") || call.starts_with("ppm:"))
      .expect("warm replacement should receive hardware settings");
    let initialize = calls
      .iter()
      .rposition(|call| call == "initialize")
      .expect("warm replacement should restart after settings");

    assert!(standby < setting);
    assert!(setting < initialize);
  }

  #[test]
  fn warm_swap_reapplies_the_configured_sample_rate_to_a_new_hackrf() {
    let first = RecordingDevice {
      sample_rate: 3_200_000,
      max_sample_rate: 20_000_000,
      ..Default::default()
    };
    let mut processor =
      SdrProcessor::with_device(Box::new(first)).expect("processor");
    let replacement = RecordingDevice {
      sample_rate: 2_000_000,
      max_sample_rate: 20_000_000,
      ..Default::default()
    };
    let replacement_calls = replacement.calls.clone();

    processor
      .swap_device_keep_warm(Box::new(replacement))
      .expect("warm swap");

    assert!(replacement_calls
      .lock()
      .unwrap()
      .contains(&"sample_rate:3200000".to_string()));
  }

  #[test]
  fn warm_swap_preserves_the_live_rate_when_none_is_requested() {
    let first = RecordingDevice {
      sample_rate: 4_372_000,
      max_sample_rate: 20_000_000,
      ..Default::default()
    };
    let mut processor =
      SdrProcessor::with_device(Box::new(first)).expect("processor");
    // `with_device` starts from the configured default; move the live device
    // to a frontend-selected Whole Channel rate first.
    processor.set_sample_rate(4_372_000).expect("live rate");
    let replacement = RecordingDevice {
      sample_rate: 2_000_000,
      max_sample_rate: 20_000_000,
      ..Default::default()
    };
    let replacement_calls = replacement.calls.clone();

    processor
      .swap_device_keep_warm(Box::new(replacement))
      .expect("warm swap");

    assert!(replacement_calls
      .lock()
      .unwrap()
      .contains(&"sample_rate:4372000".to_string()));
  }

  #[test]
  fn warm_swap_restores_the_incoming_devices_sample_rate() {
    let mut processor =
      SdrProcessor::with_device(Box::new(RecordingDevice::default()))
        .expect("processor");
    processor.set_sample_rate(3_200_000).expect("RTL rate");
    let replacement = RecordingDevice {
      sample_rate: 18_250_000,
      max_sample_rate: 20_000_000,
      ..Default::default()
    };

    processor
      .swap_device_keep_warm(Box::new(replacement))
      .expect("warm swap");

    assert_eq!(processor.get_sample_rate(), 18_250_000);
  }

  #[test]
  fn warm_swap_prefers_the_frontend_whole_channel_rate() {
    let first = RecordingDevice {
      sample_rate: 3_200_000,
      max_sample_rate: 20_000_000,
      ..Default::default()
    };
    let mut processor =
      SdrProcessor::with_device(Box::new(first)).expect("processor");
    let replacement = RecordingDevice {
      sample_rate: 2_000_000,
      max_sample_rate: 20_000_000,
      ..Default::default()
    };
    let replacement_calls = replacement.calls.clone();

    processor
      .swap_device_keep_warm_with_sample_rate(
        Box::new(replacement),
        Some(18_250_000),
      )
      .expect("warm swap");

    assert!(replacement_calls
      .lock()
      .unwrap()
      .contains(&"sample_rate:18250000".to_string()));
  }

  #[test]
  fn warm_swap_reapplies_the_baseband_filter_with_the_whole_channel_rate() {
    let first = RecordingDevice {
      sample_rate: 3_200_000,
      max_sample_rate: 20_000_000,
      ..Default::default()
    };
    let mut processor =
      SdrProcessor::with_device(Box::new(first)).expect("processor");
    let replacement = RecordingDevice {
      sample_rate: 2_000_000,
      max_sample_rate: 20_000_000,
      ..Default::default()
    };
    let replacement_calls = replacement.calls.clone();

    processor
      .swap_device_keep_warm_with_sample_rate(
        Box::new(replacement),
        Some(4_372_000),
      )
      .expect("warm swap");

    let calls = replacement_calls.lock().unwrap();
    // Changing the sample rate must re-arm the HackRF analog baseband filter
    // to the same window so the filter does not stay at the previous rate.
    assert!(calls.contains(&"sample_rate:4372000".to_string()));
    if let Some(bandwidth_index) = calls
      .iter()
      .position(|call| call.starts_with("tuner_bandwidth:"))
    {
      let sample_rate_index = calls
        .iter()
        .position(|call| call.starts_with("sample_rate:"));
      assert!(
        sample_rate_index < Some(bandwidth_index),
        "baseband filter must be applied after the sample rate change"
      );
    }
  }

  #[test]
  fn cold_swap_preserves_the_runtime_sample_rate_for_mock_fallback() {
    let first = RecordingDevice {
      sample_rate: 3_200_000,
      max_sample_rate: 20_000_000,
      ..Default::default()
    };
    let mut processor =
      SdrProcessor::with_device(Box::new(first)).expect("processor");
    processor
      .apply_settings(SdrProcessorSettings {
        sample_rate: Some(4_372_000),
        ..Default::default()
      })
      .expect("runtime Whole Channel rate");

    let replacement = RecordingDevice {
      sample_rate: 2_000_000,
      max_sample_rate: 20_000_000,
      ..Default::default()
    };
    let replacement_calls = replacement.calls.clone();

    processor
      .swap_device(Box::new(replacement))
      .expect("cold fallback swap");

    assert!(replacement_calls
      .lock()
      .unwrap()
      .contains(&"sample_rate:4372000".to_string()));
  }

  #[test]
  fn cleanup_releases_the_current_device_before_a_replacement_open() {
    let device = RecordingDevice::default();
    let calls = device.calls.clone();
    let mut processor =
      SdrProcessor::with_device(Box::new(device)).expect("processor");
    calls.lock().unwrap().clear();

    processor.cleanup().expect("cleanup current device");

    assert!(calls.lock().unwrap().contains(&"cleanup".to_string()));
  }

  #[test]
  fn apply_settings_promotes_hackrf_one_fps_to_logical_max_frame_rate() {
    let device = RecordingDevice {
      sample_rate: 3_200_000,
      max_sample_rate: 20_000_000,
      ..Default::default()
    };
    let mut processor =
      SdrProcessor::with_device(Box::new(device)).expect("processor");

    processor
      .apply_settings(SdrProcessorSettings {
        fft_size: Some(262_144),
        frame_rate: Some(1),
        sample_rate: Some(3_200_000),
        ..Default::default()
      })
      .expect("apply settings");

    assert_eq!(processor.display_frame_rate, 12);
  }

  #[test]
  fn usb_sdrs_are_retired_synchronously_before_replacement_opens() {
    assert!(should_retire_device_synchronously("rtl-sdr"));
    assert!(should_retire_device_synchronously("hackrf_one"));
    assert!(!should_retire_device_synchronously("mock_apt"));
  }

  #[test]
  fn failed_usb_standby_keeps_the_current_device_for_retry() {
    let current = RecordingDevice {
      kind: Some("hackrf_one"),
      standby_error: true,
      ..Default::default()
    };
    let mut processor =
      SdrProcessor::with_device(Box::new(current)).expect("processor");

    let result = processor.swap_device(Box::new(RecordingDevice::default()));

    assert!(result.is_err());
    assert_eq!(processor.device_type(), "hackrf_one");
  }

  #[test]
  fn test_swap_device_does_not_block_on_hanging_standby() {
    struct HangingDevice;
    impl SdrDevice for HangingDevice {
      fn device_type(&self) -> &'static str {
        "hanging_device"
      }
      fn get_device_info(&self) -> String {
        "Hanging Device".to_string()
      }
      fn initialize(&mut self) -> Result<()> {
        Ok(())
      }
      fn enter_standby(&mut self) -> Result<()> {
        std::thread::sleep(std::time::Duration::from_secs(10));
        Ok(())
      }
      fn is_ready(&self) -> bool {
        true
      }
      fn read_samples(&mut self, fft_size: usize) -> Result<RawSamples> {
        Ok(RawSamples {
          data: vec![0; fft_size * 2],
          sample_encoding: Default::default(),
          sample_rate: 1_000_000,
          spectrum_iq_data: None,
          spectrum_ppm_correction: None,
        })
      }
      fn set_sample_rate(&mut self, _rate: u32) -> Result<()> {
        Ok(())
      }
      fn set_center_frequency(&mut self, _freq: u32) -> Result<()> {
        Ok(())
      }
      fn set_gain(&mut self, _gain: f64) -> Result<()> {
        Ok(())
      }
      fn set_ppm(&mut self, _ppm: i32) -> Result<()> {
        Ok(())
      }
      fn set_tuner_agc(&mut self, _enabled: bool) -> Result<()> {
        Ok(())
      }
      fn set_rtl_agc(&mut self, _enabled: bool) -> Result<()> {
        Ok(())
      }
      fn set_offset_tuning(&mut self, _enabled: bool) -> Result<()> {
        Ok(())
      }
      fn set_tuner_bandwidth(&mut self, _bw: u32) -> Result<()> {
        Ok(())
      }
      fn set_direct_sampling(&mut self, _mode: u8) -> Result<()> {
        Ok(())
      }
      fn get_center_frequency(&self) -> u32 {
        1_000_000
      }
      fn get_sample_rate(&self) -> u32 {
        1_000_000
      }
      fn get_max_sample_rate(&mut self) -> u32 {
        1_000_000
      }
      fn reset_buffer(&mut self) -> Result<()> {
        Ok(())
      }
      fn cleanup(&mut self) -> Result<()> {
        Ok(())
      }
      fn is_healthy(&self) -> bool {
        true
      }
      fn get_error(&self) -> Option<String> {
        None
      }
    }

    let mut processor =
      SdrProcessor::with_device(Box::new(HangingDevice)).expect("processor");
    let start = std::time::Instant::now();
    processor
      .swap_device(Box::new(RecordingDevice::default()))
      .expect("swap");

    assert!(
      start.elapsed() < std::time::Duration::from_millis(500),
      "swap_device blocked on hanging enter_standby"
    );
  }
}
