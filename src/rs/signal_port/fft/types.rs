use crate::consts::fft::{NUM_SAMPLES, SAMPLE_RATE};
use serde::{Deserialize, Serialize};

/// Describes the encoding of one interleaved I/Q component in raw sample bytes.
/// Storage stays byte-oriented on the stream; this metadata is the contract
/// that lets a device backend preserve its native ADC precision.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IqSampleEncoding {
  pub element_type: String,
  pub bits_per_element: u8,
  pub storage_bits_per_element: u8,
  pub signed: bool,
  pub byte_order: String,
  pub bit_alignment: String,
  pub normalization: String,
}

impl Default for IqSampleEncoding {
  fn default() -> Self {
    Self {
      element_type: "integer".to_string(),
      bits_per_element: 8,
      storage_bits_per_element: 8,
      signed: false,
      byte_order: "little".to_string(),
      bit_alignment: "right".to_string(),
      normalization: "(value - 128) / 128".to_string(),
    }
  }
}

impl IqSampleEncoding {
  pub fn bytes_per_element(&self) -> Option<usize> {
    match self.storage_bits_per_element {
      8 => Some(1),
      16 => Some(2),
      _ => None,
    }
  }

  /// Convert one component to normalized [-1, 1) floating point. Integer
  /// 10/12-bit sources are represented in a 16-bit container and may be
  /// right- or left-aligned within it.
  pub fn decode_component(&self, bytes: &[u8]) -> Option<f32> {
    let storage_bits = self.storage_bits_per_element;
    let bits = self.bits_per_element;
    let bytes_per_element = self.bytes_per_element()?;
    if bits == 0 || bits > storage_bits || bytes.len() < bytes_per_element {
      return None;
    }
    if !matches!(self.bit_alignment.as_str(), "right" | "left")
      || !matches!(self.byte_order.as_str(), "little" | "big")
    {
      return None;
    }

    let mut raw = if storage_bits == 8 {
      u16::from(bytes[0])
    } else if self.byte_order == "little" {
      u16::from_le_bytes([bytes[0], bytes[1]])
    } else {
      u16::from_be_bytes([bytes[0], bytes[1]])
    };
    if self.bit_alignment == "left" {
      raw >>= storage_bits - bits;
    }
    let mask = (1u32 << bits) - 1;
    let raw = u32::from(raw) & mask;
    let midpoint = 1i32 << (bits - 1);
    let value = if self.signed {
      let raw = raw as i32;
      if raw & midpoint != 0 { raw - (1i32 << bits) } else { raw }
    } else {
      raw as i32 - midpoint
    };
    Some(value as f32 / midpoint as f32)
  }

  pub fn decode_iq(&self, data: &[u8]) -> anyhow::Result<Vec<rustfft::num_complex::Complex<f32>>> {
    let bytes_per_element = self
      .bytes_per_element()
      .ok_or_else(|| anyhow::anyhow!("Unsupported IQ storage width"))?;
    let sample_bytes = bytes_per_element * 2;
    if data.len() % sample_bytes != 0 {
      anyhow::bail!("IQ payload is not aligned to the declared component width");
    }
    let mut output = Vec::with_capacity(data.len() / sample_bytes);
    for pair in data.chunks_exact(sample_bytes) {
      let i = self.decode_component(&pair[..bytes_per_element])
        .ok_or_else(|| anyhow::anyhow!("Invalid I component encoding"))?;
      let q = self.decode_component(&pair[bytes_per_element..])
        .ok_or_else(|| anyhow::anyhow!("Invalid Q component encoding"))?;
      output.push(rustfft::num_complex::Complex::new(i, q));
    }
    Ok(output)
  }

  pub fn encode_iq(
    &self,
    samples: &[rustfft::num_complex::Complex<f32>],
  ) -> anyhow::Result<Vec<u8>> {
    let bytes_per_element = self
      .bytes_per_element()
      .ok_or_else(|| anyhow::anyhow!("Unsupported IQ storage width"))?;
    let bits = self.bits_per_element;
    let storage_bits = self.storage_bits_per_element;
    if bits == 0
      || bits > storage_bits
      || !matches!(self.byte_order.as_str(), "little" | "big")
      || !matches!(self.bit_alignment.as_str(), "right" | "left")
    {
      anyhow::bail!("Invalid IQ component precision");
    }
    let midpoint = 1i32 << (bits - 1);
    let mask = (1u32 << bits) - 1;
    let mut output = Vec::with_capacity(samples.len() * bytes_per_element * 2);
    for sample in samples {
      for value in [sample.re, sample.im] {
        let value = value.clamp(-1.0, 1.0 - (1.0 / midpoint as f32));
        let quantized = if self.signed {
          (value * midpoint as f32)
            .round()
            .clamp(-(midpoint as f32), (midpoint - 1) as f32) as i32
        } else {
          ((value * midpoint as f32) + midpoint as f32)
            .round()
            .clamp(0.0, mask as f32) as i32
        };
        let mut raw = (quantized as u32) & mask;
        if self.bit_alignment == "left" {
          raw <<= storage_bits - bits;
        }
        if bytes_per_element == 1 {
          output.push(raw as u8);
        } else {
          let raw = raw as u16;
          let encoded = if self.byte_order == "big" {
            raw.to_be_bytes()
          } else {
            raw.to_le_bytes()
          };
          output.extend_from_slice(&encoded);
        }
      }
    }
    Ok(output)
  }

  /// Produce the U8 view consumed by the existing visualizer. The exact raw
  /// bytes remain available separately to high-precision demodulators.
  pub fn to_display_u8(&self, data: &[u8]) -> anyhow::Result<Vec<u8>> {
    if *self == Self::default() {
      return Ok(data.to_vec());
    }
    let bytes_per_element = self
      .bytes_per_element()
      .ok_or_else(|| anyhow::anyhow!("Unsupported IQ storage width"))?;
    let sample_bytes = bytes_per_element * 2;
    if data.len() % sample_bytes != 0 {
      anyhow::bail!("IQ payload is not aligned to the declared component width");
    }
    let mut output = Vec::with_capacity(data.len() / bytes_per_element);
    for pair in data.chunks_exact(sample_bytes) {
      let i = self.decode_component(&pair[..bytes_per_element])
        .ok_or_else(|| anyhow::anyhow!("Invalid I component encoding"))?;
      let q = self.decode_component(&pair[bytes_per_element..])
        .ok_or_else(|| anyhow::anyhow!("Invalid Q component encoding"))?;
      for value in [i, q] {
        output.push((128.0 + value.clamp(-1.0, 127.0 / 128.0) * 128.0)
          .round()
          .clamp(0.0, 255.0) as u8);
      }
    }
    Ok(output)
  }
}

/// FFT processing result containing both waveform and waterfall data
#[derive(Debug, Clone)]
pub struct FFTResult {
  /// Power spectrum data (log scale, dB)
  pub power_spectrum: Vec<f32>,
  /// Waterfall data (same as power_spectrum for now)
  pub waterfall: Vec<f32>,
  /// Whether this is mock data
  pub is_mock: bool,
  /// Timestamp of the processing
  pub timestamp: i64,
  /// Phase data from I/Q samples (radians, same length as spectrum)
  pub phase_spectrum: Option<Vec<f32>>,
}

/// Phase coherence result for stitching validation
#[derive(Debug, Clone)]
pub struct PhaseCoherenceResult {
  /// Average phase difference between overlapping regions (radians)
  pub phase_diff: f32,
  /// Phase coherence score (0-1, higher is better)
  pub coherence_score: f32,
  /// Recommended phase correction (radians)
  pub phase_correction: f32,
  /// Whether phase alignment is acceptable
  pub is_aligned: bool,
}

/// Correlation result for stitching validation
#[derive(Debug, Clone)]
pub struct CorrelationResult {
  /// Correlation score (-1 to 1, higher is better)
  pub correlation_score: f32,
  /// Time delay in samples (peak position)
  pub time_delay_samples: isize,
  /// Time delay in seconds
  pub time_delay_seconds: f64,
  /// Fractional delay in samples
  pub fractional_delay_samples: f32,
  /// Correlation method used
  pub method: CorrelationMethod,
  /// Signal-to-noise ratio estimate
  pub snr_estimate: f32,
  /// Whether correlation is acceptable
  pub is_acceptable: bool,
}

/// Correlation methods for stitching validation
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CorrelationMethod {
  /// Complex correlation: |∑ s₁(t) · s₂*(t+τ)|
  Complex,
  /// Amplitude correlation: ∑ |s₁(t)| · |s₂(t+τ)|
  Amplitude,
  /// Phase correlation: ∑ ∠s₁(t) · ∠s₂(t+τ)
  Phase,
  /// Phase difference correlation: ∑ [∠s₁(t) - ∠s₁(t-1)] · [∠s₂(t+τ) - ∠s₂(t-1+τ)]
  PhaseDifference,
}

/// Signal quality metrics for correlation strategy selection
#[derive(Debug, Clone)]
pub struct SignalQualityMetrics {
  /// Estimated bandwidth of signal (Hz)
  pub bandwidth_hz: f32,
  /// Signal-to-noise ratio estimate (dB)
  pub snr_db: f32,
  /// Estimated frequency offset (Hz)
  pub frequency_offset_hz: f32,
  /// Whether signal has amplitude modulation
  pub has_am_modulation: bool,
  /// Whether signal has angular modulation
  pub has_angular_modulation: bool,
  /// Recommended correlation method
  pub recommended_method: CorrelationMethod,
  /// Recommended window size (samples)
  pub recommended_window_size: usize,
}

/// Comprehensive stitching validation result
#[derive(Debug, Clone)]
pub struct StitchingValidationResult {
  /// Primary correlation result
  pub primary_correlation: CorrelationResult,
  /// Secondary correlation result (for cross-validation)
  pub secondary_correlation: Option<CorrelationResult>,
  /// Signal quality metrics
  pub signal_quality: SignalQualityMetrics,
  /// Overall stitching quality score (0-1)
  pub overall_quality: f32,
  /// Recommended action
  pub recommendation: StitchingRecommendation,
}

/// Recommended action for stitching
#[derive(Debug, Clone, PartialEq)]
pub enum StitchingRecommendation {
  /// Stitching is good, proceed
  Accept,
  /// Apply phase correction then stitch
  ApplyPhaseCorrection(f32),
  /// Apply time correction then stitch
  ApplyTimeCorrection(f64),
  /// Apply gain normalization (dB)
  ApplyGainNormalization(f32),
  /// Apply spectral flattening (vector of per-bin gain)
  ApplySpectralFlattening(Vec<f32>),
  /// Reject and recapture
  Reject,
  /// Use alternative method
  UseAlternativeMethod(CorrelationMethod),
}

/// Nominal correction used only when the frontend spectrum consumes raw IQ.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PpmSpectrumCorrection {
  pub correction_hz: f32,
  pub input_per_output: f32,
  pub source_offset: f32,
}

/// Sample data from RTL-SDR device
#[derive(Debug)]
pub struct RawSamples {
  /// Raw IQ sample data
  pub data: Vec<u8>,
  /// Encoding for each interleaved component in `data`.
  pub sample_encoding: IqSampleEncoding,
  /// Sample rate used for capture
  pub sample_rate: u32,
  /// Optional untouched input span for a separate GPU spectrum correction.
  pub spectrum_iq_data: Option<Vec<u8>>,
  /// Correction model paired with `spectrum_iq_data`.
  pub spectrum_ppm_correction: Option<PpmSpectrumCorrection>,
}

/// FFT processing configuration
#[derive(Debug, Clone)]
pub struct FFTConfig {
  /// FFT size (number of samples)
  pub fft_size: usize,
  /// Gain applied to samples
  pub gain: f32,
  /// PPM correction factor
  pub ppm: f32,
  /// Sample rate
  pub sample_rate: u32,
}

impl Default for FFTConfig {
  fn default() -> Self {
    Self {
      fft_size: NUM_SAMPLES,
      gain: 49.0,
      ppm: 1.0,
      sample_rate: SAMPLE_RATE,
    }
  }
}

/// Mock signal generation configuration
#[derive(Debug, Clone)]
pub struct MockSignalConfig {
  /// Base frequency components (Hz)
  pub frequencies: Vec<f32>,
  /// Amplitudes for each frequency
  pub amplitudes: Vec<f32>,
  /// Noise level
  pub noise_level: f32,
}

impl Default for MockSignalConfig {
  fn default() -> Self {
    Self {
      frequencies: vec![100_000.0, 500_000.0, 1_000_000.0], // 100kHz, 500kHz, 1MHz
      amplitudes: vec![0.3, 0.2, 0.1],
      noise_level: 0.1,
    }
  }
}
