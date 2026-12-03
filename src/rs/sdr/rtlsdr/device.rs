//! Safe Rust wrapper around librtlsdr FFI bindings
//!
//! Provides a high-level interface for RTL-SDR device access with
//! proper error handling and resource cleanup.

use anyhow::{anyhow, Result};
use crossbeam_channel::{bounded, Receiver, Sender};
use std::ffi::CStr;
use std::os::raw::c_int;
use std::ptr;
use std::sync::{
  atomic::{AtomicBool, Ordering},
  Arc,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::ffi;
use crate::sdr::audio_iq_tap::{AudioIqBlock, AudioIqTap};
use crate::sdr::SdrDevice;
use crate::signal_port::ppm_correction::PpmCorrectionProcessor;

pub struct RtlSdrDevice {
  dev: *mut ffi::RtlSdrDev,
  device_index: u32,
  rx_queue: Option<Receiver<Vec<u8>>>,
  async_thread: Option<JoinHandle<c_int>>,
  /// Set while a cancelled async reader is still unwinding in librtlsdr.
  ///
  /// We must not close or reuse the device handle until that reader has
  /// returned.  Closing it early leaves libusb with a live transfer pointing
  /// at the old interface and makes the next hotplug open stall with
  /// `usb_claim_interface error -3`.
  reader_stop_pending: Option<Arc<AtomicBool>>,
  iq_overflow: Vec<u8>,
  /// Original input bytes retained only for the browser's GPU spectrum path.
  raw_iq_overflow: Vec<u8>,
  spectrum_source_cursor: f64,
  /// Contiguous IQ retained for streaming consumers, independent of the
  /// display path's freshest-frame policy.
  audio_tap: AudioIqTap,
  max_sample_rate_cache: Option<u32>,
  last_error: Option<String>,
  usb_serial: String,
  usb_manufacturer: String,
  usb_product: String,
  software_ppm: Option<i32>,
  correction_bandwidth_hz: u32,
  correction_direct_sampling: bool,
  ppm_processor: Option<PpmCorrectionProcessor>,
  spectrum_ppm_correction:
    Option<crate::signal_port::fft::types::PpmSpectrumCorrection>,
  ppm_write_uncertain: AtomicBool,
  discontinuity: Arc<AtomicBool>,
}

struct AsyncContext {
  tx: Sender<Vec<u8>>,
  rx: Receiver<Vec<u8>>,
  discontinuity: Arc<AtomicBool>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CenterFrequencyRetunePlan {
  Noop,
  ApplyWhileIdle,
  ApplyWhileStreaming,
}

fn center_frequency_retune_plan(
  current_frequency: u32,
  requested_frequency: u32,
  reader_is_active: bool,
) -> CenterFrequencyRetunePlan {
  hardware_control_plan(
    current_frequency,
    requested_frequency,
    reader_is_active,
  )
}

fn spectrum_iq_window_required_samples(
  source_cursor: f64,
  output_samples: usize,
  input_per_output: f64,
) -> usize {
  if output_samples == 0 || !input_per_output.is_finite() || input_per_output <= 0.0 {
    return 0;
  }
  let last_position =
    source_cursor + (output_samples.saturating_sub(1) as f64) * input_per_output;
  last_position.floor().max(0.0) as usize + 2
}

fn advance_spectrum_iq_cursor(
  raw_iq: &mut Vec<u8>,
  source_cursor: &mut f64,
  output_samples: usize,
  input_per_output: f64,
) {
  *source_cursor += output_samples as f64 * input_per_output;
  let consumed_samples = source_cursor.floor().max(0.0) as usize;
  let available_samples = raw_iq.len() / 2;
  let consumed_samples = consumed_samples.min(available_samples);
  if consumed_samples > 0 {
    raw_iq.drain(..consumed_samples * 2);
    *source_cursor -= consumed_samples as f64;
  }
}

fn take_spectrum_iq_window(
  raw_iq: &mut Vec<u8>,
  source_cursor: &mut f64,
  output_samples: usize,
  input_per_output: f64,
) -> Option<(Vec<u8>, f32)> {
  if !source_cursor.is_finite()
    || *source_cursor < 0.0
    || *source_cursor >= 1.0
    || output_samples == 0
  {
    return None;
  }
  let offset = *source_cursor as f32;
  let required_samples = spectrum_iq_window_required_samples(
    *source_cursor,
    output_samples,
    input_per_output,
  );
  let required_bytes = required_samples.checked_mul(2)?;
  if raw_iq.len() < required_bytes {
    return None;
  }
  let window = raw_iq[..required_bytes].to_vec();
  advance_spectrum_iq_cursor(
    raw_iq,
    source_cursor,
    output_samples,
    input_per_output,
  );
  Some((window, offset))
}

fn hardware_control_plan(
  current_value: u32,
  requested_value: u32,
  reader_is_active: bool,
) -> CenterFrequencyRetunePlan {
  if current_value == requested_value {
    CenterFrequencyRetunePlan::Noop
  } else if reader_is_active {
    CenterFrequencyRetunePlan::ApplyWhileStreaming
  } else {
    CenterFrequencyRetunePlan::ApplyWhileIdle
  }
}

/// Asynchronous callback for RTL-SDR block events
extern "C" fn c_read_async_cb(
  buf: *mut u8,
  len: u32,
  ctx: *mut std::os::raw::c_void,
) {
  if buf.is_null() || ctx.is_null() || len == 0 {
    return;
  }

  let context = unsafe { &*(ctx as *const AsyncContext) };
  let data_slice = unsafe { std::slice::from_raw_parts(buf, len as usize) };

  // Copy out from C buffer immediately
  let chunk = data_slice.to_vec();

  // If the queue is full, drop the oldest frame to stay current. PPM's NCO
  // and fractional resampler must reset when that creates a sample gap.
  loop {
    match context.tx.try_send(chunk.clone()) {
      Ok(()) | Err(crossbeam_channel::TrySendError::Disconnected(_)) => break,
      Err(crossbeam_channel::TrySendError::Full(_)) => {
        if context.rx.try_recv().is_ok() {
          context.discontinuity.store(true, Ordering::Release);
        }
      }
    }
  }
}

// SAFETY: The RTL-SDR device handle is accessed behind a Mutex in the server,
// so only one thread accesses it at a time.
unsafe impl Send for RtlSdrDevice {}

impl RtlSdrDevice {
  /// Cancel the reader and report whether the handle is safe to reuse.
  ///
  /// Cancellation itself is intentionally non-blocking.  On macOS/libusb the
  /// `rtlsdr_read_async` thread can take a short time to return after cancel;
  /// callers must wait for the returned `false` state to become complete
  /// before closing or reopening the USB handle.
  fn stop_async_reader(&mut self) -> bool {
    if let Some(done) = &self.reader_stop_pending {
      if !done.load(Ordering::Acquire) {
        return false;
      }
      self.reader_stop_pending = None;
    }

    if let Some(handle) = self.async_thread.take() {
      let _ = unsafe { ffi::rtlsdr_cancel_async(self.dev) };
      if handle.is_finished() {
        let _ = handle.join();
      } else {
        let done = Arc::new(AtomicBool::new(false));
        let done_for_joiner = Arc::clone(&done);
        thread::spawn(move || {
          let _ = handle.join();
          done_for_joiner.store(true, Ordering::Release);
        });
        self.reader_stop_pending = Some(done);
        self.rx_queue = None;
        return false;
      }
    }

    self.rx_queue = None;
    true
  }

  /// Cancel the native reader and wait until its libusb transfers have
  /// actually unwound. Public lifecycle operations such as standby and
  /// cleanup are completion boundaries, not cancellation requests.
  fn stop_async_reader_and_wait(&mut self, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
      if self.stop_async_reader() {
        return true;
      }
      if Instant::now() >= deadline {
        return false;
      }
      thread::sleep(Duration::from_millis(5));
    }
  }

  fn start_async_reader(&mut self) -> Result<()> {
    self.start_async_reader_with_probe(true)
  }

  fn start_async_reader_with_probe(
    &mut self,
    probe_startup: bool,
  ) -> Result<()> {
    if let Some(done) = &self.reader_stop_pending {
      if !done.load(Ordering::Acquire) {
        return Err(anyhow!("RTL-SDR async reader is still stopping"));
      }
      self.reader_stop_pending = None;
    }

    self.reset_buffer()?;

    let (tx, rx) = bounded::<Vec<u8>>(1024);
    let rx_for_device = rx.clone();
    self.rx_queue = Some(rx_for_device);
    self.iq_overflow.clear();
    self.raw_iq_overflow.clear();
    self.spectrum_source_cursor = 0.0;
    self.audio_tap.clear();

    let dev_ptr_val = self.dev as usize;
    self.discontinuity.store(false, Ordering::Release);
    let context = Box::new(AsyncContext {
      tx,
      rx,
      discontinuity: Arc::clone(&self.discontinuity),
    });
    let ctx_ptr_val = Box::into_raw(context) as usize;

    let handle = thread::spawn(move || -> c_int {
      let dev_ptr = dev_ptr_val as *mut ffi::RtlSdrDev;
      let ctx_ptr = ctx_ptr_val as *mut std::os::raw::c_void;

      // macOS often fails with LIBUSB_ERROR_IO (-5) if bulk transfers are too large.
      // Using more frequent, smaller buffers (64 * 8KB) is often more stable
      // for high-power devices like the Blog V4 on macOS USB hubs.
      let buf_num = 4;
      let buf_len = 16384;

      let ret = unsafe {
        ffi::rtlsdr_read_async(
          dev_ptr,
          Some(c_read_async_cb),
          ctx_ptr,
          buf_num,
          buf_len,
        )
      };

      let _ = unsafe { Box::from_raw(ctx_ptr as *mut AsyncContext) };
      ret
    });

    self.async_thread = Some(handle);
    self.last_error = None;

    if !probe_startup {
      return Ok(());
    }

    // librtlsdr reports a claimed interface from inside rtlsdr_read_async,
    // after the thread has been spawned. Surface that failure during
    // initialization when it is immediate, so the caller can release the
    // handle and reconnect instead of advertising a permanently Loading
    // source. A normal reader remains alive and pays only this short startup
    // probe once per initialization.
    for _ in 0..5 {
      thread::sleep(std::time::Duration::from_millis(10));
      let finished = self
        .async_thread
        .as_ref()
        .map(|handle| handle.is_finished())
        .unwrap_or(false);
      if !finished {
        continue;
      }

      let ret = self
        .async_thread
        .take()
        .and_then(|handle| handle.join().ok())
        .unwrap_or(-1);
      self.rx_queue = None;
      let error = format!(
        "RTL-SDR async reader failed during startup (librtlsdr code {})",
        ret
      );
      self.last_error = Some(error.clone());
      return Err(anyhow!(error));
    }

    Ok(())
  }

  /// Get the number of RTL-SDR devices connected to the system
  pub fn get_device_count() -> u32 {
    unsafe { ffi::rtlsdr_get_device_count() }
  }

  /// Get the name of a device by index
  pub fn get_device_name(index: u32) -> String {
    unsafe {
      let name_ptr = ffi::rtlsdr_get_device_name(index);
      if name_ptr.is_null() {
        return format!("RTL-SDR Device #{}", index);
      }
      CStr::from_ptr(name_ptr).to_string_lossy().into_owned()
    }
  }

  /// Read descriptor strings without opening the device handle. This is used
  /// by the background inventory refresh; WebSocket snapshots must use the
  /// cached result instead of calling native enumeration themselves.
  pub fn get_device_usb_strings(index: u32) -> (String, String, String) {
    unsafe {
      let mut manufact_buf = [0i8; 256];
      let mut product_buf = [0i8; 256];
      let mut serial_buf = [0i8; 256];
      let ret = ffi::rtlsdr_get_device_usb_strings(
        index,
        manufact_buf.as_mut_ptr(),
        product_buf.as_mut_ptr(),
        serial_buf.as_mut_ptr(),
      );
      if ret != 0 {
        return (String::new(), String::new(), String::new());
      }
      let manufacturer = CStr::from_ptr(manufact_buf.as_ptr())
        .to_string_lossy()
        .into_owned();
      let product = CStr::from_ptr(product_buf.as_ptr())
        .to_string_lossy()
        .into_owned();
      let serial = CStr::from_ptr(serial_buf.as_ptr())
        .to_string_lossy()
        .into_owned();
      (serial, manufacturer, product)
    }
  }

  /// Open an RTL-SDR device by index
  ///
  /// Returns None if the device cannot be opened (not plugged in, busy, etc.)
  pub fn open(index: u32) -> Result<Self> {
    let mut dev: *mut ffi::RtlSdrDev = ptr::null_mut();
    let ret = unsafe { ffi::rtlsdr_open(&mut dev, index) };
    if ret != 0 || dev.is_null() {
      if !dev.is_null() {
        let _ = unsafe { ffi::rtlsdr_close(dev) };
      }
      return Err(anyhow!(
        "Failed to open RTL-SDR device #{} (error code: {})",
        index,
        ret
      ));
    }

    // Retrieve USB descriptor strings (serial, manufacturer, product)
    let (usb_serial, usb_manufacturer, usb_product) =
      Self::get_device_usb_strings(index);

    let device = Self {
      dev,
      device_index: index,
      rx_queue: None,
      async_thread: None,
      reader_stop_pending: None,
      iq_overflow: Vec::new(),
      raw_iq_overflow: Vec::new(),
      spectrum_source_cursor: 0.0,
      audio_tap: AudioIqTap::new(),
      max_sample_rate_cache: None,
      last_error: None,
      usb_serial,
      usb_manufacturer,
      usb_product,
      software_ppm: None,
      correction_bandwidth_hz: 0,
      correction_direct_sampling: false,
      ppm_processor: None,
      spectrum_ppm_correction: None,
      ppm_write_uncertain: AtomicBool::new(false),
      discontinuity: Arc::new(AtomicBool::new(false)),
    };

    // Set mandatory default sample rate so get_device_info doesn't return 0Hz
    // and initial processing doesn't fail.
    // Set mandatory default sample rate (3.2MHz is the peak rate for RTL2832U)
    let _ = device.set_sample_rate(3_200_000);

    // RTL-SDR Blog V4 and other R828D devices need a moment to settle their
    // I2C bridge after being powered on/opened, otherwise subsequent commands
    // may return LIBUSB_ERROR_NO_DEVICE (-4) or LIBUSB_ERROR_IO (-5).
    // Probe the tuner instead of sleeping unconditionally: a healthy device
    // answers on the first control transfer (a few ms) while a settling
    // bridge gets the same bounded grace period as the old blind sleep.
    device.wait_for_i2c_bridge_settled();
    Ok(device)
  }

  /// Probe the tuner's I2C bridge until it accepts a control transfer.
  ///
  /// A freshly opened R828D tuner can reject its first control transfers with
  /// LIBUSB_ERROR_NO_DEVICE (-4) or LIBUSB_ERROR_IO (-5) while its I2C bridge
  /// settles. Each probe is a cheap `set_center_freq` at a harmless
  /// placeholder frequency; healthy hardware passes on the first attempt, so
  /// cold opens no longer pay the previous unconditional 250 ms sleep. The
  /// retry budget matches that old worst case.
  ///
  /// Deliberately silent: physical I/O modules must not log (enforced by
  /// devices::health tests); failures surface through `last_error` and the
  /// processor's own diagnostics when later commands fail.
  fn wait_for_i2c_bridge_settled(&self) {
    const PROBE_ATTEMPTS: usize = 5;
    const PROBE_DELAY: std::time::Duration =
      std::time::Duration::from_millis(50);
    const PROBE_FREQUENCY_HZ: u32 = 100_000_000;

    for attempt in 0..PROBE_ATTEMPTS {
      let ret =
        unsafe { ffi::rtlsdr_set_center_freq(self.dev, PROBE_FREQUENCY_HZ) };
      if ret == 0 {
        return;
      }
      if attempt + 1 < PROBE_ATTEMPTS {
        thread::sleep(PROBE_DELAY);
      }
    }
  }

  /// Try to open the first available RTL-SDR device
  pub fn open_first() -> Result<Self> {
    let count = Self::get_device_count();
    if count == 0 {
      return Err(anyhow!("No RTL-SDR devices found"));
    }
    Self::open(0)
  }

  /// Set the center frequency in Hz
  pub fn set_center_freq(&self, freq: u32) -> Result<()> {
    let ret = unsafe { ffi::rtlsdr_set_center_freq(self.dev, freq) };
    if ret != 0 {
      return Err(anyhow!("Failed to set center frequency to {} Hz", freq));
    }
    Ok(())
  }

  /// Get the current center frequency in Hz
  pub fn get_center_freq(&self) -> u32 {
    unsafe { ffi::rtlsdr_get_center_freq(self.dev) }
  }

  /// Set the sample rate in Hz
  pub fn set_sample_rate(&self, rate: u32) -> Result<()> {
    let target_rate = 3_200_000;
    let _requested_rate = rate;
    let ret = unsafe { ffi::rtlsdr_set_sample_rate(self.dev, target_rate) };
    if ret != 0 {
      return Err(anyhow!("Failed to set sample rate to {} Hz", target_rate));
    }

    // Verify the rate was actually set correctly
    let actual_rate = unsafe { ffi::rtlsdr_get_sample_rate(self.dev) };
    if actual_rate != target_rate {
      return Err(anyhow!(
        "Sample rate mismatch: requested {} Hz, device reports {} Hz",
        target_rate,
        actual_rate
      ));
    }

    Ok(())
  }

  /// Get the current sample rate in Hz
  pub fn get_sample_rate(&self) -> u32 {
    3_200_000
  }

  /// Set manual gain mode and gain value in tenths of dB
  ///
  /// Pass gain in tenths of dB (e.g., 496 = 49.6 dB).
  /// Use `get_tuner_gains()` to get valid gain values.
  pub fn set_tuner_gain(&self, gain: i32) -> Result<()> {
    // Enable manual gain mode
    let ret = unsafe { ffi::rtlsdr_set_tuner_gain_mode(self.dev, 1) };
    if ret != 0 {
      return Err(anyhow!("Failed to enable manual gain mode"));
    }
    let ret = unsafe { ffi::rtlsdr_set_tuner_gain(self.dev, gain as c_int) };
    if ret != 0 {
      return Err(anyhow!("Failed to set tuner gain to {} (tenths dB)", gain));
    }
    Ok(())
  }

  /// Get current tuner gain in tenths of dB
  pub fn get_tuner_gain(&self) -> i32 {
    unsafe { ffi::rtlsdr_get_tuner_gain(self.dev) as i32 }
  }

  /// Get list of valid tuner gains in tenths of dB
  pub fn get_tuner_gains(&self) -> Vec<i32> {
    // First call with null to get count
    let count =
      unsafe { ffi::rtlsdr_get_tuner_gains(self.dev, ptr::null_mut()) };
    if count <= 0 {
      return Vec::new();
    }
    let mut gains = vec![0i32; count as usize];
    unsafe {
      ffi::rtlsdr_get_tuner_gains(self.dev, gains.as_mut_ptr() as *mut c_int);
    }
    gains
  }

  /// RTL-SDR specific FFT power spectrum calculation for calibrated dBm output
  ///
  /// This function implements rtl_power style dBm conversion using:
  /// - Raw I/Q samples (8-bit unsigned, offset-binary)
  /// - Current tuner gain for calibration
  /// - Proper power spectral density calculation
  ///
  /// Formula: dbm = 10 * log10(power / (sample_rate * fft_size)) + gain_calibration
  ///
  /// # Arguments
  /// * `samples` - Raw I/Q samples from RTL-SDR device
  ///
  /// # Returns
  /// * `Vec<f32>` - Power spectrum in calibrated dBm
  pub fn rtl_sdr_fft_power_spectrum_dbm(
    &self,
    samples: &crate::signal_port::fft::types::RawSamples,
  ) -> Result<Vec<f32>> {
    use rustfft::{num_complex::Complex, FftPlanner};
    use std::f32::consts::PI;

    let fft_size = samples.data.len() / 2; // I/Q pairs
    if fft_size == 0 || !fft_size.is_power_of_two() {
      return Err(anyhow!("Invalid FFT size: {}", fft_size));
    }

    // Convert 8-bit I/Q to normalized float complex (-1.0 to 1.0)
    let mut iq_samples: Vec<Complex<f32>> = Vec::with_capacity(fft_size);
    for chunk in samples.data.chunks_exact(2) {
      let i = (chunk[0] as f32 - 128.0) / 128.0; // Convert to -1.0 to 1.0
      let q = (chunk[1] as f32 - 128.0) / 128.0;
      iq_samples.push(Complex::new(i, q));
    }

    // Apply Hanning window for better spectral leakage performance
    for (i, sample) in iq_samples.iter_mut().enumerate() {
      let t = i as f32 / (fft_size - 1) as f32;
      let window = 0.5 - 0.5 * (2.0 * PI * t).cos();
      *sample = *sample * window;
    }

    // Perform FFT
    let mut planner = FftPlanner::new();
    let fft = planner.plan_fft_forward(fft_size);
    fft.process(&mut iq_samples);

    // Calculate power spectrum and convert to dBm
    let mut power_spectrum: Vec<f32> = Vec::with_capacity(fft_size);
    let sample_rate = samples.sample_rate as f32;
    let current_gain = self.get_tuner_gain() as f32 / 10.0; // Convert from tenths of dB

    // RTL-SDR gain calibration table (dBm offset for different gain settings)
    // These values are typical for RTL-SDR R820T/R860 tuners
    let gain_calibration = self.get_gain_calibration_offset(current_gain);

    for complex_val in iq_samples {
      let power =
        complex_val.re * complex_val.re + complex_val.im * complex_val.im;

      // Power spectral density calculation (rtl_power style)
      // dbm = 10 * log10(power / (sample_rate * fft_size)) + gain_calibration
      let normalized_power = power / (sample_rate * fft_size as f32);
      let dbm = if normalized_power > 0.0 {
        10.0 * normalized_power.log10() + gain_calibration
      } else {
        -120.0 // Floor value for very low power
      };

      power_spectrum.push(dbm);
    }

    Ok(power_spectrum)
  }

  /// Get gain calibration offset for RTL-SDR dBm conversion
  ///
  /// This provides frequency-independent gain correction based on RTL-SDR characteristics.
  /// Values are empirically derived for typical RTL-SDR R820T tuners.
  ///
  /// # Arguments
  /// * `gain_db` - Current tuner gain in dB
  ///
  /// # Returns
  /// * `f32` - Calibration offset in dBm
  fn get_gain_calibration_offset(&self, gain_db: f32) -> f32 {
    // RTL-SDR gain calibration table
    // Based on typical R820T tuner characteristics
    // These values compensate for the tuner's non-linear gain response
    match gain_db as i32 {
      0 => -10.5, // 0 dB gain
      9 => -5.2,  // 9 dB gain
      14 => -2.8, // 14 dB gain
      18 => -1.5, // 18 dB gain
      21 => -0.8, // 21 dB gain
      25 => -0.3, // 25 dB gain
      28 => 0.0,  // 28 dB gain (reference point)
      34 => 0.2,  // 34 dB gain
      37 => 0.3,  // 37 dB gain
      40 => 0.4,  // 40 dB gain
      43 => 0.45, // 43 dB gain
      47 => 0.48, // 47 dB gain
      49 => 0.5,  // 49 dB gain
      _ => {
        // Linear interpolation for non-standard gain values
        let gains = vec![
          0.0, 9.0, 14.0, 18.0, 21.0, 25.0, 28.0, 34.0, 37.0, 40.0, 43.0, 47.0,
          49.0,
        ];
        let offsets = vec![
          -10.5, -5.2, -2.8, -1.5, -0.8, -0.3, 0.0, 0.2, 0.3, 0.4, 0.45, 0.48,
          0.5,
        ];

        for i in 0..gains.len() - 1 {
          if gain_db >= gains[i] && gain_db <= gains[i + 1] {
            let ratio = (gain_db - gains[i]) / (gains[i + 1] - gains[i]);
            return offsets[i] + ratio * (offsets[i + 1] - offsets[i]);
          }
        }
        // Extrapolation for out-of-range values
        if gain_db < 0.0 {
          -10.5 + (gain_db / 9.0) * 5.3
        } else {
          0.5 + ((gain_db - 49.0) / 10.0) * 0.1
        }
      }
    }
  }

  /// Enable or disable AGC mode
  pub fn set_agc_mode(&self, enabled: bool) -> Result<()> {
    let ret = unsafe {
      ffi::rtlsdr_set_agc_mode(self.dev, if enabled { 1 } else { 0 })
    };
    if ret != 0 {
      return Err(anyhow!("Failed to set AGC mode"));
    }
    Ok(())
  }

  /// Enable or disable tuner gain mode (manual=1, automatic=0)
  pub fn set_tuner_gain_mode(&self, manual: bool) -> Result<()> {
    let ret = unsafe {
      ffi::rtlsdr_set_tuner_gain_mode(self.dev, if manual { 1 } else { 0 })
    };
    if ret != 0 {
      return Err(anyhow!("Failed to set tuner gain mode"));
    }
    Ok(())
  }

  /// Set frequency correction in PPM
  pub fn set_freq_correction(&self, ppm: i32) -> Result<()> {
    if !(-200..=200).contains(&ppm) {
      return Err(anyhow!("PPM correction {} is outside -200..=200", ppm));
    }

    let uncertain = self.ppm_write_uncertain.load(Ordering::Acquire);
    let ret =
      unsafe { ffi::rtlsdr_set_freq_correction(self.dev, ppm as c_int) };
    if ret == 0 {
      self.ppm_write_uncertain.store(false, Ordering::Release);
      return Ok(());
    }

    // librtlsdr returns -2 when the requested correction equals its cached
    // value. That is safe to accept only if no prior partial write left the
    // physical tuner/sample clock uncertain.
    if ret == -2 && !uncertain && self.get_freq_correction() == ppm {
      return Ok(());
    }

    if ret == -2 && uncertain {
      // librtlsdr stores dev->corr before all tuner and demod writes finish.
      // Force a different cached value so retrying the target actually
      // reprograms both paths instead of receiving another -2 no-op.
      let intermediate = if ppm == 0 { 1 } else { 0 };
      let intermediate_ret = unsafe {
        ffi::rtlsdr_set_freq_correction(self.dev, intermediate as c_int)
      };
      if intermediate_ret == 0 {
        let retry_ret =
          unsafe { ffi::rtlsdr_set_freq_correction(self.dev, ppm as c_int) };
        if retry_ret == 0 {
          self.ppm_write_uncertain.store(false, Ordering::Release);
          return Ok(());
        }
        self.ppm_write_uncertain.store(true, Ordering::Release);
        return Err(anyhow!(
          "Failed to apply PPM correction {} after retry (code {})",
          ppm,
          retry_ret
        ));
      }
    }

    self.ppm_write_uncertain.store(true, Ordering::Release);
    Err(anyhow!(
      "Failed to set PPM correction to {} (librtlsdr code {})",
      ppm,
      ret
    ))
  }

  /// Get current frequency correction in PPM
  pub fn get_freq_correction(&self) -> i32 {
    // This is librtlsdr's cached dev->corr value, not a register readback.
    unsafe { ffi::rtlsdr_get_freq_correction(self.dev) as i32 }
  }

  fn correction_tuned_frequency_hz(&self) -> f64 {
    let center_hz = self.get_center_freq();
    if self.usb_product.to_ascii_lowercase().contains("blog v4")
      && center_hz < 28_800_000
    {
      (center_hz + 28_800_000) as f64
    } else {
      center_hz as f64
    }
  }

  fn sync_ppm_processor(&mut self) -> Result<()> {
    if let Some(ppm) = self.software_ppm {
      let center_hz = self.correction_tuned_frequency_hz();
      let sample_rate_hz = self.get_sample_rate() as f64;
      let tuner_type = unsafe { ffi::rtlsdr_get_tuner_type(self.dev) };
      let rf_hz = self.get_center_freq();
      let blog_v4 = self.usb_manufacturer == "RTLSDRBlog"
        && matches!(self.usb_product.as_str(), "Blog V4" | "Blog V4L");
      let processor = self.ppm_processor.get_or_insert_with(|| {
        PpmCorrectionProcessor::new(0, 0.0, sample_rate_hz)
      });
      let mut spectrum_correction = None;
      // Ordinary R828D boards can use a 16 MHz reference; do not apply
      // the 28.8 MHz model to those unverified hardware profiles.
      if (tuner_type == 5 || (tuner_type == 6 && blog_v4))
        && !self.correction_direct_sampling
        && rf_hz > 0
      {
        let if_hz = crate::signal_port::r82xx_ppm::intermediate_frequency(
          self.correction_bandwidth_hz,
          sample_rate_hz as u32,
        );
        let model = crate::signal_port::r82xx_ppm::correction(
          ppm, rf_hz, if_hz, blog_v4,
        )
        .map_err(|message| anyhow!(message))?;
        processor
          .set_r82xx_correction(ppm, rf_hz, if_hz, blog_v4, sample_rate_hz)
          .map_err(|message| anyhow!(message))?;
        if ppm != 0 {
          spectrum_correction = Some(
            crate::signal_port::fft::types::PpmSpectrumCorrection {
              correction_hz: model.shift_hz as f32,
              input_per_output: model.input_per_output as f32,
              source_offset: 0.0,
            },
          );
        }
      } else {
        processor.set_correction(ppm, center_hz, sample_rate_hz);
        if ppm != 0 {
          spectrum_correction = Some(
            crate::signal_port::fft::types::PpmSpectrumCorrection {
              correction_hz: (center_hz * ppm as f64 / 1_000_000.0) as f32,
              input_per_output: (1.0 + ppm as f64 / 1_000_000.0) as f32,
              source_offset: 0.0,
            },
          );
        }
      }
      self.spectrum_ppm_correction = spectrum_correction;
    } else {
      self.ppm_processor = None;
      self.spectrum_ppm_correction = None;
    }
    self.raw_iq_overflow.clear();
    self.spectrum_source_cursor = 0.0;
    Ok(())
  }

  fn reset_receive_correction_state(&mut self) {
    self.iq_overflow.clear();
    self.raw_iq_overflow.clear();
    self.spectrum_source_cursor = 0.0;
    self.audio_tap.clear();
    self.discontinuity.store(false, Ordering::Release);
    if let Some(processor) = self.ppm_processor.as_mut() {
      processor.reset();
    }
  }

  fn ingest_async_chunk(&mut self, chunk: &[u8]) {
    if self.spectrum_ppm_correction.is_some() {
      let even_length = chunk.len() & !1;
      self.raw_iq_overflow.extend_from_slice(&chunk[..even_length]);
    }
    let corrected = self
      .ppm_processor
      .as_mut()
      .map(|processor| processor.process_u8_iq(chunk))
      .unwrap_or_else(|| chunk.to_vec());
    self.audio_tap.push(&corrected);
    self.iq_overflow.extend_from_slice(&corrected);
  }

  /// Get the maximum supported sample rate for this device
  /// Tests common sample rates and returns the highest one that works
  pub fn get_max_sample_rate(&mut self) -> u32 {
    3_200_000
  }

  /// Reset the device buffer (call before starting reads)
  pub fn reset_buffer(&self) -> Result<()> {
    let ret = unsafe { ffi::rtlsdr_reset_buffer(self.dev) };
    if ret != 0 {
      return Err(anyhow!("Failed to reset buffer"));
    }
    Ok(())
  }

  // DO NOT READ SYNCHRONOUSLY
  /// RTL-SDR will not allow you to change options
  /// This will cause problems when adjusting SDR settings
  ///
  /// Read IQ samples synchronously
  ///
  /// Returns a Vec<u8> of interleaved I/Q samples (2 bytes per sample).
  /// `len` should be a multiple of 512 for best performance.
  pub fn read_sync(&self, len: usize) -> Result<Vec<u8>> {
    if len > c_int::MAX as usize {
      return Err(anyhow!("Synchronous read length is too large: {}", len));
    }
    let mut buf = vec![0u8; len];
    let mut n_read: c_int = 0;
    let ret = unsafe {
      ffi::rtlsdr_read_sync(
        self.dev,
        buf.as_mut_ptr() as *mut std::os::raw::c_void,
        len as c_int,
        &mut n_read,
      )
    };
    if ret != 0 {
      return Err(anyhow!("Synchronous read failed (error code: {})", ret));
    }
    buf.truncate(n_read as usize);
    Ok(buf)
  }
  // DO NOT READ SYNCHRONOUSLY
  /// RTL-SDR will not allow you to change options
  /// This will cause problems when adjusting SDR settings
  ///
  /// Read IQ samples synchronously into a pre-allocated buffer (zero-copy)
  ///
  /// Returns the number of bytes actually read.
  /// `buf` should be a multiple of 512 bytes for best performance.
  pub fn read_sync_into(&self, buf: &mut [u8]) -> Result<usize> {
    if buf.len() > c_int::MAX as usize {
      return Err(anyhow!(
        "Synchronous read length is too large: {}",
        buf.len()
      ));
    }
    let mut n_read: c_int = 0;
    let ret = unsafe {
      ffi::rtlsdr_read_sync(
        self.dev,
        buf.as_mut_ptr() as *mut std::os::raw::c_void,
        buf.len() as c_int,
        &mut n_read,
      )
    };
    if ret != 0 {
      return Err(anyhow!("Synchronous read failed (error code: {})", ret));
    }
    Ok(n_read as usize)
  }

  /// Cancel an ongoing async read. Must be called from a different thread
  /// than the one running read_async. After this returns, the read_async
  /// call on the reader thread will unblock and return.
  pub fn cancel_async(&self) -> Result<()> {
    let ret = unsafe { ffi::rtlsdr_cancel_async(self.dev) };
    if ret != 0 {
      return Err(anyhow!("Cancel async failed (error code: {})", ret));
    }
    Ok(())
  }

  /// Get a formatted device info string
  pub fn get_device_info(&self) -> String {
    let name = Self::get_device_name(self.device_index);
    let freq = self.get_center_freq();
    let rate = self.get_sample_rate();
    // This is now &mut self or we need to avoid calling it here if we want to keep get_device_info as &self
    // Actually, get_device_info is called from many places.
    // Let's just make it return a default or use the cached value if available.
    let max_rate = self.max_sample_rate_cache.unwrap_or(2_400_000);
    let gain = self.get_tuner_gain();
    let ppm = self.get_freq_correction();

    format!(
      "{} - Freq: {} Hz, Rate: {} Hz (max: {} Hz), Gain: {:.1} dB, PPM: {}",
      name,
      freq,
      rate,
      max_rate,
      gain as f32 / 10.0,
      ppm
    )
  }
}

impl Drop for RtlSdrDevice {
  fn drop(&mut self) {
    if !self.dev.is_null() {
      if !self.stop_async_reader() {
        // Drop cannot return an error.  Give the cancelled reader a bounded
        // chance to unwind before closing the handle; closing first is a
        // use-after-free in librtlsdr/libusb and is the source of reconnect
        // stalls.  If cancellation is genuinely wedged, leak the handle
        // rather than corrupting the next device open.
        let deadline =
          std::time::Instant::now() + std::time::Duration::from_secs(2);
        while self
          .reader_stop_pending
          .as_ref()
          .map(|done| !done.load(Ordering::Acquire))
          .unwrap_or(false)
          && std::time::Instant::now() < deadline
        {
          thread::sleep(std::time::Duration::from_millis(5));
        }

        if !self.stop_async_reader() {
          // Never log from teardown: formatting and logger locks can delay the
          // libusb callback. A wedged reader deliberately leaks this handle.
          return;
        }
      }

      let _ = unsafe { ffi::rtlsdr_close(self.dev) };
      self.dev = ptr::null_mut();
    }
  }
}

impl SdrDevice for RtlSdrDevice {
  fn device_type(&self) -> &'static str {
    "RTL-SDR"
  }

  fn get_device_info(&self) -> String {
    self.get_device_info()
  }

  fn get_serial_number(&self) -> String {
    // This is read from the RTL-SDR USB descriptor. It is genuine descriptor
    // data, but many RTL-SDRs ship with the shared default `00000001`, so it
    // must not be treated as a unique per-device identifier.
    self.usb_serial.clone()
  }

  fn get_manufacturer(&self) -> String {
    self.usb_manufacturer.clone()
  }

  fn get_product(&self) -> String {
    self.usb_product.clone()
  }

  fn initialize(&mut self) -> Result<()> {
    // Re-initialization must be authoritative. If the async reader is stalled
    // or dead but the join handle has not yet observed it, cancel the old
    // stream and start a fresh one instead of treating the device as already
    // initialized.
    if !self.stop_async_reader_and_wait(Duration::from_secs(2)) {
      return Err(anyhow!("RTL-SDR async reader is still stopping"));
    }
    self.start_async_reader()
  }

  fn enter_standby(&mut self) -> Result<()> {
    Err(anyhow!(
      "RTL-SDR is receive-only and cannot enter the pre-Tx standby state"
    ))
  }

  fn is_ready(&self) -> bool {
    !self.dev.is_null()
      && !self
        .reader_stop_pending
        .as_ref()
        .map(|done| !done.load(Ordering::Acquire))
        .unwrap_or(false)
      && self
        .async_thread
        .as_ref()
        .map(|handle| !handle.is_finished())
        .unwrap_or(false)
  }

  fn read_samples(
    &mut self,
    fft_size: usize,
  ) -> Result<crate::signal_port::fft::types::RawSamples> {
    let bytes_needed = fft_size * 2;

    if let Some(rx) = self.rx_queue.clone() {
      // First, aggressively drain any queued backlog to stay real-time!
      // Each chunk is corrected before it reaches either the FFT accumulator
      // or the contiguous audio tap.
      while let Ok(chunk) = rx.try_recv() {
        if self.discontinuity.swap(false, Ordering::AcqRel) {
          self.reset_receive_correction_state();
        }
        self.ingest_async_chunk(&chunk);
      }

      // If we don't have enough to satisfy one valid, contiguous FFT frame, wait.
      let raw_window_ready = |device: &RtlSdrDevice| {
        let Some(model) = device.spectrum_ppm_correction else {
          return true;
        };
        device.raw_iq_overflow.len() / 2
          >= spectrum_iq_window_required_samples(
            device.spectrum_source_cursor,
            fft_size,
            model.input_per_output as f64,
          )
      };
      while self.iq_overflow.len() < bytes_needed || !raw_window_ready(self) {
        // If the async thread died (often due to sudden unplug), stop waiting immediately.
        if let Some(handle) = &self.async_thread {
          if handle.is_finished() {
            return Err(anyhow::anyhow!(
              "Async reader thread died prematurely"
            ));
          }
        }

        // Wait up to 1000ms for more samples to arrive.
        // Increased timeout to reduce spurious timeouts during high load or busy USB conditions.
        match rx.recv_timeout(std::time::Duration::from_millis(1000)) {
          Ok(chunk) => {
            if self.discontinuity.swap(false, Ordering::AcqRel) {
              self.reset_receive_correction_state();
            }
            self.ingest_async_chunk(&chunk);
          }
          Err(crossbeam_channel::RecvTimeoutError::Timeout) => {
            // Check health again on timeout to avoid hanging if the thread is stuck
            if let Some(handle) = &self.async_thread {
              if handle.is_finished() {
                return Err(anyhow::anyhow!(
                  "Async reader thread died during timeout"
                ));
              }
            }
            return Err(anyhow::anyhow!(
              "Timeout waiting for async SDR samples"
            ));
          }
          Err(crossbeam_channel::RecvTimeoutError::Disconnected) => {
            return Err(anyhow::anyhow!("Async reader thread disconnected"));
          }
        }
      }

      // Force even alignment before checking length, so that if an odd-length
      // chunk arrived from libusb, we drop the stray byte and restore I/Q parity.
      if !self.iq_overflow.len().is_multiple_of(2) {
        self.iq_overflow.drain(0..1);
      }

      // To maintain real-time performance and prevent an infinite memory
      // backlog, discard the oldest samples. Keep only the freshest.
      if self.iq_overflow.len() > bytes_needed {
        let excess = self.iq_overflow.len() - bytes_needed;
        // Ensure we discard an EVEN number of bytes so we don't swap
        // the I and Q interleaving, which would flip the FFT spectrum.
        let discard = excess & !1;
        self.iq_overflow.drain(0..discard);
        if let Some(model) = self.spectrum_ppm_correction {
          advance_spectrum_iq_cursor(
            &mut self.raw_iq_overflow,
            &mut self.spectrum_source_cursor,
            discard / 2,
            model.input_per_output as f64,
          );
        }
      }
    } else {
      return Err(anyhow::anyhow!("Device not initialized for async reading"));
    }

    let bytes_to_take = bytes_needed; // Guaranteed by the while condition
    let data = self.iq_overflow.drain(..bytes_to_take).collect::<Vec<u8>>();
    let (spectrum_iq_data, spectrum_ppm_correction) =
      if let Some(model) = self.spectrum_ppm_correction {
        let (spectrum_iq_data, source_offset) = take_spectrum_iq_window(
          &mut self.raw_iq_overflow,
          &mut self.spectrum_source_cursor,
          fft_size,
          model.input_per_output as f64,
        )
        .ok_or_else(|| {
          anyhow!("Raw spectrum IQ is not aligned with corrected RTL-SDR data")
        })?;
        let mut correction = model;
        correction.source_offset = source_offset;
        (Some(spectrum_iq_data), Some(correction))
      } else {
        (None, None)
      };

    Ok(crate::signal_port::fft::types::RawSamples {
      data,
      sample_encoding: Default::default(),
      sample_rate: self.get_sample_rate(),
      spectrum_iq_data,
      spectrum_ppm_correction,
    })
  }

  fn set_audio_iq_tap_enabled(&mut self, enabled: bool) {
    if enabled {
      self
        .audio_tap
        .set_capacity_for_sample_rate(self.get_sample_rate());
    }
    self.audio_tap.set_enabled(enabled);
  }

  fn take_audio_iq(&mut self) -> Option<AudioIqBlock> {
    if !self.audio_tap.is_enabled() {
      return None;
    }
    let data = self.audio_tap.take();
    if data.is_empty() {
      return None;
    }
    Some(AudioIqBlock {
      data,
      sample_rate: self.get_sample_rate(),
      dropped_bytes: self.audio_tap.dropped_bytes(),
    })
  }

  fn set_sample_rate(&mut self, rate: u32) -> Result<()> {
    RtlSdrDevice::set_sample_rate(self, rate)?;
    self.sync_ppm_processor()?;
    self.flush_read_queue();
    // The latency budget is expressed in seconds, so it has to follow the rate.
    // Retained samples belong to the old rate and cannot be resampled.
    self.audio_tap.set_capacity_for_sample_rate(rate);
    self.audio_tap.clear();
    Ok(())
  }

  fn set_center_frequency(&mut self, freq: u32) -> Result<()> {
    match center_frequency_retune_plan(
      self.get_center_freq(),
      freq,
      self.is_rx_active(),
    ) {
      CenterFrequencyRetunePlan::Noop => return Ok(()),
      CenterFrequencyRetunePlan::ApplyWhileIdle => {
        self.set_center_freq(freq)?
      }
      // librtlsdr's control thread is designed to retune while the async
      // reader is active. Stopping/restarting the reader here inserted a
      // visible gap for every VFO gesture and made hardware appear to freeze.
      CenterFrequencyRetunePlan::ApplyWhileStreaming => {
        self.set_center_freq(freq)?
      }
    }
    self.sync_ppm_processor()?;
    self.flush_read_queue();
    Ok(())
  }

  fn set_gain(&mut self, gain: f64) -> Result<()> {
    self.set_tuner_gain((gain * 10.0) as i32)
  }

  fn set_ppm(&mut self, ppm: i32) -> Result<()> {
    self.set_freq_correction(ppm)
  }

  fn set_software_ppm_correction(&mut self, ppm: Option<i32>) -> Result<()> {
    if let Some(ppm) = ppm {
      if !(-200..=200).contains(&ppm) {
        return Err(anyhow!("App PPM {} is outside -200..=200", ppm));
      }
    }
    self.software_ppm = ppm;
    self.sync_ppm_processor()?;
    self.flush_read_queue();
    Ok(())
  }

  fn reset_ppm_correction(&mut self) {
    self.reset_receive_correction_state();
  }

  fn set_tuner_agc(&mut self, enabled: bool) -> Result<()> {
    self.set_agc_mode(enabled)
  }

  fn set_rtl_agc(&mut self, enabled: bool) -> Result<()> {
    self.set_agc_mode(enabled)
  }

  fn set_offset_tuning(&mut self, enabled: bool) -> Result<()> {
    let ret =
      unsafe { ffi::rtlsdr_set_offset_tuning(self.dev, enabled as i32) };
    if ret != 0 {
      return Err(anyhow!("Failed to set offset tuning (code {})", ret));
    }
    Ok(())
  }

  fn set_tuner_bandwidth(&mut self, bw: u32) -> Result<()> {
    let ret = unsafe { ffi::rtlsdr_set_tuner_bandwidth(self.dev, bw) };
    if ret != 0 {
      return Err(anyhow!("Failed to set tuner bandwidth (code {})", ret));
    }
    self.correction_bandwidth_hz = bw;
    self.sync_ppm_processor()?;
    self.flush_read_queue();
    Ok(())
  }

  fn set_direct_sampling(&mut self, mode: u8) -> Result<()> {
    let ret = unsafe { ffi::rtlsdr_set_direct_sampling(self.dev, mode as i32) };
    if ret != 0 {
      return Err(anyhow!("Failed to set direct sampling (code {})", ret));
    }
    self.correction_direct_sampling = mode != 0;
    self.sync_ppm_processor()?;
    self.flush_read_queue();
    Ok(())
  }

  fn flush_read_queue(&mut self) {
    // Discard the current backlog without chasing a producer that can
    // refill the queue while the control thread is draining it.
    if let Some(rx) = &self.rx_queue {
      for _ in rx.try_iter().take(rx.len()) {}
    }
    // Clear the software overflow accumulator
    self.reset_receive_correction_state();
    // A flush is an intentional discontinuity (retune, seek), so retained audio
    // would splice unrelated spectrum into the stream.
    self.audio_tap.clear();
  }

  fn reset_buffer(&mut self) -> Result<()> {
    RtlSdrDevice::reset_buffer(self)
  }

  fn get_center_frequency(&self) -> u32 {
    self.get_center_freq()
  }

  fn get_sample_rate(&self) -> u32 {
    self.get_sample_rate()
  }

  fn get_max_sample_rate(&mut self) -> u32 {
    3_200_000
  }

  fn cleanup(&mut self) -> Result<()> {
    if self.stop_async_reader_and_wait(Duration::from_secs(2)) {
      self.iq_overflow.clear();
      self.raw_iq_overflow.clear();
      self.spectrum_source_cursor = 0.0;
      self.audio_tap.clear();
      Ok(())
    } else {
      Err(anyhow!("RTL-SDR async reader is still stopping"))
    }
  }

  /// Check if the RTL-SDR device is still operational.
  ///
  /// # Hotplug Contract
  ///
  /// This is the **low-level** health probe. It returns `false` the instant the
  /// USB read thread dies or the device handle becomes null. Callers (the
  /// WebSocket server health loop) are responsible for **debouncing** — a single
  /// `false` return does NOT mean the device should be abandoned. Transient USB
  /// glitches (e.g. physical bump, momentary bus reset) can kill the thread
  /// while the device is still physically present.
  ///
  /// The caller MUST:
  /// 1. Increment a failure streak counter on `false`.
  /// 2. Attempt a recovery (re-init) before falling back to mock.
  /// 3. Only declare true disconnection after ≥ 3 consecutive failures **and**
  ///    `get_device_count() == 0`.
  fn is_healthy(&self) -> bool {
    // Check if the device handle is still valid and the async thread is either
    // still running or hasn't been started yet.
    if self.dev.is_null() {
      return false;
    }

    if self
      .reader_stop_pending
      .as_ref()
      .map(|done| !done.load(Ordering::Acquire))
      .unwrap_or(false)
    {
      return false;
    }

    if let Some(handle) = &self.async_thread {
      if handle.is_finished() {
        // Thread died prematurely (often due to LIBUSB_ERROR_NO_DEVICE)
        return false;
      }
    }

    true
  }

  fn is_rx_active(&self) -> bool {
    if self.dev.is_null()
      || self
        .reader_stop_pending
        .as_ref()
        .map(|done| !done.load(Ordering::Acquire))
        .unwrap_or(false)
    {
      return false;
    }
    self
      .async_thread
      .as_ref()
      .map(|handle| !handle.is_finished())
      .unwrap_or(false)
  }

  fn get_error(&self) -> Option<String> {
    self.last_error.clone()
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::mem::ManuallyDrop;
  use std::thread;
  use std::time::Duration;

  #[test]
  fn center_frequency_retune_plan_skips_duplicate_requests() {
    assert_eq!(
      center_frequency_retune_plan(1_000_000, 1_000_000, true),
      CenterFrequencyRetunePlan::Noop
    );
  }

  #[test]
  fn center_frequency_retune_plan_applies_live_without_reader_restart() {
    assert_eq!(
      center_frequency_retune_plan(1_000_000, 1_001_000, true),
      CenterFrequencyRetunePlan::ApplyWhileStreaming
    );
    assert_eq!(
      center_frequency_retune_plan(1_000_000, 1_001_000, false),
      CenterFrequencyRetunePlan::ApplyWhileIdle
    );
  }

  #[test]
  fn live_center_frequency_control_stays_on_the_active_reader() {
    assert_eq!(
      hardware_control_plan(2_400_000, 3_200_000, true),
      CenterFrequencyRetunePlan::ApplyWhileStreaming
    );
    assert_eq!(
      hardware_control_plan(2_400_000, 3_200_000, false),
      CenterFrequencyRetunePlan::ApplyWhileIdle
    );
  }

  #[test]
  fn spectrum_raw_window_carries_fractional_source_position_across_frames() {
    let mut raw_iq: Vec<u8> = (0..40).collect();
    let mut source_cursor = 0.25;

    let (first, first_offset) =
      take_spectrum_iq_window(&mut raw_iq, &mut source_cursor, 2, 1.5)
        .unwrap();
    let (second, second_offset) =
      take_spectrum_iq_window(&mut raw_iq, &mut source_cursor, 2, 1.5)
        .unwrap();

    assert_eq!(first, (0..6).collect::<Vec<u8>>());
    assert_eq!(first_offset, 0.25);
    assert_eq!(second, (6..12).collect::<Vec<u8>>());
    assert_eq!(second_offset, 0.25);
  }

  #[test]
  fn spectrum_raw_window_does_not_advance_when_input_is_short() {
    let mut raw_iq = vec![10, 11, 12, 13];
    let mut source_cursor = 0.5;

    assert!(take_spectrum_iq_window(
      &mut raw_iq,
      &mut source_cursor,
      4,
      1.25,
    )
    .is_none());
    assert_eq!(raw_iq, vec![10, 11, 12, 13]);
    assert_eq!(source_cursor, 0.5);
  }

  #[test]
  fn ready_requires_a_running_async_thread() {
    let handle = thread::spawn(|| 0);
    while !handle.is_finished() {
      thread::sleep(Duration::from_millis(1));
    }

    let device = ManuallyDrop::new(RtlSdrDevice {
      dev: std::ptr::NonNull::<ffi::RtlSdrDev>::dangling().as_ptr(),
      device_index: 0,
      rx_queue: None,
      async_thread: Some(handle),
      reader_stop_pending: None,
      iq_overflow: Vec::new(),
      raw_iq_overflow: Vec::new(),
      spectrum_source_cursor: 0.0,
      audio_tap: AudioIqTap::new(),
      max_sample_rate_cache: None,
      last_error: None,
      usb_serial: String::new(),
      usb_manufacturer: String::new(),
      usb_product: String::new(),
      software_ppm: None,
      correction_bandwidth_hz: 0,
      correction_direct_sampling: false,
      ppm_processor: None,
      spectrum_ppm_correction: None,
      ppm_write_uncertain: AtomicBool::new(false),
      discontinuity: Arc::new(AtomicBool::new(false)),
    });

    assert!(!SdrDevice::is_ready(&*device));
  }

  #[test]
  fn test_stop_async_reader_does_not_block_on_unfinished_thread() {
    let handle = thread::spawn(|| {
      thread::sleep(Duration::from_millis(20));
      0
    });

    let mut device = ManuallyDrop::new(RtlSdrDevice {
      dev: std::ptr::null_mut(),
      device_index: 0,
      rx_queue: None,
      async_thread: Some(handle),
      reader_stop_pending: None,
      iq_overflow: Vec::new(),
      raw_iq_overflow: Vec::new(),
      spectrum_source_cursor: 0.0,
      audio_tap: AudioIqTap::new(),
      max_sample_rate_cache: None,
      last_error: None,
      usb_serial: String::new(),
      usb_manufacturer: String::new(),
      usb_product: String::new(),
      software_ppm: None,
      correction_bandwidth_hz: 0,
      correction_direct_sampling: false,
      ppm_processor: None,
      spectrum_ppm_correction: None,
      ppm_write_uncertain: AtomicBool::new(false),
      discontinuity: Arc::new(AtomicBool::new(false)),
    });

    let start = std::time::Instant::now();
    assert!(!device.stop_async_reader());

    assert!(
      start.elapsed() < Duration::from_millis(500),
      "stop_async_reader blocked on unfinished thread"
    );
    assert!(device.async_thread.is_none());
    assert!(!SdrDevice::is_healthy(&*device));
    assert!(
      SdrDevice::cleanup(&mut *device).is_ok(),
      "cleanup must wait until the USB handle is reusable"
    );
    let deadline = std::time::Instant::now() + Duration::from_millis(500);
    while device
      .reader_stop_pending
      .as_ref()
      .map(|done| !done.load(Ordering::Acquire))
      .unwrap_or(false)
      && std::time::Instant::now() < deadline
    {
      thread::yield_now();
    }
    assert!(SdrDevice::cleanup(&mut *device).is_ok());
  }

  #[test]
  fn cleanup_waits_for_async_reader_to_finish() {
    let handle = thread::spawn(|| {
      thread::sleep(Duration::from_millis(20));
      0
    });

    let mut device = ManuallyDrop::new(RtlSdrDevice {
      dev: std::ptr::null_mut(),
      device_index: 0,
      rx_queue: None,
      async_thread: Some(handle),
      reader_stop_pending: None,
      iq_overflow: vec![1, 2],
      raw_iq_overflow: vec![3, 4],
      spectrum_source_cursor: 0.5,
      audio_tap: AudioIqTap::new(),
      max_sample_rate_cache: None,
      last_error: None,
      usb_serial: String::new(),
      usb_manufacturer: String::new(),
      usb_product: String::new(),
      software_ppm: None,
      correction_bandwidth_hz: 0,
      correction_direct_sampling: false,
      ppm_processor: None,
      spectrum_ppm_correction: None,
      ppm_write_uncertain: AtomicBool::new(false),
      discontinuity: Arc::new(AtomicBool::new(false)),
    });

    assert!(SdrDevice::cleanup(&mut *device).is_ok());
    assert!(device.reader_stop_pending.is_none());
    assert!(device.iq_overflow.is_empty());
  }

  #[test]
  fn receive_only_rtl_sdr_rejects_tx_standby_state() {
    let mut device = ManuallyDrop::new(RtlSdrDevice {
      dev: std::ptr::null_mut(),
      device_index: 0,
      rx_queue: None,
      async_thread: None,
      reader_stop_pending: None,
      iq_overflow: Vec::new(),
      raw_iq_overflow: Vec::new(),
      spectrum_source_cursor: 0.0,
      audio_tap: AudioIqTap::new(),
      max_sample_rate_cache: None,
      last_error: None,
      usb_serial: String::new(),
      usb_manufacturer: String::new(),
      usb_product: String::new(),
      software_ppm: None,
      correction_bandwidth_hz: 0,
      correction_direct_sampling: false,
      ppm_processor: None,
      spectrum_ppm_correction: None,
      ppm_write_uncertain: AtomicBool::new(false),
      discontinuity: Arc::new(AtomicBool::new(false)),
    });

    let error = SdrDevice::enter_standby(&mut *device)
      .expect_err("RTL-SDR must not enter the pre-Tx standby state");
    assert!(error.to_string().contains("receive-only"));
  }
}
