//! # Software Defined Radio (SDR) Abstraction Layer
//!
//! This module provides a pluggable interface for different SDR hardware and mock implementations.
//! It allows seamless switching between real hardware (RTL-SDR or HackRF One) and simulated signals for testing.
//!
//! ## Architecture
//!
//! - `SdrDevice` trait defines the common interface for all SDR implementations
//! - `mock_apt` module provides simulated signals with configurable shapes and noise
//! - `rtlsdr` module provides real hardware interface for RTL-SDR devices
//! - `hackrf` module provides real hardware interface for HackRF One devices
//! - `processor` contains the main signal processing pipeline

use crate::signal_port::fft::types::RawSamples;
use anyhow::Result;
use serde::Serialize;
use std::sync::Arc;
#[cfg(has_hackrf)]
use std::thread;
#[cfg(has_hackrf)]
use std::time::Duration;

#[cfg(has_hackrf)]
const HACKRF_OPEN_RETRY_ATTEMPTS: usize = 5;
/// Linear backoff between HackRF open attempts. The old flat 250 ms delay
/// serialized up to a second of dead wait into every failed open; hardware
/// that needs the retry window is typically ready again within ~100 ms.
#[cfg(has_hackrf)]
const HACKRF_OPEN_RETRY_DELAY: Duration = Duration::from_millis(100);

/// HackRF TX underrun protection and recent device-side diagnostics.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TxUnderrunGuardStatus {
  pub state: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub usb_api_version: Option<u16>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub threshold_bytes: Option<u32>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub shortfalls: Option<u32>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub longest_shortfall_bytes: Option<u32>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub message: Option<String>,
}

/// A failure of the physical HackRF TX stream or its bounded recovery path.
/// Kept separate from underrun-guard capability/configuration status so a
/// dropped USB device is never mislabeled as a protection failure.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TxStreamRecoveryFailure {
  pub failure_kind: String,
  pub message: String,
}

#[derive(Clone, Debug, Default)]
pub struct TxStreamHealth {
  pub recovery_needed: bool,
  pub guard_status: Option<TxUnderrunGuardStatus>,
}

#[cfg(has_hackrf)]
fn open_hackrf_with_retry() -> Result<Box<dyn SdrDevice>> {
  let mut last_err = None;
  for attempt in 1..=HACKRF_OPEN_RETRY_ATTEMPTS {
    match crate::sdr::hackrf::HackRfDevice::open_first() {
      Ok(device) => {
        log::info!("Using HackRF One device after {} attempt(s)", attempt);
        return Ok(Box::new(device));
      }
      Err(err) => {
        last_err = Some(err);
        if attempt < HACKRF_OPEN_RETRY_ATTEMPTS {
          thread::sleep(HACKRF_OPEN_RETRY_DELAY);
        }
      }
    }
  }

  Err(
    last_err
      .unwrap_or_else(|| anyhow::anyhow!("Failed to open HackRF One device")),
  )
}

/// Common interface for all SDR device implementations
pub trait SdrDevice: Send {
  /// Device type identifier
  fn device_type(&self) -> &'static str;

  /// Get a formatted device info string
  fn get_device_info(&self) -> String;

  /// Initialize the device and prepare for operation
  fn initialize(&mut self) -> Result<()>;

  /// Suspend sample transfers while retaining the open device handle.
  fn enter_standby(&mut self) -> Result<()> {
    Ok(())
  }

  /// Check if device is ready for reading
  fn is_ready(&self) -> bool;

  /// Read IQ samples from the device
  fn read_samples(&mut self, fft_size: usize) -> Result<RawSamples>;

  /// Native component encoding used by this backend. A new high precision
  /// backend should override this and return the matching encoding with each
  /// `RawSamples` block.
  fn iq_sample_encoding(
    &self,
  ) -> crate::signal_port::fft::types::IqSampleEncoding {
    crate::signal_port::fft::types::IqSampleEncoding::default()
  }

  /// ADC precisions this backend can emit without reducing sample depth.
  fn supported_iq_bits_per_element(&self) -> Vec<u8> {
    vec![self.iq_sample_encoding().bits_per_element]
  }

  /// Enable retention of a contiguous IQ stream alongside the display path.
  ///
  /// The display path keeps only the freshest frame, which is correct for a
  /// real-time waterfall but leaves a hole at every frame boundary. Consumers
  /// that need an unbroken timeline, such as audio demodulation, enable this
  /// tap. Devices without a streaming reader default to a no-op.
  fn set_audio_iq_tap_enabled(&mut self, _enabled: bool) {}

  /// Take the contiguous IQ retained since the last call, if the tap is active.
  fn take_audio_iq(&mut self) -> Option<audio_iq_tap::AudioIqBlock> {
    None
  }

  fn transmit_iq(&mut self, _samples: Option<&[u8]>) -> Result<()> {
    Err(anyhow::anyhow!("This SDR does not support transmission"))
  }

  /// Start or stop transmission from an immutable shared IQ payload.
  /// Devices without a zero-copy implementation use the borrowed API.
  fn transmit_iq_shared(
    &mut self,
    samples: Option<Arc<Vec<u8>>>,
  ) -> Result<()> {
    match samples {
      Some(samples) => self.transmit_iq(Some(samples.as_slice())),
      None => self.transmit_iq(None),
    }
  }

  /// Replace the active TX payload without restarting the device callback.
  /// Devices that do not support a live payload swap retain the default error.
  fn update_transmit_iq(&mut self, _samples: &[u8]) -> Result<()> {
    Err(anyhow::anyhow!("This SDR does not support live TX payload updates"))
  }

  /// Replace the active payload from an immutable shared IQ buffer.
  fn update_transmit_iq_shared(
    &mut self,
    samples: Arc<Vec<u8>>,
  ) -> Result<()> {
    self.update_transmit_iq(samples.as_slice())
  }

  /// Report physical TX underrun protection when this device supports it.
  fn tx_underrun_guard_status(&self) -> Option<TxUnderrunGuardStatus> {
    None
  }

  /// Poll TX health from a control task, never from a USB transfer callback.
  fn poll_transmit_health(&mut self) -> Option<TxStreamHealth> {
    None
  }

  /// Restart a failed TX stream once using the last accepted IQ payload.
  fn recover_transmit(&mut self) -> Result<bool> {
    Ok(false)
  }

  /// Return an owned IQ sample buffer to devices that can reuse it.
  fn recycle_read_buffer(&mut self, _buffer: Vec<u8>) {}

  /// Set sample rate in Hz
  fn set_sample_rate(&mut self, rate: u32) -> Result<()>;

  /// Set center frequency in Hz
  fn set_center_frequency(&mut self, freq: u32) -> Result<()>;

  /// Set center frequency while the device is serving live RX frames.
  ///
  /// Devices with a continuous retune-safe reader can use the normal setter;
  /// devices whose native API requires RX standby may override this hook to
  /// stop and restart their reader without making the acquisition worker
  /// guess at hardware-specific sequencing.
  fn set_center_frequency_live(&mut self, freq: u32) -> Result<()> {
    self.set_center_frequency(freq)
  }

  /// Set tuner gain in dB
  fn set_gain(&mut self, gain: f64) -> Result<()>;

  /// Set HackRF LNA gain in dB.
  /// Defaults to a no-op for devices that do not expose split gain controls.
  fn set_lna_gain(&mut self, _gain: f64) -> Result<()> {
    Ok(())
  }

  /// Set HackRF VGA gain in dB.
  /// Defaults to a no-op for devices that do not expose split gain controls.
  fn set_vga_gain(&mut self, _gain: f64) -> Result<()> {
    Ok(())
  }

  /// Enable/disable the HackRF RF amplifier.
  /// Defaults to a no-op for devices that do not expose an RF amp control.
  fn set_amp_enable(&mut self, _enabled: bool) -> Result<()> {
    Ok(())
  }

  /// Set frequency correction in PPM
  fn set_ppm(&mut self, ppm: i32) -> Result<()>;

  /// Enable the software correction stage for devices whose continuous IQ
  /// reader owns an ingress processor (currently RTL-SDR only).
  fn set_software_ppm_correction(&mut self, _ppm: Option<i32>) -> Result<()> {
    Ok(())
  }

  /// Reset phase/resampler state after a receive discontinuity.
  fn reset_ppm_correction(&mut self) {}

  /// Enable/disable tuner AGC
  fn set_tuner_agc(&mut self, enabled: bool) -> Result<()>;

  /// Enable/disable RTL AGC
  fn set_rtl_agc(&mut self, enabled: bool) -> Result<()>;

  /// Enable/disable offset tuning
  fn set_offset_tuning(&mut self, enabled: bool) -> Result<()>;

  /// Set tuner bandwidth in Hz (0 = auto)
  fn set_tuner_bandwidth(&mut self, bw: u32) -> Result<()>;

  /// Set direct sampling mode (0 = off, 1 = I, 2 = Q)
  fn set_direct_sampling(&mut self, mode: u8) -> Result<()>;

  /// Get current center frequency
  fn get_center_frequency(&self) -> u32;

  /// Get current sample rate
  fn get_sample_rate(&self) -> u32;

  /// Get the maximum supported sample rate.
  /// Defaults to the current sample rate for devices that do not expose a ceiling.
  fn get_max_sample_rate(&mut self) -> u32 {
    self.get_sample_rate()
  }

  /// Flush software-side sample buffers (overflow + async queue) without
  /// touching the hardware. Called after frequency hops to discard stale
  /// samples from the previous tuning / PLL settling period.
  fn flush_read_queue(&mut self) {}

  /// Reset device buffers
  fn reset_buffer(&mut self) -> Result<()>;

  /// Cleanup resources
  fn cleanup(&mut self) -> Result<()>;

  /// Check if the device is still healthy (e.g. hasn't been unplugged).
  ///
  /// # Hotplug Contract
  ///
  /// Implementations return `false` on **any** sign of trouble (null handle,
  /// dead thread, USB error). This is intentionally aggressive — the caller
  /// is responsible for **debouncing** multiple consecutive failures before
  /// deciding to abandon the device and fall back to mock.
  fn is_healthy(&self) -> bool;

  /// Check if the device is actively streaming/receiving samples (Rx active)
  fn is_rx_active(&self) -> bool {
    false
  }

  /// Return the driver's serial string, or empty when unavailable.
  ///
  /// This is not guaranteed to be a unique hardware identity: RTL-SDRs often
  /// expose a shared default USB descriptor such as `00000001`, while virtual
  /// devices may expose a fixed placeholder. Callers should not assume every
  /// non-empty value is a per-unit serial number.
  fn get_serial_number(&self) -> String {
    String::new()
  }

  /// Get the device manufacturer string (empty string if unavailable)
  fn get_manufacturer(&self) -> String {
    String::new()
  }

  /// Get the device product string (empty string if unavailable)
  fn get_product(&self) -> String {
    String::new()
  }

  fn get_firmware_version(&self) -> Option<String> {
    None
  }

  /// Get the last error message if any
  fn get_error(&self) -> Option<String>;
}

/// Device factory for creating SDR instances
pub struct SdrDeviceFactory;

impl SdrDeviceFactory {
  /// Create the appropriate SDR device based on availability
  pub fn create_device() -> Result<Box<dyn SdrDevice>> {
    if crate::sdr::hotplug::simulated_hardware_present() {
      log::info!("Using simulated RTL-SDR hardware profile");
      return Ok(Box::new(
        crate::sdr::mock_apt::MockAptDevice::new_simulated_rtl_sdr(),
      ));
    }
    // Prefer opening the device that is physically connected according to USB snapshots.
    let snapshots =
      match crate::sdr::hotplug::scan_supported_usb_device_snapshots() {
        Ok(s) => s,
        Err(_) => Vec::new(),
      };

    #[cfg(has_hackrf)]
    let has_hackrf_connected =
      snapshots.iter().any(|s| s.device_type == "hackrf_one");
    let has_rtlsdr_connected =
      snapshots.iter().any(|s| s.device_type == "rtl-sdr");

    #[cfg(has_hackrf)]
    {
      if has_hackrf_connected {
        if let Ok(device) = open_hackrf_with_retry() {
          return Ok(device);
        }
      }
    }

    if has_rtlsdr_connected {
      if let Ok(device) = crate::sdr::rtlsdr::RtlSdrDevice::open_first() {
        log::info!("Using RTL-SDR device");
        return Ok(Box::new(device));
      }
    }

    // If snapshots scan is inconclusive or both are listed, try to open HackRF then RTL-SDR
    #[cfg(has_hackrf)]
    {
      if let Ok(device) = open_hackrf_with_retry() {
        return Ok(device);
      }
    }

    match crate::sdr::rtlsdr::RtlSdrDevice::open_first() {
      Ok(device) => {
        log::info!("Using RTL-SDR device");
        Ok(Box::new(device))
      }
      Err(_) => Self::create_mock_fallback_device(),
    }
  }

  /// Force creation of a mock APT device
  pub fn create_mock_device() -> Box<dyn SdrDevice> {
    log::info!(
      "Creating mock APT SDR device with fixed seed for visual continuity"
    );
    // Use a fixed seed so frequencies stay aligned when swapping away and back
    Box::new(crate::sdr::mock_apt::MockAptDevice::new_with_seed(0x0A97))
  }

  /// Force creation of an RTL-SDR device (will error if none available)
  pub fn create_rtlsdr_device() -> Result<Box<dyn SdrDevice>> {
    let device = crate::sdr::rtlsdr::RtlSdrDevice::open_first()?;
    log::info!("Using RTL-SDR device");
    Ok(Box::new(device))
  }

  /// Force creation of a HackRF One device (will error if none available)
  #[cfg(has_hackrf)]
  pub fn create_hackrf_device() -> Result<Box<dyn SdrDevice>> {
    open_hackrf_with_retry()
  }

  #[cfg(not(has_hackrf))]
  pub fn create_hackrf_device() -> Result<Box<dyn SdrDevice>> {
    Err(anyhow::anyhow!(
      "HackRF One support not enabled at build time"
    ))
  }

  fn create_mock_fallback_device() -> Result<Box<dyn SdrDevice>> {
    log::info!(
      "No RTL-SDR or HackRF One device found, using mock APT implementation"
    );
    Ok(Box::new(crate::sdr::mock_apt::MockAptDevice::new()))
  }
}

pub mod audio_iq_tap;
pub mod hackrf;
pub mod hotplug;
pub mod mock_apt;
pub mod processor;
pub mod rtlsdr;

// Re-export common types
pub use processor::SdrProcessor;
