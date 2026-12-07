use axum::extract::ws::{Message, WebSocket};
use axum::extract::{Path, Query, State, WebSocketUpgrade};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use log::{debug, error, info, warn};
use serde::Deserialize;
use serde_json;
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::sync::broadcast;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use validator::Validate;

use crate::crypto;

use super::shared_state::SharedState;
use super::source_runtime::{SourceRuntimeManager, SourceStreamIdentity};
use super::stream_contract::{
  stream_control_scope, StreamControlAction, StreamControlScope,
  StreamDeliveryPolicy,
};
use super::stream_manager::{
  RxStreamOptions, SourceStreamCapabilities, StreamEvent, StreamKey,
  StreamMode, StreamOptions, StreamState, StreamingSourceModeManager,
  TxStreamOptions,
};
use super::tx_log::{write_global, TxLogEntry};
use super::types::{PowerScale, SpectrumData};
use super::types::{WebSocketMessage, WsQueryParams};
use super::websocket_server::reconcile_stale_device_snapshot;
use super::websocket_server::sources::open_device_for_source_id;
use super::websocket_server::{
  active_source_id, broadcast_channels, broadcast_device_status,
  broadcast_signal_display_settings, build_channels_snapshot,
  build_signals_defaults_snapshot, build_source_info_snapshot,
  complex_baseband, resolve_stream_key_source_id,
};
use crate::sdr::processor::SdrProcessor;
use crate::signal_port::ifft::complex_baseband::canonical_complex_baseband_signal_key;

const MOCK_TX_SOURCE_ID: &str = "mock-tx";
const MOCK_TX_MIN_MONITOR_SAMPLE_RATE_HZ: u32 = 3_200_000;
const WS_MAX_MESSAGE_BYTES: usize = 64 * 1024;
// A maximum-size RX frame is 262,144 complex samples. High-depth managed
// streams send both the U8 display view and native-depth demodulation bytes;
// encrypted/base64 JSON can therefore exceed 2 MiB. Keep control messages
// bounded while leaving room for the documented FFT ceiling at 16 bits.
const WS_MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
const WS_MAX_WRITE_BUFFER_BYTES: usize = 4 * 1024 * 1024;

fn harden_websocket(ws: WebSocketUpgrade) -> WebSocketUpgrade {
  ws.max_message_size(WS_MAX_MESSAGE_BYTES)
    .max_frame_size(WS_MAX_FRAME_BYTES)
    .max_write_buffer_size(WS_MAX_WRITE_BUFFER_BYTES)
}

/// Cache kind for `ENCODED_FRAME_CACHE` entries: 1..=4 are binary wire
/// payloads by `IqFrameStatus`, 5 is managed JSON IQ, 6 is its raw GPU
/// spectrum sibling, and 7 is high-precision demodulation IQ.
type EncodedFrameCacheKey = (u8, String, u64, u64, u64);

/// Every subscriber of the same frame shares one encryption result.
///
/// The process uses a single global encryption key and each frame is uniquely
/// identified by (source, epoch, sequence, timestamp), so N subscribers of the
/// same broadcast frame can reuse the encoded buffer instead of each paying an
/// AES-GCM pass plus a ~700 KiB allocation per frame per subscriber.
static ENCODED_FRAME_CACHE: std::sync::LazyLock<
  std::sync::Mutex<
    HashMap<EncodedFrameCacheKey, (std::time::Instant, axum::body::Bytes)>,
  >,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

const ENCODED_FRAME_CACHE_MAX_ENTRIES: usize = 256;
const ENCODED_FRAME_CACHE_TTL: std::time::Duration =
  std::time::Duration::from_secs(2);
const ENCODED_FRAME_KIND_JSON: u8 = 5;
const ENCODED_FRAME_KIND_SPECTRUM_JSON: u8 = 6;
const ENCODED_FRAME_KIND_DEMOD_IQ_JSON: u8 = 7;

fn cached_encoded_frame(
  key: EncodedFrameCacheKey,
  encode: impl FnOnce() -> Result<Vec<u8>, ()>,
) -> Result<axum::body::Bytes, ()> {
  if let Ok(cache) = ENCODED_FRAME_CACHE.try_lock() {
    if let Some((stored_at, payload)) = cache.get(&key) {
      if stored_at.elapsed() < ENCODED_FRAME_CACHE_TTL {
        return Ok(payload.clone());
      }
    }
  }

  let payload: axum::body::Bytes = encode()?.into();
  if let Ok(mut cache) = ENCODED_FRAME_CACHE.try_lock() {
    cache.retain(|_, (stored_at, _)| {
      stored_at.elapsed() < ENCODED_FRAME_CACHE_TTL
    });
    if cache.len() >= ENCODED_FRAME_CACHE_MAX_ENTRIES {
      cache.clear();
    }
    cache.insert(key, (std::time::Instant::now(), payload.clone()));
  }
  Ok(payload)
}

fn normalize_tx_signal(signal_name: Option<&str>) -> String {
  let canonical =
    canonical_complex_baseband_signal_key(signal_name.unwrap_or("wifi"));
  match canonical.as_str() {
    "d" | "d_sharp" | "wifi" | "5g" | "tone" | "noise" | "custom" => canonical,
    _ => "wifi".to_string(),
  }
}

fn is_mock_tx_device_label(device: &str) -> bool {
  let normalized = device.to_ascii_lowercase().replace(['_', '-'], " ");
  normalized == "mock tx"
    || normalized == "mock tx device"
    || normalized == "mock tx sdr"
}

fn resolve_hackrf_tx_target(
  shared: &SharedState,
  requested_source_id: Option<&str>,
  device_label: &str,
) -> Option<(String, String)> {
  let snapshot = build_source_info_snapshot(shared);
  let sources = snapshot["sources"].as_array()?;
  let matches_tx_target = |source: &&serde_json::Value| {
    source["kind"].as_str() == Some("hackrf_one")
      && matches!(source["capability"].as_str(), Some("tx" | "tx_rx"))
  };

  let selected = if let Some(source_id) = requested_source_id {
    sources
      .iter()
      .filter(matches_tx_target)
      .find(|source| source["id"].as_str() == Some(source_id))
  } else {
    let normalized_label = device_label.trim().to_ascii_lowercase();
    let mut matches =
      sources.iter().filter(matches_tx_target).filter(|source| {
        source["name"].as_str().is_some_and(|name| {
          name.trim().to_ascii_lowercase() == normalized_label
        })
      });
    let first = matches.next()?;
    if matches.next().is_some() {
      return None;
    }
    Some(first)
  }?;

  Some((
    selected["id"].as_str()?.to_string(),
    selected["serial_number"]
      .as_str()
      .unwrap_or_default()
      .to_string(),
  ))
}

fn normalize_mock_tx_monitor_sample_rate(sample_rate_hz: u32) -> u32 {
  sample_rate_hz.max(MOCK_TX_MIN_MONITOR_SAMPLE_RATE_HZ)
}

fn is_tx_preview_source(snapshot: &serde_json::Value, source_id: &str) -> bool {
  snapshot["sources"]
    .as_array()
    .and_then(|sources| sources.iter().find(|source| source["id"] == source_id))
    .and_then(|source| source["capability"].as_str())
    .is_some_and(|capability| capability == "tx" || capability == "tx_rx")
}

fn apply_tx_preview_settings(
  message: &WebSocketMessage,
  is_mock_tx_source: bool,
) {
  let previous_bandwidth_hz = *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap();

  if let Some(center_frequency) = message.center_frequency {
    let center_hz = center_frequency.round().clamp(1.0, u32::MAX as f64);
    *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap() = center_hz;
    // Incomplete first preview passes often omit viewCenterHz. Leave the
    // monitor on the carrier so cold-load does not synthesize a noise floor
    // against the process-default 137.1 MHz view.
    if message.view_center_hz.is_none() {
      *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap() = center_hz;
    }
  }

  if let Some(view_center_hz) = message.view_center_hz {
    let view_hz = view_center_hz.round().clamp(1.0, u32::MAX as f64);
    *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap() = view_hz;
  }

  if let Some(sample_rate) = message.sample_rate {
    if sample_rate.is_finite() && sample_rate > 0.0 {
      let sample_rate_hz =
        sample_rate.round().clamp(1.0, u32::MAX as f64) as u32;
      crate::safety::TX_MONITOR_SAMPLE_RATE_HZ.store(
        if is_mock_tx_source {
          normalize_mock_tx_monitor_sample_rate(sample_rate_hz)
        } else {
          sample_rate_hz
        },
        Ordering::Relaxed,
      );
    }
  }

  if let Some(bandwidth_hz) = message.bandwidth {
    *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap() = bandwidth_hz as f64;
    debug!(
      "mock_tx_preview bandwidth update: previous_bandwidth_hz={previous_bandwidth_hz:.0}, requested_bandwidth_hz={bandwidth_hz:.0}, tx_signal={}, tx_center_hz={:.0}, tx_ifft_size={}",
      crate::safety::TX_SIGNAL.lock().unwrap().as_str(),
      *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap(),
      *crate::safety::TX_IFFT_SIZE.lock().unwrap(),
    );
  }

  if let Some(power_dbm) = message.power_dbm {
    if power_dbm.is_finite() {
      *crate::safety::TX_POWER_DBM.lock().unwrap() = power_dbm;
    }
  }

  if let Some(tx_ifft_size) = message.tx_ifft_size {
    *crate::safety::TX_IFFT_SIZE.lock().unwrap() = tx_ifft_size;
  }

  if message.tx_signal.is_some() {
    let tx_signal = normalize_tx_signal(message.tx_signal.as_deref());
    *crate::safety::TX_SIGNAL.lock().unwrap() = tx_signal;
  }
}

/// Keep the source-owned Mock Tx monitor generator on the same settings as
/// its managed stream. A `stream_update_options` command does not carry the
/// legacy WebSocket message shape, so it must update the synthesis state here
/// before the following subscriber-scoped one-shot request is serviced.
pub(crate) fn apply_tx_stream_options(
  options: &TxStreamOptions,
  is_mock_tx: bool,
) {
  *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap() =
    options.center_frequency_hz as f64;
  *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap() = options
    .view_center_hz
    .unwrap_or(options.center_frequency_hz)
    as f64;
  crate::safety::TX_MONITOR_SAMPLE_RATE_HZ.store(
    if is_mock_tx {
      normalize_mock_tx_monitor_sample_rate(
        options
          .view_sample_rate_hz
          .unwrap_or(options.sample_rate_hz)
          .max(1),
      )
    } else {
      options
        .view_sample_rate_hz
        .unwrap_or(options.sample_rate_hz)
        .max(1)
    },
    Ordering::Relaxed,
  );
  *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap() = options.bandwidth_hz as f64;
  *crate::safety::TX_POWER_DBM.lock().unwrap() = options.power_dbm;
  *crate::safety::TX_IFFT_SIZE.lock().unwrap() = options.ifft_size;
  *crate::safety::TX_SIGNAL.lock().unwrap() =
    normalize_tx_signal(Some(&options.signal));
}

/// Build one source-owned Mock Tx monitor frame for an inactive Tx device.
///
/// The normal SDR loop can only read the currently active hardware source.
/// Tx Suite still needs a standby preview while a separate Rx source remains
/// active, so the source-I/Q socket answers an explicit preview request with
/// a frame that never enters the active Rx broadcast path.
pub(crate) fn build_tx_preview_frame(
  shared: &SharedState,
  source_id: &str,
) -> SpectrumData {
  build_tx_preview_frame_with_status(shared, source_id, true)
}

/// Build the same deterministic Mock Tx IQ used for standby previews, but
/// with the transmitting presentation role. The bytes remain source-owned;
/// only the monitor status changes between standby and live Tx.
pub(crate) fn build_mock_tx_monitor_frame(
  shared: &SharedState,
  is_tx_preview: bool,
) -> SpectrumData {
  build_tx_preview_frame_with_status(shared, MOCK_TX_SOURCE_ID, is_tx_preview)
}

fn build_tx_preview_frame_with_status(
  shared: &SharedState,
  source_id: &str,
  is_tx_preview: bool,
) -> SpectrumData {
  let sdr_settings = shared.sdr_settings.lock().unwrap().clone();
  // A monitor preview must match the configured viewer FFT size. Keeping the
  // payload at that size prevents the browser from truncating a longer Tx
  // IFFT frame before measuring its power.
  let tx_ifft_size = *crate::safety::TX_IFFT_SIZE.lock().unwrap();
  let fft_size = super::websocket_server::resolve_mock_tx_monitor_fft_size(
    sdr_settings.fft.default_size,
    tx_ifft_size,
  );
  let sample_rate = {
    let requested =
      crate::safety::TX_MONITOR_SAMPLE_RATE_HZ.load(Ordering::Relaxed);
    if requested > 0 {
      normalize_mock_tx_monitor_sample_rate(requested)
    } else {
      normalize_mock_tx_monitor_sample_rate(sdr_settings.sample_rate.max(1))
    }
  };
  let view_center_hz = {
    let requested = *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap();
    if requested > 0.0 {
      requested
    } else {
      *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap()
    }
  };
  let tx_center_hz = *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap();
  let tx_bandwidth_hz = *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap();
  let tx_power_dbm = *crate::safety::TX_POWER_DBM.lock().unwrap();
  let tx_signal = crate::safety::TX_SIGNAL.lock().unwrap().clone();
  synthesize_tx_monitor_frame(
    shared, source_id, is_tx_preview, fft_size, view_center_hz, sample_rate,
    tx_center_hz, tx_bandwidth_hz, &tx_signal, tx_ifft_size, tx_power_dbm,
  )
}

pub(crate) fn build_managed_mock_tx_standby_preview(
  shared: &SharedState,
  options: &TxStreamOptions,
) -> SpectrumData {
  let default_fft_size = shared.sdr_settings.lock().unwrap().fft.default_size;
  let fft_size = super::websocket_server::resolve_mock_tx_monitor_fft_size(
    default_fft_size,
    options.ifft_size,
  );
  synthesize_tx_monitor_frame(
    shared,
    MOCK_TX_SOURCE_ID,
    true,
    fft_size,
    options.view_center_hz.unwrap_or(options.center_frequency_hz) as f64,
    normalize_mock_tx_monitor_sample_rate(
      options.view_sample_rate_hz.unwrap_or(options.sample_rate_hz).max(1),
    ),
    options.center_frequency_hz as f64,
    options.bandwidth_hz as f64,
    &normalize_tx_signal(Some(&options.signal)),
    options.ifft_size,
    options.power_dbm,
  )
}

#[allow(clippy::too_many_arguments)]
fn synthesize_tx_monitor_frame(
  shared: &SharedState,
  source_id: &str,
  is_tx_preview: bool,
  fft_size: usize,
  view_center_hz: f64,
  sample_rate: u32,
  tx_center_hz: f64,
  tx_bandwidth_hz: f64,
  tx_signal: &str,
  tx_ifft_size: usize,
  tx_power_dbm: f64,
) -> SpectrumData {
  let power_model = complex_baseband::resolve_mock_tx_iq_power_model();
  let raw_iq = complex_baseband::synthesize_mock_tx_monitor_iq_shared_phase(
    fft_size,
    view_center_hz,
    sample_rate,
    if tx_center_hz > 0.0 {
      tx_center_hz
    } else {
      view_center_hz
    },
    tx_bandwidth_hz,
    tx_signal,
    tx_ifft_size,
    tx_power_dbm,
    &power_model,
    &shared.mock_tx_phase_accumulator,
  );
  build_tx_monitor_frame_from_iq(
    shared,
    source_id,
    view_center_hz,
    sample_rate,
    raw_iq,
    is_tx_preview,
  )
}

/// Build a monitor frame from the exact IQ payload handed to the transmitter.
/// This is the fan-out point: the HackRF TX callback and the monitor stream
/// consume the same generated bytes instead of synthesizing separate waves.
pub(crate) fn build_tx_monitor_frame_from_iq(
  shared: &SharedState,
  source_id: &str,
  view_center_hz: f64,
  sample_rate: u32,
  iq_data: Vec<u8>,
  is_tx_preview: bool,
) -> SpectrumData {
  let (stream_epoch, sequence) = shared.next_stream_frame_identity();

  SpectrumData {
    message_type: "spectrum".to_string(),
    waveform: Vec::new(),
    is_mock_apt: false,
    source_id: source_id.to_string(),
    stream_epoch,
    sequence,
    center_frequency_hz: Some(view_center_hz.round().max(1.0) as u32),
    waveform_span_hz: None,
    timestamp: jiff::Timestamp::now().as_millisecond(),
    data_type: Some("iq_raw".to_string()),
    sample_rate: Some(sample_rate),
    power_scale: Some(PowerScale::DBm),
    iq_data,
    demod_iq_data: Vec::new(),
    iq_sample_encoding: None,
    is_tx_monitor: true,
    is_tx_preview: is_tx_preview.then_some(true),
  }
}

pub(crate) fn build_mock_tx_standby_preview_frame(
  shared: &SharedState,
) -> SpectrumData {
  build_tx_preview_frame(shared, MOCK_TX_SOURCE_ID)
}

fn is_transmit_status(status: Option<&str>) -> bool {
  matches!(
    status
      .map(|value| value.trim().to_ascii_lowercase())
      .as_deref(),
    Some("transmitting")
  )
}

fn live_tune_is_out_of_bounds(
  min_freq: f64,
  max_freq: f64,
  available_spectrum: Option<(f64, f64)>,
) -> bool {
  if !min_freq.is_finite() || !max_freq.is_finite() {
    return true;
  }
  if min_freq < 0.0 || max_freq < 0.0 {
    return true;
  }
  if max_freq < min_freq {
    return true;
  }

  if let Some((available_min, available_max)) = available_spectrum {
    min_freq < available_min || max_freq > available_max
  } else {
    false
  }
}

fn rx_stream_options_are_within_available_spectrum(
  options: &super::stream_manager::RxStreamOptions,
  available_spectrum: Option<(f64, f64)>,
) -> bool {
  let half_span = options.sample_rate_hz as f64 / 2.0;
  let center = options.center_frequency_hz as f64;
  !live_tune_is_out_of_bounds(
    center - half_span,
    center + half_span,
    available_spectrum,
  )
}

/// GET /ws?token=<session_token> — upgrade to WebSocket after validating session.
pub async fn ws_upgrade_handler(
  ws: WebSocketUpgrade,
  Query(params): Query<WsQueryParams>,
  State(state): State<Arc<super::AppState>>,
) -> impl IntoResponse {
  // Validate session token
  match state.session_store.validate(&params.token).await {
    Some(_) => {}
    None => {
      return (StatusCode::UNAUTHORIZED, "Invalid or expired session token")
        .into_response();
    }
  };

  info!("WebSocket upgrade: valid session, starting control stream");

  let shared = state.shared.clone();
  let enc_key = shared.encryption_key;
  let broadcast_tx = state.broadcast_tx.clone();
  let spectrum_tx = state.spectrum_tx.clone();
  let cmd_tx = state.cmd_tx.clone();
  let session_token = params.token.clone();
  let session_store = state.session_store.clone();

  harden_websocket(ws).on_upgrade(move |socket| {
    handle_ws_connection(
      socket,
      shared,
      broadcast_tx,
      spectrum_tx,
      cmd_tx,
      enc_key,
      session_token,
      session_store,
    )
  })
}

/// GET /ws/source/:streamKey/iq?token=<session_token> — authenticated raw I/Q stream.
pub async fn source_iq_ws_upgrade_handler(
  ws: WebSocketUpgrade,
  Path(stream_key): Path<String>,
  Query(params): Query<WsQueryParams>,
  State(state): State<Arc<super::AppState>>,
) -> impl IntoResponse {
  match state.session_store.validate(&params.token).await {
    Some(_) => {}
    None => {
      return (StatusCode::UNAUTHORIZED, "Invalid or expired session token")
        .into_response();
    }
  };

  let Some(source_id) =
    resolve_stream_key_source_id(&state.shared, stream_key.as_str())
  else {
    return (StatusCode::NOT_FOUND, "Unknown source stream key")
      .into_response();
  };
  let source_snapshot = build_source_info_snapshot(&state.shared);
  let has_iq_format = source_snapshot["sources"]
    .as_array()
    .and_then(|sources| {
      sources
        .iter()
        .find(|source| source["id"].as_str() == Some(source_id.as_str()))
    })
    .and_then(|source| source.get("iq_format"))
    .is_some_and(serde_json::Value::is_object);
  if !has_iq_format {
    return (
      StatusCode::BAD_REQUEST,
      "Source does not advertise a supported I/Q format",
    )
      .into_response();
  }

  info!(
    "Source I/Q WebSocket upgrade: stream_key={}, source_id={}",
    stream_key, source_id
  );

  let shared = state.shared.clone();
  let enc_key = shared.encryption_key;
  let spectrum_tx = state.spectrum_tx.clone();
  let session_token = params.token.clone();
  let session_store = state.session_store.clone();

  harden_websocket(ws).on_upgrade(move |socket| {
    handle_source_iq_connection(
      socket,
      shared,
      spectrum_tx,
      enc_key,
      source_id,
      stream_key,
      session_token,
      session_store,
    )
  })
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type")]
pub enum StreamCommand {
  #[serde(rename = "stream_subscribe")]
  Subscribe {
    #[serde(default = "default_subscriber_scope")]
    scope: StreamControlScope,
    #[serde(rename = "subscriptionId")]
    subscription_id: String,
    stream: StreamKey,
    options: StreamOptions,
    #[serde(default, rename = "deliveryPolicy")]
    delivery_policy: StreamDeliveryPolicy,
  },
  #[serde(rename = "stream_update_options")]
  UpdateOptions {
    #[serde(default = "default_device_scope")]
    scope: StreamControlScope,
    #[serde(rename = "subscriptionId")]
    subscription_id: String,
    stream: StreamKey,
    options: StreamOptions,
  },
  #[serde(rename = "stream_unsubscribe")]
  Unsubscribe {
    #[serde(default = "default_subscriber_scope")]
    scope: StreamControlScope,
    #[serde(rename = "subscriptionId")]
    subscription_id: String,
    stream: StreamKey,
    #[serde(default)]
    immediate: bool,
  },
  #[serde(rename = "stream_set_paused")]
  SetPaused {
    #[serde(default = "default_subscriber_scope")]
    scope: StreamControlScope,
    #[serde(rename = "subscriptionId")]
    subscription_id: String,
    stream: StreamKey,
    paused: bool,
  },
  #[serde(rename = "stream_request_frame")]
  RequestFrame {
    #[serde(default = "default_subscriber_scope")]
    scope: StreamControlScope,
    #[serde(rename = "subscriptionId")]
    subscription_id: String,
    stream: StreamKey,
  },
  #[serde(rename = "stream_set_delivery")]
  SetDelivery {
    #[serde(default = "default_subscriber_scope")]
    scope: StreamControlScope,
    #[serde(rename = "subscriptionId")]
    subscription_id: String,
    stream: StreamKey,
    #[serde(rename = "deliveryPolicy")]
    delivery_policy: StreamDeliveryPolicy,
  },
}

fn stream_rx_processor_settings(
  options: &super::stream_manager::RxStreamOptions,
) -> Option<(u32, super::types::SdrProcessorSettings)> {
  // Bounds mirroring the control-plane (`WebSocketMessage`) validators so an
  // out-of-range stream option (e.g. fft_size: u64::MAX) can never reach device
  // state and corrupt the acquisition pipeline.
  if options.sample_rate_hz == 0 || options.sample_rate_hz > 100_000_000 {
    return None;
  }
  if options.fft_size < 256 || options.fft_size > 8_388_608 {
    return None;
  }
  if let Some(frame_rate) = options.frame_rate {
    if frame_rate == 0 || frame_rate > 100 {
      return None;
    }
  }
  if let Some(max_frame_rate) = options.max_frame_rate {
    if max_frame_rate == 0 || max_frame_rate > 100 {
      return None;
    }
  }
  if let Some(gain) = options.gain {
    if !gain.is_finite() || gain > 100.0 {
      return None;
    }
  }
  if let Some(gain) = options.hackrf_lna_gain {
    if !gain.is_finite() || !(0.0..=49.6).contains(&gain) {
      return None;
    }
  }
  if let Some(gain) = options.hackrf_vga_gain {
    if !gain.is_finite() || !(0.0..=62.0).contains(&gain) {
      return None;
    }
  }
  if options.ppm.is_some_and(|ppm| !(-200..=200).contains(&ppm))
    || options
      .app_ppm
      .is_some_and(|ppm| !(-200..=200).contains(&ppm))
  {
    return None;
  }
  if options
    .tuner_bandwidth
    .is_some_and(|bandwidth| bandwidth == 0 || bandwidth > 100_000_000)
  {
    return None;
  }
  match (options.min_frequency_hz, options.max_frequency_hz) {
    (Some(min), Some(max)) if min < max && max <= 30_000_000_000 => {}
    (None, None) => {}
    _ => return None,
  }
  if options
    .signal_area
    .as_ref()
    .is_some_and(|value| value.len() > 64)
    || options
      .origin_id
      .as_ref()
      .is_some_and(|value| value.len() > 64)
  {
    return None;
  }
  let center_frequency_hz = u32::try_from(options.center_frequency_hz).ok()?;
  if center_frequency_hz == 0 {
    return None;
  }
  Some((
    center_frequency_hz,
    super::types::SdrProcessorSettings {
      sample_rate: Some(options.sample_rate_hz),
      fft_size: Some(options.fft_size),
      fft_window: options.fft_window.clone(),
      frame_rate: options.frame_rate,
      max_frame_rate: options.max_frame_rate,
      gain: options.gain,
      hackrf_lna_gain: options.hackrf_lna_gain,
      hackrf_vga_gain: options.hackrf_vga_gain,
      hackrf_amp_enable: options.hackrf_amp_enable,
      ppm: options.ppm,
      app_ppm: options.app_ppm,
      use_app_ppm_correction: options.use_app_ppm_correction,
      tuner_agc: options.tuner_agc,
      rtl_agc: options.rtl_agc,
      offset_tuning: options.offset_tuning,
      direct_sampling: options.direct_sampling,
      tuner_bandwidth: options.tuner_bandwidth,
      ..Default::default()
    },
  ))
}

/// Validate Tx stream options before they reach the device-owned Tx stream.
fn stream_tx_options_valid(
  options: &super::stream_manager::TxStreamOptions,
) -> bool {
  // Battery/power limits are enforced separately by the safety layer; here we
  // only reject values that would desync the IFFT device state.
  options.center_frequency_hz > 0
    && options.sample_rate_hz > 0
    && options.sample_rate_hz <= 100_000_000
    && (options.ifft_size >= 256 && options.ifft_size <= 8_388_608)
    && options.power_dbm.is_finite()
}

/// Tells whether a `StreamOptions` value is within documented runtime bounds.
/// Central gate used by both `stream_subscribe` and `stream_update_options` so
/// an out-of-range option can never reach device state.
pub fn stream_options_valid(
  options: &super::stream_manager::StreamOptions,
) -> bool {
  match options {
    super::stream_manager::StreamOptions::Rx(rx) => {
      stream_rx_processor_settings(rx).is_some()
    }
    super::stream_manager::StreamOptions::Tx(tx) => stream_tx_options_valid(tx),
  }
}

/// A subscribe is a read/hydration operation, not a device-control write.
/// When this is the first subscriber for a stream, seed its effective RX
/// options from the backend's current device state so a stale client cannot
/// become the new center-frequency authority during hydration. Deliberate
/// retunes go through `stream_update_options` or the control-plane VFO path.
fn resolve_authoritative_subscribe_options(
  shared: &SharedState,
  source_id: &str,
  options: super::stream_manager::StreamOptions,
) -> super::stream_manager::StreamOptions {
  match options {
    super::stream_manager::StreamOptions::Rx(mut requested) => {
      let settings = shared.sdr_settings.lock().unwrap();
      requested.center_frequency_hz = u64::from(settings.center_frequency);
      requested.sample_rate_hz = settings.sample_rate;
      requested.fft_size = settings.fft.default_size;
      requested.frame_rate = Some(settings.fft.default_frame_rate);
      requested.max_frame_rate = Some(settings.fft.max_frame_rate);
      requested.gain = Some(settings.gain.tuner_gain);
      requested.hackrf_lna_gain = settings.gain.hackrf_lna_gain;
      requested.hackrf_vga_gain = settings.gain.hackrf_vga_gain;
      requested.hackrf_amp_enable = settings.gain.hackrf_amp_enable;
      let app_ppm = requested.app_ppm.unwrap_or_else(|| {
        settings
          .app_ppm
          .unwrap_or(settings.ppm)
          .round()
          .clamp(-200.0, 200.0) as i32
      });
      let use_app_ppm_correction = requested
        .use_app_ppm_correction
        .unwrap_or(settings.use_app_ppm_correction);
      requested.app_ppm = Some(app_ppm);
      requested.use_app_ppm_correction = Some(use_app_ppm_correction);
      requested.ppm = Some(if use_app_ppm_correction {
        0
      } else {
        requested
          .ppm
          .unwrap_or_else(|| settings.ppm.round().clamp(-200.0, 200.0) as i32)
      });
      requested.tuner_agc = Some(settings.gain.tuner_agc);
      requested.rtl_agc = Some(settings.gain.rtl_agc);
      requested.tuner_bandwidth = settings.gain.tuner_bandwidth;
      requested.mirror_spectrum_below_zero =
        Some(shared.mirror_spectrum_below_zero.load(Ordering::Relaxed));
      if active_source_id(shared) == source_id {
        if let Some((min, max)) = shared.active_frequency_range() {
          requested.min_frequency_hz = Some(min.max(0.0).round() as u64);
          requested.max_frequency_hz = Some(max.max(0.0).round() as u64);
        }
        requested.signal_area = shared.active_signal_area();
        requested.origin_id =
          shared.last_tune_origin_id.lock().unwrap().clone();
      }
      super::stream_manager::StreamOptions::Rx(requested)
    }
    other => other,
  }
}

fn request_active_rx_stream_options(
  shared: &SharedState,
  source_id: &str,
  options: super::stream_manager::RxStreamOptions,
  baseline: Option<super::stream_manager::RxStreamOptions>,
) {
  shared.request_active_rx_options(source_id, options.clone(), baseline);
  if let (Some(min), Some(max)) =
    (options.min_frequency_hz, options.max_frequency_hz)
  {
    shared.force_noise.store(false, Ordering::Relaxed);
    shared.set_channel_selection(
      options.signal_area.clone(),
      (min as f64, max as f64),
    );
  }
  if let Some(origin_id) = options.origin_id.as_ref() {
    *shared.last_tune_origin_id.lock().unwrap() = Some(origin_id.clone());
  }
  if let Some(mirror_below_zero) = options.mirror_spectrum_below_zero {
    shared
      .mirror_spectrum_below_zero
      .store(mirror_below_zero, Ordering::Relaxed);
  }
  let mut current = shared.sdr_settings.lock().unwrap();
  current.center_frequency = options.center_frequency_hz as u32;
  current.sample_rate = options.sample_rate_hz;
  current.fft.default_size = options.fft_size;
  if let Some(frame_rate) = options.frame_rate {
    current.fft.default_frame_rate = frame_rate;
  }
  if let Some(max_frame_rate) = options.max_frame_rate {
    current.fft.max_frame_rate = max_frame_rate;
  }
  if let Some(gain) = options.gain {
    current.gain.tuner_gain = gain;
  }
  if let Some(gain) = options.hackrf_lna_gain {
    current.gain.hackrf_lna_gain = Some(gain);
  }
  if let Some(gain) = options.hackrf_vga_gain {
    current.gain.hackrf_vga_gain = Some(gain);
  }
  if let Some(enabled) = options.hackrf_amp_enable {
    current.gain.hackrf_amp_enable = Some(enabled);
  }
  if let Some(ppm) = options.ppm {
    current.ppm = ppm as f64;
  }
  if let Some(ppm) = options.app_ppm {
    current.app_ppm = Some(ppm as f64);
  }
  if let Some(enabled) = options.use_app_ppm_correction {
    current.use_app_ppm_correction = enabled;
  }
  if let Some(enabled) = options.tuner_agc {
    current.gain.tuner_agc = enabled;
  }
  if let Some(enabled) = options.rtl_agc {
    current.gain.rtl_agc = enabled;
  }
  if let Some(bandwidth) = options.tuner_bandwidth {
    current.gain.tuner_bandwidth = Some(bandwidth);
  }
}

/// Range and center changes are already carried by managed stream option
/// events. The control-plane channel snapshot is only needed when the selected
/// channel metadata changes, avoiding duplicate Redux updates on every retune.
fn should_broadcast_channels_for_rx_options_update(
  previous: Option<&RxStreamOptions>,
  next: &RxStreamOptions,
) -> bool {
  previous.map_or(true, |previous| {
    previous.signal_area != next.signal_area
      || previous.mirror_spectrum_below_zero != next.mirror_spectrum_below_zero
  })
}

fn default_subscriber_scope() -> StreamControlScope {
  StreamControlScope::Subscriber
}

fn default_device_scope() -> StreamControlScope {
  StreamControlScope::Device
}

fn stream_control_scopes(mode: StreamMode) -> serde_json::Value {
  serde_json::json!({
    "pause": stream_control_scope(mode, StreamControlAction::Pause),
    "stop": stream_control_scope(mode, StreamControlAction::Stop),
    "settings": stream_control_scope(mode, StreamControlAction::Settings),
    "tune": stream_control_scope(mode, StreamControlAction::Tune),
  })
}

fn stream_source_capabilities(
  source: &serde_json::Value,
) -> SourceStreamCapabilities {
  let capability = source["capability"].as_str().unwrap_or("rx");
  let duplex_mode = source["duplex_mode"].as_str().unwrap_or("");
  SourceStreamCapabilities {
    can_receive: matches!(capability, "rx" | "tx_rx" | "mock"),
    can_transmit: matches!(capability, "tx" | "tx_rx"),
    full_duplex: duplex_mode.eq_ignore_ascii_case("full_duplex")
      || duplex_mode.eq_ignore_ascii_case("full-duplex"),
  }
}

#[cfg(test)]
mod sample_rate_tests {
  use super::normalize_mock_tx_monitor_sample_rate;

  #[test]
  fn mock_tx_monitor_rate_never_uses_waveform_rate_below_receive_floor() {
    assert_eq!(normalize_mock_tx_monitor_sample_rate(2_400_000), 3_200_000);
    assert_eq!(normalize_mock_tx_monitor_sample_rate(4_372_000), 4_372_000);
  }
}

pub fn stream_event_json(
  event: &StreamEvent,
  enc_key: &[u8; 32],
) -> Result<serde_json::Value, String> {
  let base = |key: &StreamKey, epoch: u64, revision: u64| {
    serde_json::json!({
      "sourceId": key.source_id,
      "mode": key.mode,
      "streamEpoch": epoch,
      "optionsRevision": revision,
    })
  };
  match event {
    StreamEvent::Opened {
      key,
      stream_epoch,
      options_revision,
      options,
    } => {
      let mut value = base(key, *stream_epoch, *options_revision);
      value["type"] = serde_json::json!("stream_opened");
      value["scope"] = serde_json::json!("device");
      value["options"] =
        serde_json::to_value(options).map_err(|e| e.to_string())?;
      Ok(value)
    }
    StreamEvent::OptionsApplied {
      key,
      stream_epoch,
      options_revision,
      options,
    } => {
      let mut value = base(key, *stream_epoch, *options_revision);
      value["type"] = serde_json::json!("stream_options_applied");
      value["scope"] = serde_json::json!("device");
      value["options"] =
        serde_json::to_value(options).map_err(|e| e.to_string())?;
      Ok(value)
    }
    StreamEvent::Frame(frame) => {
      // Connections receiving the same frame share one encrypt+base64 pass.
      let cache_key: EncodedFrameCacheKey = (
        ENCODED_FRAME_KIND_JSON,
        frame.key.source_id.clone(),
        frame.stream_epoch,
        frame.sequence,
        frame.timestamp as u64,
      );
      let encoded_iq = cached_encoded_frame(cache_key, || {
        let encrypted =
          crate::crypto::encrypt_payload_binary(enc_key, &frame.iq_data)
            .map_err(|_| ())?;
        Ok(
          base64::engine::general_purpose::STANDARD
            .encode(encrypted)
            .into_bytes(),
        )
      })
      .map_err(|_| "I/Q data encryption failed".to_string())?;
      let encoded_spectrum_iq = frame
        .spectrum_iq_data
        .as_ref()
        .map(|spectrum_iq| {
          let spectrum_cache_key: EncodedFrameCacheKey = (
            ENCODED_FRAME_KIND_SPECTRUM_JSON,
            frame.key.source_id.clone(),
            frame.stream_epoch,
            frame.sequence,
            frame.timestamp as u64,
          );
          cached_encoded_frame(spectrum_cache_key, || {
            let encrypted =
              crate::crypto::encrypt_payload_binary(enc_key, spectrum_iq)
                .map_err(|_| ())?;
            Ok(
              base64::engine::general_purpose::STANDARD
                .encode(encrypted)
                .into_bytes(),
            )
          })
        })
        .transpose()
        .map_err(|_| "Raw spectrum IQ data encryption failed".to_string())?;
      let encoded_demod_iq = frame
        .demod_iq_data
        .as_ref()
        .map(|demod_iq| {
          let demod_cache_key: EncodedFrameCacheKey = (
            ENCODED_FRAME_KIND_DEMOD_IQ_JSON,
            frame.key.source_id.clone(),
            frame.stream_epoch,
            frame.sequence,
            frame.timestamp as u64,
          );
          cached_encoded_frame(demod_cache_key, || {
            let encrypted =
              crate::crypto::encrypt_payload_binary(enc_key, demod_iq)
                .map_err(|_| ())?;
            Ok(
              base64::engine::general_purpose::STANDARD
                .encode(encrypted)
                .into_bytes(),
            )
          })
        })
        .transpose()
        .map_err(|_| "High-precision demodulation IQ encryption failed".to_string())?;
      let mut value =
        base(&frame.key, frame.stream_epoch, frame.options_revision);
      value["type"] = serde_json::json!("stream_frame");
      value["sequence"] = serde_json::json!(frame.sequence);
      value["timestamp"] = serde_json::json!(frame.timestamp);
      value["centerFrequencyHz"] = serde_json::json!(frame.center_frequency_hz);
      value["sampleRateHz"] = serde_json::json!(frame.sample_rate_hz);
      value["dataType"] = serde_json::json!("iq_raw");
      value["isTxPreview"] = serde_json::json!(frame.is_tx_preview);
      value["encrypted"] = serde_json::json!(true);
      value["iqData"] = serde_json::Value::String(
        String::from_utf8_lossy(&encoded_iq).into_owned(),
      );
      if let Some(encoded_spectrum_iq) = encoded_spectrum_iq {
        value["spectrumIqData"] = serde_json::Value::String(
          String::from_utf8_lossy(&encoded_spectrum_iq).into_owned(),
        );
      }
      if let Some(encoded_demod_iq) = encoded_demod_iq {
        value["demodIqData"] = serde_json::Value::String(
          String::from_utf8_lossy(&encoded_demod_iq).into_owned(),
        );
      }
      if let Some(encoding) = &frame.iq_sample_encoding {
        value["iqSampleEncoding"] = serde_json::to_value(encoding)
          .map_err(|error| error.to_string())?;
      }
      if let Some(correction) = frame.spectrum_ppm_correction {
        value["spectrumPpmCorrection"] = serde_json::json!({
          "correctionHz": correction.correction_hz,
          "inputPerOutput": correction.input_per_output,
          "sourceOffset": correction.source_offset,
        });
      }
      Ok(value)
    }
    StreamEvent::State {
      key,
      stream_epoch,
      options_revision,
      state,
      reason,
    } => {
      let mut value = base(key, *stream_epoch, *options_revision);
      value["type"] = serde_json::json!("stream_state");
      value["state"] = serde_json::json!(match state {
        StreamState::Opening => "opening",
        StreamState::Ready => "ready",
        StreamState::Stopping => "stopping",
        StreamState::Unavailable => "unavailable",
        StreamState::Error => "error",
      });
      value["reason"] = serde_json::json!(reason);
      Ok(value)
    }
    StreamEvent::Error {
      key,
      stream_epoch,
      options_revision,
      code,
      message,
    } => {
      let mut value = base(key, *stream_epoch, *options_revision);
      value["type"] = serde_json::json!("stream_error");
      value["code"] = serde_json::json!(code);
      value["message"] = serde_json::json!(message);
      Ok(value)
    }
  }
}

fn stream_error_json(
  subscription_id: &str,
  stream: &StreamKey,
  code: &str,
  message: &str,
) -> serde_json::Value {
  serde_json::json!({
    "type": "stream_error",
    "subscriptionId": subscription_id,
    "sourceId": stream.source_id,
    "mode": stream.mode,
    "streamEpoch": 0,
    "optionsRevision": 0,
    "code": code,
    "message": message,
  })
}

/// GET /ws/streams?token=<session_token> — authenticated multiplexed stream transport.
pub async fn stream_ws_upgrade_handler(
  ws: WebSocketUpgrade,
  Query(params): Query<WsQueryParams>,
  State(state): State<Arc<super::AppState>>,
) -> impl IntoResponse {
  let session = match state.session_store.validate(&params.token).await {
    Some(session) => session,
    None => {
      return (StatusCode::UNAUTHORIZED, "Invalid or expired session token")
        .into_response();
    }
  };

  let manager = state.stream_manager.clone();
  let shared = state.shared.clone();
  let broadcast_tx = state.broadcast_tx.clone();
  let cmd_tx = state.cmd_tx.clone();
  let source_runtime_manager = state.source_runtime_manager.clone();
  let session_token = session.token;
  let session_store = state.session_store.clone();
  let enc_key = shared.encryption_key;
  harden_websocket(ws).on_upgrade(move |socket| {
    handle_stream_connection(
      socket,
      shared,
      manager,
      source_runtime_manager,
      cmd_tx,
      broadcast_tx,
      enc_key,
      session_token,
      session_store,
      None,
    )
  })
}

/// GET /ws/streams/{stream_id}?token=<session_token> — authenticated single
/// logical stream transport. The multiplexed endpoint remains the preferred
/// client path; this route makes the stable stream URL directly usable.
pub async fn stream_identity_ws_upgrade_handler(
  ws: WebSocketUpgrade,
  Path(stream_id): Path<String>,
  Query(params): Query<WsQueryParams>,
  State(state): State<Arc<super::AppState>>,
) -> impl IntoResponse {
  let session = match state.session_store.validate(&params.token).await {
    Some(session) => session,
    None => {
      return (StatusCode::UNAUTHORIZED, "Invalid or expired session token")
        .into_response();
    }
  };

  let manager = state.stream_manager.clone();
  let shared = state.shared.clone();
  let broadcast_tx = state.broadcast_tx.clone();
  let source_runtime_manager = state.source_runtime_manager.clone();
  let cmd_tx = state.cmd_tx.clone();
  let session_token = session.token;
  let session_store = state.session_store.clone();
  let enc_key = shared.encryption_key;
  harden_websocket(ws).on_upgrade(move |socket| {
    handle_stream_connection(
      socket,
      shared,
      manager,
      source_runtime_manager,
      cmd_tx,
      broadcast_tx,
      enc_key,
      session_token,
      session_store,
      Some(stream_id),
    )
  })
}

async fn handle_stream_connection(
  socket: WebSocket,
  shared: Arc<SharedState>,
  manager: StreamingSourceModeManager,
  source_runtime_manager: SourceRuntimeManager,
  cmd_tx: std::sync::mpsc::Sender<super::types::SdrCommand>,
  broadcast_tx: tokio::sync::broadcast::Sender<String>,
  enc_key: [u8; 32],
  session_token: String,
  session_store: crate::session::SessionStore,
  expected_stream_id: Option<String>,
) {
  let (socket_sender, mut receiver) = socket.split();
  // Incoming control traffic never waits on a WebSocket frame write. Responses
  // share a bounded queue with the writer; stream events remain on their
  // existing bounded channel.
  let (sender, outbound_rx) = mpsc::channel::<Message>(32);
  let (event_tx, event_rx) = mpsc::channel::<StreamEvent>(32);
  let mut subscriptions: HashMap<String, (StreamKey, u64, JoinHandle<()>)> =
    HashMap::new();
  shared.client_count.fetch_add(1, Ordering::Relaxed);
  shared.authenticated_count.fetch_add(1, Ordering::Relaxed);

  let writer_session_store = session_store.clone();
  let writer_session_token = session_token.clone();
  let mut writer_task = tokio::spawn(run_stream_writer(
    socket_sender,
    outbound_rx,
    event_rx,
    enc_key,
    async move {
      writer_session_store
        .wait_until_invalid(&writer_session_token)
        .await;
    },
  ));

  let invalid_session = session_store.wait_until_invalid(&session_token);
  tokio::pin!(invalid_session);
  loop {
    tokio::select! {
      _ = &mut invalid_session => {
        let _ = tokio::time::timeout(
          std::time::Duration::from_millis(300),
          &mut writer_task,
        ).await;
        break;
      }
      writer_result = &mut writer_task => {
        let _ = writer_result;
        break;
      }
      message = receiver.next() => {
        let Some(Ok(message)) = message else { break; };
        if !session_store.is_active(&session_token).await {
          let _ = sender.try_send(Message::Close(None));
          let _ = tokio::time::timeout(
            std::time::Duration::from_millis(300),
            &mut writer_task,
          ).await;
          break;
        }
        let Message::Text(text) = message else {
          if matches!(message, Message::Close(_)) { break; }
          continue;
        };
        let Ok(command) = serde_json::from_str::<StreamCommand>(&text) else {
          let _ = sender.send(Message::Text(serde_json::json!({
            "type": "stream_error",
            "code": "protocol",
            "message": "invalid stream command",
          }).to_string().into())).await;
          continue;
        };
        match command {
          StreamCommand::Subscribe { scope, subscription_id, stream, options, delivery_policy } => {
            if scope != StreamControlScope::Subscriber {
              let error = stream_error_json(&subscription_id, &stream, "scope", "stream subscriptions are subscriber-scoped");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            }
            if subscriptions.contains_key(&subscription_id) {
              let error = stream_error_json(&subscription_id, &stream, "protocol", "subscription id is already active");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            }
            let source_snapshot = build_source_info_snapshot(&shared);
            let Some(source) = source_snapshot["sources"].as_array().and_then(|sources| {
              sources.iter().find(|source| source["id"].as_str() == Some(stream.source_id.as_str()))
            }) else {
              let error = stream_error_json(&subscription_id, &stream, "capability", "unknown source");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            };
            if !stream_options_valid(&options) {
              let error = stream_error_json(&subscription_id, &stream, "options", "invalid stream options");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            }
            let source_is_active =
              source_snapshot["active_source"].as_str() == Some(stream.source_id.as_str());
            let effective_subscribe_options =
              if source_is_active {
                resolve_authoritative_subscribe_options(
                  &shared,
                  &stream.source_id,
                  options,
                )
              } else {
                // A parallel source owns its own processor. Hydrating it from
                // the globally active device would silently retune the new
                // source to the wrong hardware settings.
                options
              };
            let capabilities = stream_source_capabilities(source);
            manager.register_source(stream.source_id.clone(), capabilities);
            let source_status = source["status"].as_str().unwrap_or("disconnected");
            let logical_mock_tx = stream.source_id == MOCK_TX_SOURCE_ID;
            let stream_state = match source_status {
              "connected" | "receiving" | "streaming" | "transmitting"
                if source_is_active || logical_mock_tx => "ready",
              "standby" if stream.mode == super::stream_manager::StreamMode::Tx => "opening",
              "loading" | "initializing" => "opening",
              _ => "unavailable",
            };
            let stream_identity =
              SourceStreamIdentity::from_session_token(&session_token, &stream.source_id, stream.mode);
            if expected_stream_id
              .as_deref()
              .is_some_and(|expected| expected != stream_identity.id())
            {
              let response = stream_error_json(
                &subscription_id,
                &stream,
                "stream_identity",
                "subscription does not match the stream URL",
              );
              let _ = sender.send(Message::Text(response.to_string().into())).await;
              continue;
            }
            let subscription_result = if stream.mode == StreamMode::Rx {
              manager.subscribe_with_pending_options(
                stream.clone(),
                effective_subscribe_options.clone(),
                delivery_policy,
              )
            } else {
              manager.subscribe_with_policy(
                stream.clone(),
                effective_subscribe_options.clone(),
                delivery_policy,
              )
            };
            let subscription = match subscription_result {
              Ok(subscription) => subscription,
              Err(error) => {
                let response = stream_error_json(&subscription_id, &stream, error.code(), &error.to_string());
                let _ = sender.send(Message::Text(response.to_string().into())).await;
                continue;
              }
            };
            if source_is_active && stream.mode == StreamMode::Rx {
              if let StreamOptions::Rx(options) = &effective_subscribe_options {
                if let Err(error) = manager.update_options_pending(
                  &stream,
                  StreamOptions::Rx(options.clone()),
                ) {
                  let response = stream_error_json(
                    &subscription_id,
                    &stream,
                    error.code(),
                    &error.to_string(),
                  );
                  let _ = sender.send(Message::Text(response.to_string().into())).await;
                  continue;
                }
                request_active_rx_stream_options(
                  &shared,
                  &stream.source_id,
                  options.clone(),
                  None,
                );
              }
            }
            if stream.source_id == MOCK_TX_SOURCE_ID {
              if let StreamOptions::Tx(tx_options) = &effective_subscribe_options {
              apply_tx_stream_options(tx_options, true);
              }
            }
            let mut stream_state = stream_state;
            if !source_is_active && stream.mode == StreamMode::Rx {
              source_runtime_manager.wait_if_stopping(&stream).await;
              let runtime_result = if source_runtime_manager.is_running(&stream) {
                // The runtime can outlive the last subscriber. A newly
                // created stream blocks frames until its options are confirmed,
                // even if the processor already has those exact settings.
                match manager.options(&stream) {
                  Some(StreamOptions::Rx(options)) => source_runtime_manager
                    .update_rx_options(&stream, options)
                    .map_err(|error| error.to_string()),
                  _ => Err("missing RX stream options".to_string()),
                }
              } else {
                let shared_for_open = shared.clone();
                let source_id = stream.source_id.clone();
                match tokio::task::spawn_blocking(move || {
                  let device = open_device_for_source_id(&shared_for_open, &source_id)?;
                  SdrProcessor::with_device(device)
                })
                .await
                {
                  Ok(Ok(processor)) => source_runtime_manager
                    .start(
                      stream.clone(),
                      capabilities,
                      processor,
                      effective_subscribe_options.clone(),
                      manager.clone(),
                    )
                    .await
                    .map_err(|error| error.to_string()),
                  Ok(Err(error)) => Err(error.to_string()),
                  Err(error) => Err(error.to_string()),
                }
              };
              match runtime_result {
                Ok(()) => stream_state = "ready",
                Err(error) => {
                  let response = stream_error_json(
                    &subscription_id,
                    &stream,
                    "startup",
                    &format!("failed to start source runtime: {error}"),
                  );
                  let _ = sender.send(Message::Text(response.to_string().into())).await;
                  continue;
                }
              }
            }
            let metrics = manager.metrics(&stream).expect("new stream has metrics");
            let manager_subscription_id = subscription.subscription_id();
            let response = serde_json::json!({
              "type": "stream_subscribed",
              "subscriptionId": subscription_id,
              "sourceId": stream.source_id,
              "mode": stream.mode,
              "streamId": stream_identity.id(),
              "streamPath": stream_identity.url_path(),
              "streamUrl": stream_identity.url_path(),
              "streamEpoch": metrics.stream_epoch,
              "optionsRevision": metrics.options_revision,
              "effectiveOptions": manager.options(&stream),
              "deliveryPolicy": subscription.delivery_policy(),
              "state": stream_state,
              "controlScopes": stream_control_scopes(stream.mode),
            });
            let event_tx_for_task = event_tx.clone();
            let event_key = stream.clone();
            let task = tokio::spawn(async move {
              let mut subscription = subscription;
              loop {
                match subscription.recv().await {
                  Ok(event) => {
                    if event_tx_for_task.send(event).await.is_err() { break; }
                  }
                  Err(broadcast::error::RecvError::Lagged(count)) => {
                    if event_tx_for_task.send(StreamEvent::Error {
                      key: event_key.clone(),
                      stream_epoch: 0,
                      options_revision: 0,
                      code: "lagged".to_string(),
                      message: format!("subscriber lagged by {count} frames"),
                    }).await.is_err() { break; }
                  }
                  Err(broadcast::error::RecvError::Closed) => break,
                }
              }
            });
            subscriptions.insert(subscription_id, (stream, manager_subscription_id, task));
            // Register the subscription before acknowledging it. The client
            // treats stream_subscribed as permission to immediately apply
            // effective options; sending the acknowledgement first creates a
            // race where update_options sees a missing subscription.
            if sender.send(Message::Text(response.to_string().into())).await.is_err() {
              break;
            }
          }
          StreamCommand::UpdateOptions { scope, subscription_id, stream, options } => {
            if scope != StreamControlScope::Device {
              let error = stream_error_json(&subscription_id, &stream, "scope", "stream options are device-scoped");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            }
            let Some((active_stream, _, _)) = subscriptions.get(&subscription_id) else {
              let error = stream_error_json(&subscription_id, &stream, "missing_stream", "subscription is not active");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            };
            if active_stream != &stream {
              let error = stream_error_json(&subscription_id, &stream, "protocol", "subscription stream does not match");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            }
            if !stream_options_valid(&options) {
              let response = stream_error_json(
                &subscription_id,
                &stream,
                "options",
                "invalid stream options",
              );
              let _ = sender.send(Message::Text(response.to_string().into())).await;
              continue;
            }
            let rx_device_options = match &options {
              StreamOptions::Rx(rx_options) => {
                if stream_rx_processor_settings(rx_options).is_none() {
                  let response = stream_error_json(
                    &subscription_id,
                    &stream,
                    "options",
                    "invalid RX stream options",
                  );
                  let _ = sender.send(Message::Text(response.to_string().into())).await;
                  continue;
                }
                Some(rx_options.clone())
              }
              StreamOptions::Tx(_) => None,
            };
            if let Some(rx_options) = rx_device_options.as_ref() {
              if stream.mode == StreamMode::Rx
                && active_source_id(&shared) == stream.source_id
                && !rx_stream_options_are_within_available_spectrum(
                  rx_options,
                  shared.available_spectrum,
                )
              {
                let response = stream_error_json(
                  &subscription_id,
                  &stream,
                  "frequency_range",
                  "RX stream options exceed the available spectrum",
                );
                let _ = sender.send(Message::Text(response.to_string().into())).await;
                continue;
              }
            }
            let previous_rx_options = manager.options(&stream).and_then(|previous| {
              match previous {
                StreamOptions::Rx(options) => Some(options),
                StreamOptions::Tx(_) => None,
              }
            });
            let mock_tx_options = if stream.source_id == MOCK_TX_SOURCE_ID {
              match &options {
                StreamOptions::Tx(tx_options) => Some(tx_options.clone()),
                StreamOptions::Rx(_) => None,
              }
            } else {
              None
            };
            let options_update = if rx_device_options.is_some() {
              manager.update_options_pending(&stream, options)
            } else {
              manager.update_options(&stream, options)
            };
            match options_update {
              Err(error) => {
                let response = stream_error_json(&subscription_id, &stream, error.code(), &error.to_string());
                let _ = sender.send(Message::Text(response.to_string().into())).await;
              }
              Ok((_, _, changed)) => {
                if let Some(rx_options) = rx_device_options.as_ref() {
                  // Managed RX options are device-scoped, not presentation-only.
                  // Frames are held until the source-owned acquisition path
                  // confirms this complete option set has reached the device.
                  if stream.mode == StreamMode::Rx
                    && active_source_id(&shared) != stream.source_id
                  {
                    if let Err(error) = source_runtime_manager
                      .update_rx_options(&stream, rx_options.clone())
                    {
                      let _ = manager.publish_error(
                        &stream,
                        "options_apply",
                        error.to_string(),
                      );
                    }
                  } else {
                    request_active_rx_stream_options(
                      &shared,
                      &stream.source_id,
                      rx_options.clone(),
                      previous_rx_options.clone(),
                    );
                  }
                  if changed {
                    if (rx_options.min_frequency_hz.is_some()
                      || rx_options.max_frequency_hz.is_some()
                      || rx_options.mirror_spectrum_below_zero.is_some())
                      && should_broadcast_channels_for_rx_options_update(
                        previous_rx_options.as_ref(),
                        rx_options,
                      )
                    {
                      broadcast_channels(&shared, &broadcast_tx);
                    }
                    if previous_rx_options.as_ref().map_or(true, |previous| {
                      previous.fft_size != rx_options.fft_size
                        || previous.frame_rate != rx_options.frame_rate
                    }) {
                      broadcast_signal_display_settings(
                        &shared,
                        &broadcast_tx,
                        rx_options.fft_size,
                        rx_options.frame_rate.unwrap_or(1),
                      );
                    }
                  }
                } else if changed {
                  if let Some(tx_options) = mock_tx_options.as_ref() {
                    apply_tx_stream_options(tx_options, true);
                  }
                }
              }
            }
          }
          StreamCommand::SetPaused { scope, subscription_id, stream, paused } => {
            if scope != StreamControlScope::Subscriber
              || stream_control_scope(stream.mode, StreamControlAction::Pause)
                != StreamControlScope::Subscriber
            {
              let error = stream_error_json(&subscription_id, &stream, "scope", "stream pause is subscriber-scoped");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            }
            let Some((active_stream, manager_subscription_id, _)) = subscriptions.get(&subscription_id) else {
              let error = stream_error_json(&subscription_id, &stream, "missing_stream", "subscription is not active");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            };
            if active_stream != &stream {
              let error = stream_error_json(&subscription_id, &stream, "protocol", "subscription stream does not match");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            }
            if let Err(error) = manager.set_subscriber_paused(
              &stream,
              *manager_subscription_id,
              paused,
            ) {
              let response = stream_error_json(
                &subscription_id,
                &stream,
                error.code(),
                &error.to_string(),
              );
              let _ = sender.send(Message::Text(response.to_string().into())).await;
            }
          }
          StreamCommand::RequestFrame { scope, subscription_id, stream } => {
            if scope != StreamControlScope::Subscriber {
              let error = stream_error_json(&subscription_id, &stream, "scope", "one-shot frames are subscriber-scoped operations");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            }
            let Some((active_stream, manager_subscription_id, _)) = subscriptions.get(&subscription_id) else {
              let error = stream_error_json(&subscription_id, &stream, "missing_stream", "subscription is not active");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            };
            if active_stream != &stream {
              let error = stream_error_json(&subscription_id, &stream, "protocol", "subscription stream does not match");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            }
            if let Err(error) = manager.request_next_frame(
              &stream,
              *manager_subscription_id,
            ) {
              let response = stream_error_json(
                &subscription_id,
                &stream,
                error.code(),
                &error.to_string(),
              );
              let _ = sender.send(Message::Text(response.to_string().into())).await;
              continue;
            }
            // Wake the acquisition worker even when every managed subscriber
            // is paused. The worker consumes the token for one fresh frame;
            // delivery remains scoped to the requesting subscriber.
            if stream.mode == super::stream_manager::StreamMode::Tx {
              // Tx standby has no continuous producer of its own. Let the
              // TxWorker consume every source-owned request so a managed
              // stream receives exactly one preview through the Tx frame bus.
              shared.mark_managed_tx_preview_requested(&stream.source_id);
            }
            let _ = cmd_tx.send(super::types::SdrCommand::RequestNextFrame);
          }
          StreamCommand::SetDelivery { scope, subscription_id, stream, delivery_policy } => {
            if scope != StreamControlScope::Subscriber {
              let error = stream_error_json(&subscription_id, &stream, "scope", "stream delivery policy is subscriber-scoped");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            }
            let Some((active_stream, manager_subscription_id, _)) = subscriptions.get(&subscription_id) else {
              let error = stream_error_json(&subscription_id, &stream, "missing_stream", "subscription is not active");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            };
            if active_stream != &stream {
              let error = stream_error_json(&subscription_id, &stream, "protocol", "subscription stream does not match");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            }
            if let Err(error) = manager.set_subscriber_delivery_policy(
              &stream,
              *manager_subscription_id,
              delivery_policy,
            ) {
              let response = stream_error_json(
                &subscription_id,
                &stream,
                error.code(),
                &error.to_string(),
              );
              let _ = sender.send(Message::Text(response.to_string().into())).await;
            }
          }
          StreamCommand::Unsubscribe { scope, subscription_id, stream, immediate } => {
            if scope != StreamControlScope::Subscriber {
              let error = stream_error_json(&subscription_id, &stream, "scope", "stream unsubscribe is subscriber-scoped");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            }
            let Some((active_stream, manager_subscription_id, task)) = subscriptions.remove(&subscription_id) else {
              let error = stream_error_json(&subscription_id, &stream, "missing_stream", "subscription is not active");
              let _ = sender.send(Message::Text(error.to_string().into())).await;
              continue;
            };
            task.abort();
            manager.unsubscribe(
              &active_stream,
              manager_subscription_id,
              immediate,
            );
            let response = serde_json::json!({
              "type": "stream_unsubscribe",
              "subscriptionId": subscription_id,
              "sourceId": active_stream.source_id,
              "mode": active_stream.mode,
            });
            if sender.send(Message::Text(response.to_string().into())).await.is_err() {
              break;
            }
          }
        }
      }
    }
  }

  cleanup_stream_subscriptions(&manager, &mut subscriptions).await;
  drop(sender);
  drop(event_tx);
  if !writer_task.is_finished() {
    writer_task.abort();
  }
  let _ = writer_task.await;
  shared.client_count.fetch_sub(1, Ordering::Relaxed);
  shared.authenticated_count.fetch_sub(1, Ordering::Relaxed);
}

async fn cleanup_stream_subscriptions(
  manager: &StreamingSourceModeManager,
  subscriptions: &mut HashMap<String, (StreamKey, u64, JoinHandle<()>)>,
) {
  let mut forwarders = Vec::with_capacity(subscriptions.len());
  for (_, (stream, id, task)) in subscriptions.drain() {
    task.abort();
    manager.unsubscribe(&stream, id, true);
    forwarders.push(task);
  }
  for forwarder in forwarders {
    let _ = forwarder.await;
  }
}

async fn run_stream_writer<S, F>(
  mut socket_sender: S,
  mut outbound_rx: mpsc::Receiver<Message>,
  mut event_rx: mpsc::Receiver<StreamEvent>,
  enc_key: [u8; 32],
  invalid_session: F,
) where
  S: futures_util::Sink<Message> + Unpin,
  F: std::future::Future<Output = ()> + Send,
{
  let mut outbound_open = true;
  let mut events_open = true;
  tokio::pin!(invalid_session);
  loop {
    if !outbound_open && !events_open {
      break;
    }
    tokio::select! {
      _ = &mut invalid_session => {
        let _ = tokio::time::timeout(
          std::time::Duration::from_millis(250),
          socket_sender.send(Message::Close(None)),
        ).await;
        break;
      }
      outbound = outbound_rx.recv(), if outbound_open => {
        let Some(message) = outbound else {
          outbound_open = false;
          continue;
        };
        if !send_writer_message_or_invalidation(
          &mut socket_sender,
          message,
          &mut invalid_session,
        ).await { break; }
      }
      event = event_rx.recv(), if events_open => {
        let Some(event) = event else {
          events_open = false;
          continue;
        };
        let Ok(payload) = stream_event_json(&event, &enc_key) else {
          continue;
        };
        if !send_writer_message_or_invalidation(
          &mut socket_sender,
          Message::Text(payload.to_string().into()),
          &mut invalid_session,
        ).await {
          break;
        }
      }
    }
  }
}

async fn send_writer_message_or_invalidation<S, F>(
  socket_sender: &mut S,
  message: Message,
  invalid_session: &mut std::pin::Pin<&mut F>,
) -> bool
where
  S: futures_util::Sink<Message> + Unpin,
  F: std::future::Future<Output = ()>,
{
  tokio::select! {
    result = socket_sender.send(message) => result.is_ok(),
    _ = invalid_session.as_mut() => {
      let _ = tokio::time::timeout(
        std::time::Duration::from_millis(250),
        socket_sender.send(Message::Close(None)),
      ).await;
      false
    }
  }
}

/// Presentation role carried by the source-scoped v2 I/Q envelope.
///
/// Epoch and sequence identify ordering, but they do not identify whether a
/// frame belongs to the Rx stream or to a Tx preview. Keep the wire values
/// stable because the first byte of the six-byte status/reserved area is used
/// for this enum and the remaining five bytes are reserved for future fields.
#[repr(u8)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IqFrameStatus {
  Receiving = 0,
  Standby = 1,
  Transmitting = 2,
  Paused = 3,
}

fn resolve_iq_frame_status(
  spectrum_data: &SpectrumData,
  is_paused: bool,
) -> IqFrameStatus {
  if spectrum_data.is_tx_preview == Some(true) {
    IqFrameStatus::Standby
  } else if spectrum_data.is_tx_monitor {
    IqFrameStatus::Transmitting
  } else if is_paused {
    IqFrameStatus::Paused
  } else {
    IqFrameStatus::Receiving
  }
}

/// Encode the source-scoped v2 I/Q envelope.
///
/// Layout: `NAPT`, version, flags, header length, source length, frame status,
/// five reserved bytes, stream epoch, sequence, timestamp, center frequency,
/// data type, sample rate, UTF-8 source ID, then the encrypted sample payload.
/// The source, generation, and presentation metadata let clients reject late
/// async decryptions and stale Tx preview frames without modifying the
/// checksum-sensitive waveform bytes.
pub fn encode_encrypted_iq_frame_v2(
  enc_key: &[u8; 32],
  spectrum_data: &super::types::SpectrumData,
  source_id: &str,
  stream_epoch: u64,
  sequence: u64,
  frame_status: IqFrameStatus,
) -> Result<Vec<u8>, ()> {
  const FIXED_HEADER_LEN: usize = 56;
  let source_bytes = source_id.as_bytes();
  let source_len = u16::try_from(source_bytes.len()).map_err(|_| ())?;
  let header_len = FIXED_HEADER_LEN
    .checked_add(source_bytes.len())
    .and_then(|length| u16::try_from(length).ok())
    .ok_or(())?;
  let encrypted_iq =
    crypto::encrypt_payload_binary(enc_key, &spectrum_data.iq_data).map_err(
      |_| {
        error!("I/Q data encryption failed");
      },
    )?;

  let mut payload =
    Vec::with_capacity(header_len as usize + encrypted_iq.len());
  payload.extend_from_slice(b"NAPT");
  payload.push(2);
  payload.push(u8::from(spectrum_data.is_mock_apt));
  payload.extend_from_slice(&header_len.to_le_bytes());
  payload.extend_from_slice(&source_len.to_le_bytes());
  payload.push(frame_status as u8);
  payload.extend_from_slice(&[0; 5]); // reserved for future frame metadata
  payload.extend_from_slice(&stream_epoch.to_le_bytes());
  payload.extend_from_slice(&sequence.to_le_bytes());
  payload.extend_from_slice(&(spectrum_data.timestamp as u64).to_le_bytes());
  payload.extend_from_slice(
    &(spectrum_data.center_frequency_hz.unwrap_or(0) as u64).to_le_bytes(),
  );
  payload.extend_from_slice(&1u32.to_le_bytes());
  payload
    .extend_from_slice(&spectrum_data.sample_rate.unwrap_or(0).to_le_bytes());
  payload.extend_from_slice(source_bytes);
  payload.extend_from_slice(&encrypted_iq);
  Ok(payload)
}

/// Encode display IQ and exact native-depth IQ in a v3 source frame. V2 stays
/// unchanged for U8 sources; v3 adds the encoding contract and separates the
/// display prefix from the high-precision demodulation bytes after decryption.
pub fn encode_encrypted_iq_frame_v3(
  enc_key: &[u8; 32],
  spectrum_data: &SpectrumData,
  source_id: &str,
  stream_epoch: u64,
  sequence: u64,
  frame_status: IqFrameStatus,
) -> Result<Vec<u8>, ()> {
  const FIXED_HEADER_LEN: usize = 60;
  let sample_encoding = spectrum_data
    .iq_sample_encoding
    .as_ref()
    .ok_or(())?;
  let bytes_per_element = sample_encoding.bytes_per_element().ok_or(())?;
  let component_bytes = bytes_per_element.checked_mul(2).ok_or(())?;
  if !matches!(sample_encoding.bits_per_element, 8 | 10 | 12 | 16)
    || sample_encoding.bits_per_element > sample_encoding.storage_bits_per_element
    || sample_encoding.element_type != "integer"
    || !matches!(sample_encoding.byte_order.as_str(), "little" | "big")
    || !matches!(sample_encoding.bit_alignment.as_str(), "left" | "right")
    || !spectrum_data.demod_iq_data.len().is_multiple_of(component_bytes)
    || spectrum_data
      .iq_data
      .len()
      .checked_mul(bytes_per_element)
      != Some(spectrum_data.demod_iq_data.len())
    || spectrum_data.iq_data.len() % 2 != 0
  {
    return Err(());
  }

  let source_bytes = source_id.as_bytes();
  let source_len = u16::try_from(source_bytes.len()).map_err(|_| ())?;
  let header_len = FIXED_HEADER_LEN
    .checked_add(source_bytes.len())
    .and_then(|length| u16::try_from(length).ok())
    .ok_or(())?;
  let display_len = u32::try_from(spectrum_data.iq_data.len()).map_err(|_| ())?;
  let mut plaintext = Vec::with_capacity(
    spectrum_data.iq_data.len() + spectrum_data.demod_iq_data.len(),
  );
  plaintext.extend_from_slice(&spectrum_data.iq_data);
  plaintext.extend_from_slice(&spectrum_data.demod_iq_data);
  let encrypted_iq =
    crypto::encrypt_payload_binary(enc_key, &plaintext).map_err(|_| {
      error!("High-precision I/Q data encryption failed");
    })?;

  let mut payload = Vec::with_capacity(header_len as usize + encrypted_iq.len());
  payload.extend_from_slice(b"NAPT");
  payload.push(3);
  payload.push(u8::from(spectrum_data.is_mock_apt));
  payload.extend_from_slice(&header_len.to_le_bytes());
  payload.extend_from_slice(&source_len.to_le_bytes());
  payload.push(frame_status as u8);
  payload.push(0); // Freshness flag; zero means fresh.
  payload.push(sample_encoding.bits_per_element);
  payload.push(sample_encoding.storage_bits_per_element);
  let encoding_flags = u8::from(sample_encoding.signed)
    | (u8::from(sample_encoding.byte_order == "big") << 1)
    | (u8::from(sample_encoding.bit_alignment == "left") << 2);
  payload.push(encoding_flags);
  payload.push(0); // Reserved for future encoding metadata.
  payload.extend_from_slice(&stream_epoch.to_le_bytes());
  payload.extend_from_slice(&sequence.to_le_bytes());
  payload.extend_from_slice(&(spectrum_data.timestamp as u64).to_le_bytes());
  payload.extend_from_slice(
    &(spectrum_data.center_frequency_hz.unwrap_or(0) as u64).to_le_bytes(),
  );
  payload.extend_from_slice(&1u32.to_le_bytes());
  payload.extend_from_slice(&spectrum_data.sample_rate.unwrap_or(0).to_le_bytes());
  payload.extend_from_slice(&display_len.to_le_bytes());
  payload.extend_from_slice(source_bytes);
  payload.extend_from_slice(&encrypted_iq);
  Ok(payload)
}

fn encode_encrypted_iq_frame(
  enc_key: &[u8; 32],
  spectrum_data: &SpectrumData,
  source_id: &str,
  stream_epoch: u64,
  sequence: u64,
  frame_status: IqFrameStatus,
) -> Result<Vec<u8>, ()> {
  if !spectrum_data.demod_iq_data.is_empty() {
    encode_encrypted_iq_frame_v3(
      enc_key,
      spectrum_data,
      source_id,
      stream_epoch,
      sequence,
      frame_status,
    )
  } else {
    encode_encrypted_iq_frame_v2(
      enc_key,
      spectrum_data,
      source_id,
      stream_epoch,
      sequence,
      frame_status,
    )
  }
}

async fn send_encrypted_iq_frame(
  ws_sender: &mut futures_util::stream::SplitSink<WebSocket, Message>,
  enc_key: &[u8; 32],
  spectrum_data: &super::types::SpectrumData,
  frame_status: IqFrameStatus,
) -> Result<(), ()> {
  let metrics = crate::performance::pipeline_metrics();
  let binary_payload = {
    let _span = crate::performance::ProfilingSpan::start(
      metrics,
      crate::performance::Stage::EncryptSerialize,
    );
    // Subscribers of the same broadcast frame share one encoded payload.
    let cache_key: EncodedFrameCacheKey = (
      1 + frame_status as u8,
      spectrum_data.source_id.clone(),
      spectrum_data.stream_epoch,
      spectrum_data.sequence,
      spectrum_data.timestamp as u64,
    );
    cached_encoded_frame(cache_key, || {
      encode_encrypted_iq_frame(
        enc_key,
        spectrum_data,
        &spectrum_data.source_id,
        spectrum_data.stream_epoch,
        spectrum_data.sequence,
        frame_status,
      )
    })?
  };
  metrics.increment(crate::performance::CounterKind::Copies, 1);
  metrics.increment(
    crate::performance::CounterKind::CopiedBytes,
    binary_payload.len() as u64,
  );

  // Binary frames keep the hot data path compact and avoid JSON encoding costs.
  let _span = crate::performance::ProfilingSpan::start(
    metrics,
    crate::performance::Stage::WebSocketSend,
  );
  let result = ws_sender
    .send(Message::Binary(binary_payload.into()))
    .await
    .map_err(|_| ());
  if result.is_ok() {
    metrics.increment(crate::performance::CounterKind::FramesConsumed, 1);
  }
  result
}

fn should_send_source_iq_frame(
  source_id: &str,
  is_paused: bool,
  allow_next_paused_frame: bool,
  tx_transmitting: bool,
) -> bool {
  if !is_paused || allow_next_paused_frame {
    return true;
  }
  is_tx_monitor_source_id(source_id) && tx_transmitting
}

fn is_tx_monitor_source_id(source_id: &str) -> bool {
  matches!(source_id, "mock-tx" | "mock-apt" | "hackrf_one")
    || source_id.starts_with("hackrf_one-")
}

fn source_iq_v2_frame_matches_source(
  subscribed_source_id: &str,
  frame_source_id: &str,
) -> bool {
  subscribed_source_id == frame_source_id
}

fn is_frame_after_paused_request(
  frame_epoch: u64,
  frame_sequence: u64,
  request_epoch: u64,
  request_sequence_floor: u64,
) -> bool {
  frame_epoch == request_epoch && frame_sequence > request_sequence_floor
}

/// Return a paused-frame request only when it belongs to this source socket.
///
/// The global allowance is deliberately never swapped here: doing so would
/// let an old source socket consume a request intended for the newly selected
/// source before that source can publish its first frame.
fn take_source_owned_paused_frame_request(
  shared: &SharedState,
  source_id: &str,
) -> Option<(u64, u64)> {
  shared.paused_frame_request_for_source(source_id)
}

fn drain_latest_source_iq_frame(
  spectrum_rx: &mut broadcast::Receiver<Arc<super::types::SpectrumData>>,
  source_id: &str,
  mut latest: Arc<super::types::SpectrumData>,
) -> Arc<super::types::SpectrumData> {
  loop {
    match spectrum_rx.try_recv() {
      Ok(candidate) => {
        if source_iq_v2_frame_matches_source(source_id, &candidate.source_id) {
          latest = candidate;
        }
      }
      Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
      Err(
        broadcast::error::TryRecvError::Empty
        | broadcast::error::TryRecvError::Closed,
      ) => break,
    }
  }
  latest
}

fn drain_latest_source_iq_frame_after_request(
  spectrum_rx: &mut broadcast::Receiver<Arc<super::types::SpectrumData>>,
  source_id: &str,
  request_epoch: u64,
  request_sequence_floor: u64,
  initial: Arc<super::types::SpectrumData>,
) -> Option<Arc<super::types::SpectrumData>> {
  let is_valid_frame = |candidate: &Arc<super::types::SpectrumData>| -> bool {
    source_iq_v2_frame_matches_source(source_id, &candidate.source_id)
      && is_frame_after_paused_request(
        candidate.stream_epoch,
        candidate.sequence,
        request_epoch,
        request_sequence_floor,
      )
  };

  if is_valid_frame(&initial) {
    return Some(initial);
  }

  while let Ok(candidate) = spectrum_rx.try_recv() {
    if is_valid_frame(&candidate) {
      return Some(candidate);
    }
  }
  None
}

#[cfg(test)]
fn source_kind_hint_from_id(source_id: &str) -> Option<&'static str> {
  if source_id.starts_with("rtl-sdr") || source_id.starts_with("rtl_sdr") {
    return Some("rtl-sdr");
  }
  if source_id.starts_with("hackrf_one") || source_id.starts_with("hackrf") {
    return Some("hackrf_one");
  }
  None
}

#[cfg(test)]
fn source_iq_subscription_matches_active_source(
  shared: &SharedState,
  source_id: &str,
  stream_key: &str,
) -> bool {
  let active_id = active_source_id(shared);
  if active_id == source_id {
    return true;
  }
  if active_id.starts_with("mock") && source_id.starts_with("mock") {
    return true;
  }

  let snapshot = build_source_info_snapshot(shared);
  let Some(sources) = snapshot["sources"].as_array() else {
    return false;
  };
  let active_source = sources
    .iter()
    .find(|source| source["id"].as_str() == Some(active_id.as_str()));
  if active_source
    .and_then(|source| source["stream_key"].as_str())
    .is_some_and(|active_stream_key| active_stream_key == stream_key)
  {
    return true;
  }

  let requested_source = sources
    .iter()
    .find(|source| source["id"].as_str() == Some(source_id));
  let Some(active_source) = active_source else {
    return false;
  };

  let active_kind = active_source["kind"].as_str().unwrap_or("");
  let requested_kind = requested_source
    .and_then(|source| source["kind"].as_str())
    .or_else(|| source_kind_hint_from_id(source_id))
    .unwrap_or("");
  if active_kind.starts_with("mock")
    || requested_kind.starts_with("mock")
    || active_kind != requested_kind
  {
    return false;
  }

  let active_serial =
    active_source["serial_number"].as_str().unwrap_or("").trim();
  let requested_serial = requested_source
    .and_then(|source| source["serial_number"].as_str())
    .unwrap_or("")
    .trim();
  if !active_serial.is_empty() && active_serial == requested_serial {
    return true;
  }

  sources
    .iter()
    .filter(|source| source["kind"].as_str() == Some(active_kind))
    .count()
    == 1
}

pub(crate) async fn handle_source_iq_connection(
  socket: WebSocket,
  shared: Arc<SharedState>,
  spectrum_tx: broadcast::Sender<Arc<super::types::SpectrumData>>,
  enc_key: [u8; 32],
  source_id: String,
  _stream_key: String,
  session_token: String,
  session_store: crate::session::SessionStore,
) {
  let (mut ws_sender, mut ws_receiver) = socket.split();
  let mut spectrum_rx = spectrum_tx.subscribe();

  shared.client_count.fetch_add(1, Ordering::Relaxed);
  shared.authenticated_count.fetch_add(1, Ordering::Relaxed);

  let invalid_session = session_store.wait_until_invalid(&session_token);
  tokio::pin!(invalid_session);
  loop {
    tokio::select! {
      biased;
      _ = &mut invalid_session => {
        let _ = tokio::time::timeout(std::time::Duration::from_millis(250), ws_sender.send(Message::Close(None))).await;
        break;
      }
      spectrum_result = spectrum_rx.recv() => {
        match spectrum_result {
          Ok(spectrum_data) => {
            if !source_iq_v2_frame_matches_source(
              &source_id,
              &spectrum_data.source_id,
            )
            {
              continue;
            }
            let is_paused = shared.is_paused.load(Ordering::SeqCst);
            let paused_request = if is_paused {
              take_source_owned_paused_frame_request(&shared, &source_id)
            } else {
              None
            };
            let spectrum_data = if let Some((request_epoch, request_floor)) =
              paused_request
            {
              let Some(fresh_frame) = drain_latest_source_iq_frame_after_request(
                &mut spectrum_rx,
                &source_id,
                request_epoch,
                request_floor,
                spectrum_data,
              ) else {
                // Keep the request token armed. The next broadcast may be the
                // first frame produced after the new settings are applied.
                continue;
              };
              shared.clear_paused_frame_request();
              fresh_frame
            } else {
              drain_latest_source_iq_frame(
                &mut spectrum_rx,
                &source_id,
                spectrum_data,
              )
            };
            let allow_next_paused_frame = paused_request.is_some();
            let is_tx_monitor = spectrum_data.is_tx_monitor
              && spectrum_data.is_tx_preview != Some(true);
            if !should_send_source_iq_frame(
              &source_id,
              is_paused,
              allow_next_paused_frame,
              is_tx_monitor,
            ) {
              continue;
            }
            if send_encrypted_iq_frame(
              &mut ws_sender,
              &enc_key,
              &spectrum_data,
              resolve_iq_frame_status(
                &spectrum_data,
                is_paused,
              ),
            ).await.is_err() {
              break;
            }
          }
          Err(broadcast::error::RecvError::Lagged(n)) => {
            crate::performance::pipeline_metrics().increment(
              crate::performance::CounterKind::FramesDropped,
              n,
            );
            debug!("Source I/Q client lagged by {} spectrum frames, skipping", n);
            continue;
          }
          Err(_) => break,
        }
      }
      client_msg = ws_receiver.next() => {
        match client_msg {
          Some(Ok(Message::Close(_))) | None => break,
          Some(Ok(Message::Text(text))) => {
            if !session_store.is_active(&session_token).await {
              let _ = ws_sender.send(Message::Close(None)).await;
              break;
            }
            if let Ok(message) = serde_json::from_str::<WebSocketMessage>(&text) {
              if message.message_type == "request_next_frame" {
                let snapshot = build_source_info_snapshot(&shared);
                let is_tx_source = is_tx_preview_source(&snapshot, &source_id);
                if is_tx_source {
                  apply_tx_preview_settings(&message, source_id == MOCK_TX_SOURCE_ID);
                }
                if is_tx_source && source_id != MOCK_TX_SOURCE_ID {
                  let frame = build_tx_preview_frame(&shared, &source_id);
                  if send_encrypted_iq_frame(
                    &mut ws_sender,
                    &enc_key,
                    &frame,
                    IqFrameStatus::Standby,
                  )
                  .await
                  .is_err()
                  {
                    break;
                  }
                } else if source_id == MOCK_TX_SOURCE_ID {
                  // Mock Tx standby deliberately does not run through the
                  // general SDR loop. A source-I/Q request must therefore
                  // synthesize and return its preview here; merely arming a
                  // paused-frame token leaves the monitor with no producer.
                  let frame = build_mock_tx_standby_preview_frame(&shared);
                  if send_encrypted_iq_frame(
                    &mut ws_sender,
                    &enc_key,
                    &frame,
                    IqFrameStatus::Standby,
                  )
                  .await
                  .is_err()
                  {
                    break;
                  }
                }
              }
            }
          }
          Some(Ok(_)) => continue,
          Some(Err(e)) => {
            warn!("Source I/Q WebSocket error: {}", e);
            break;
          }
        }
      }
    }
  }

  shared.authenticated_count.fetch_sub(1, Ordering::Relaxed);
  shared.client_count.fetch_sub(1, Ordering::Relaxed);
}

/// Manages an authenticated WebSocket connection.
///
/// This function is responsible for:
/// 1. Synchronizing the client with the initial device state (connection, settings, channels).
/// 2. Starting a background loop to stream encrypted spectrum data.
/// 3. Handling incoming WebSocket messages (commands) from the client.
/// 4. Managing connection lifetime and cleanup.
///
/// # Arguments
/// * `socket` - The upgraded WebSocket connection.
/// * `shared` - Shared application state across all connections.
/// * `broadcast_tx` - Channel for broadcasting text-based updates.
/// * `spectrum_tx` - Channel for broadcasting high-frequency spectrum data.
/// * `cmd_tx` - Channel for sending commands to the SDR I/O thread.
/// * `enc_key` - 256-bit AES key for payload encryption.
pub async fn handle_ws_connection(
  socket: WebSocket,
  shared: Arc<SharedState>,
  broadcast_tx: broadcast::Sender<String>,
  _spectrum_tx: broadcast::Sender<Arc<super::types::SpectrumData>>,
  cmd_tx: std::sync::mpsc::Sender<super::types::SdrCommand>,
  _enc_key: [u8; 32],
  session_token: String,
  session_store: crate::session::SessionStore,
) {
  let (mut ws_sender, mut ws_receiver) = socket.split();
  let mut broadcast_rx = broadcast_tx.subscribe();

  shared.client_count.fetch_add(1, Ordering::Relaxed);
  shared.authenticated_count.fetch_add(1, Ordering::Relaxed);
  let _ = reconcile_stale_device_snapshot(&shared);

  // Send initial source snapshot
  let initial_defaults = build_signals_defaults_snapshot();
  if let Ok(defaults_json) = serde_json::to_string(&initial_defaults) {
    if ws_sender
      .send(Message::Text(defaults_json.into()))
      .await
      .is_err()
    {
      shared.authenticated_count.fetch_sub(1, Ordering::Relaxed);
      shared.client_count.fetch_sub(1, Ordering::Relaxed);
      return;
    }
  }

  let initial_status = build_source_info_snapshot(&shared);

  if let Ok(status_json) = serde_json::to_string(&initial_status) {
    if ws_sender
      .send(Message::Text(status_json.into()))
      .await
      .is_err()
    {
      shared.authenticated_count.fetch_sub(1, Ordering::Relaxed);
      shared.client_count.fetch_sub(1, Ordering::Relaxed);
      return;
    }
  }

  // Send initial active source payload
  let active_id = active_source_id(&shared);
  let paused = shared.is_source_paused(&active_id);
  let active_source_payload = serde_json::json!({
    "type": "active_source",
    "source_id": active_id,
    "source_mode": if paused { "file" } else { "live" },
  });
  if let Ok(active_json) = serde_json::to_string(&active_source_payload) {
    if ws_sender
      .send(Message::Text(active_json.into()))
      .await
      .is_err()
    {
      shared.authenticated_count.fetch_sub(1, Ordering::Relaxed);
      shared.client_count.fetch_sub(1, Ordering::Relaxed);
      return;
    }
  }

  let initial_channels = build_channels_snapshot(&shared);
  if let Ok(channels_json) = serde_json::to_string(&initial_channels) {
    if ws_sender
      .send(Message::Text(channels_json.into()))
      .await
      .is_err()
    {
      shared.authenticated_count.fetch_sub(1, Ordering::Relaxed);
      shared.client_count.fetch_sub(1, Ordering::Relaxed);
      return;
    }
  }

  // Encrypted streaming loop
  let invalid_session = session_store.wait_until_invalid(&session_token);
  tokio::pin!(invalid_session);
  loop {
    tokio::select! {
      biased;
      _ = &mut invalid_session => {
        let _ = tokio::time::timeout(std::time::Duration::from_millis(250), ws_sender.send(Message::Close(None))).await;
        break;
      }
      broadcast_result = broadcast_rx.recv() => {
        match broadcast_result {
          Ok(plaintext_json) => {
            // Status messages must remain plaintext so the frontend can react
            // immediately (connected/loading/disconnected/stale) without needing
            // to decrypt them.
            // Capture status messages also need to be plaintext for the frontend
            // to handle capture state updates properly.
            if plaintext_json.contains("\"type\":\"status\"")
              || plaintext_json.contains("\"type\":\"source_info\"")
              || plaintext_json.contains("\"type\":\"signals_defaults\"")
              || plaintext_json.contains("\"type\":\"capture_status\"")
              || plaintext_json.contains("\"type\":\"channels\"")
              // A source-switch failure must reach the initiating browser;
              // otherwise its local selection waits forever for an active
              // source confirmation that will never arrive.
              || plaintext_json.contains("\"type\":\"error\"")
            {
              if ws_sender.send(Message::Text(plaintext_json.into())).await.is_err() {
                break;
              }
              continue;
            }
          }
          Err(broadcast::error::RecvError::Lagged(n)) => {
            debug!("Client lagged by {} frames, skipping", n);
            continue;
          }
          Err(_) => break,
        }
      }
      client_msg = ws_receiver.next() => {
        match client_msg {
          Some(Ok(Message::Text(text))) => {
            if !session_store.is_active(&session_token).await {
              let _ = ws_sender.send(Message::Close(None)).await;
              break;
            }
            match serde_json::from_str::<WebSocketMessage>(&text) {
              Ok(message) => {
                if let Err(e) = message.validate() {
                  warn!("Invalid WebSocket message received: {}", e);
                  continue;
                }
                if message.message_type == "get_hardware_info" {
                  info!("Client requested hardware info");
                  let _device_connected = shared.device_connected.load(Ordering::Relaxed);
                  let sample_rate = shared.sdr_settings.lock().unwrap().sample_rate;
                  let available_spectrum = shared
                    .available_spectrum
                    .unwrap_or((0.0, 30_000_000_000.0));

                  // Hardware range: 0 to 1.7e9 as requested for RTL-SDR and mock
                  let response = super::types::HardwareInfoResponse {
                    message_type: "hardware_info".to_string(),
                    hardware_freq_range: super::types::HardwareFreqRange {
                      min: available_spectrum.0,
                      max: available_spectrum.1,
                    },
                    sample_rate,
                  };

                  if let Ok(response_json) = serde_json::to_string(&response) {
                    if ws_sender.send(Message::Text(response_json.into())).await.is_err() {
                      break;
                    }
                  }
                } else {
                  handle_message_for_session(&cmd_tx, &shared, &broadcast_tx, message, Some(&session_token));
                }
              }
              Err(e) => {
                warn!("Failed to deserialize WebSocket message: {:?}, raw text: {}", e, text);
              }
            }
          }
          Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
          _ => {}
        }
      }
    }
  }

  let _ = cmd_tx.send(super::types::SdrCommand::StopCapture { job_id: None });

  shared.authenticated_count.fetch_sub(1, Ordering::Relaxed);
  shared.client_count.fetch_sub(1, Ordering::Relaxed);
}

/// Handle incoming WebSocket messages from clients.
/// Sends commands to the dedicated I/O thread via mpsc channel — never blocks.
fn is_device_scoped_control(message: &WebSocketMessage) -> bool {
  match message.message_type.as_str() {
    "restart_device" | "select_source" => true,
    "status" => message.source_id.is_none(),
    _ => false,
  }
}

pub fn handle_message(
  cmd_tx: &std::sync::mpsc::Sender<super::types::SdrCommand>,
  shared: &Arc<SharedState>,
  broadcast_tx: &tokio::sync::broadcast::Sender<String>,
  message: WebSocketMessage,
) {
  handle_message_for_session(cmd_tx, shared, broadcast_tx, message, None);
}

fn handle_message_for_session(
  cmd_tx: &std::sync::mpsc::Sender<super::types::SdrCommand>,
  shared: &Arc<SharedState>,
  broadcast_tx: &tokio::sync::broadcast::Sender<String>,
  message: WebSocketMessage,
  session_token: Option<&str>,
) {
  if is_device_scoped_control(&message)
    && message.scope == Some(StreamControlScope::Subscriber)
  {
    warn!(
      "Ignoring subscriber-scoped device control: type={}",
      message.message_type
    );
    return;
  }

  match message.message_type.as_str() {
    "status" if message.source_id.is_none() => {
      let status = message.status.as_deref();
      let enabled = is_transmit_status(status);
      let device = message
        .tx_device
        .clone()
        .unwrap_or_else(|| shared.device_info.lock().unwrap().clone());
      let is_mock_tx_device = is_mock_tx_device_label(&device);
      let mut tx_source_id = message.tx_source_id.clone();
      info!(
        "Received status message: status={:?}, enabled={}, device={}",
        status, enabled, device
      );
      let serial_number = if is_mock_tx_device {
        MOCK_TX_SOURCE_ID.to_string()
      } else if enabled {
        let Some((target_source_id, target_serial)) = resolve_hackrf_tx_target(
          shared,
          message.tx_source_id.as_deref(),
          &device,
        ) else {
          warn!(
            "Rejecting TX start: no unambiguous HackRF target for {device}"
          );
          let payload = serde_json::json!({
            "type": "error",
            "source_id": message.tx_source_id.as_deref().unwrap_or(&device),
            "code": "tx_source_unavailable",
            "message": "The requested HackRF transmit source is unavailable.",
          });
          let _ = broadcast_tx.send(payload.to_string());
          return;
        };
        tx_source_id = Some(target_source_id.clone());
        if active_source_id(shared) != target_source_id
          && shared.pending_source_switch().as_deref()
            != Some(target_source_id.as_str())
        {
          shared.request_source_switch(&target_source_id);
          if let Err(error) =
            cmd_tx.send(super::types::SdrCommand::SetActiveSource {
              source_id: target_source_id.clone(),
              sample_rate: None,
            })
          {
            shared.clear_pending_source_switch(&target_source_id);
            warn!(
              "Unable to activate HackRF TX source {target_source_id}: {error}"
            );
            let payload = serde_json::json!({
              "type": "error",
              "source_id": target_source_id,
              "code": "tx_source_switch_failed",
              "message": "Unable to activate the requested HackRF transmit source.",
            });
            let _ = broadcast_tx.send(payload.to_string());
            return;
          }
        }
        target_serial
      } else {
        shared.device_serial.lock().unwrap().clone()
      };
      let mut sdr_settings = shared.sdr_settings.lock().unwrap().clone();
      let mut tx_center_frequency_hz = if is_mock_tx_device {
        let current_tx_center =
          *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap();
        if current_tx_center > 0.0 {
          current_tx_center.round() as u64
        } else {
          sdr_settings.center_frequency as u64
        }
      } else {
        sdr_settings.center_frequency as u64
      };
      if let Some(center_frequency) = message.center_frequency {
        let center_hz = center_frequency.round().clamp(1.0, u32::MAX as f64);
        tx_center_frequency_hz = center_hz as u64;
        if !is_mock_tx_device {
          sdr_settings.center_frequency = center_hz as u32;
        }
      }
      if let Some(view_center_hz) = message.view_center_hz {
        let view_hz = view_center_hz.round().clamp(1.0, u32::MAX as f64);
        *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap() = view_hz;
      }
      if let Some(sample_rate) = message.sample_rate {
        let sample_rate_hz =
          sample_rate.round().clamp(1.0, u32::MAX as f64) as u32;
        if is_mock_tx_device {
          crate::safety::TX_MONITOR_SAMPLE_RATE_HZ.store(
            normalize_mock_tx_monitor_sample_rate(sample_rate_hz),
            Ordering::Relaxed,
          );
        }
        let is_mock_tx_active_receiver =
          is_mock_tx_device_label(&shared.device_info.lock().unwrap());
        if is_mock_tx_active_receiver {
          sdr_settings.sample_rate =
            normalize_mock_tx_monitor_sample_rate(sample_rate_hz);
        }
      }
      if let Some(vga_gain) = message.hackrf_vga_gain {
        sdr_settings.gain.hackrf_vga_gain = Some(vga_gain);
      }
      if let Some(lna_gain) = message.hackrf_lna_gain {
        sdr_settings.gain.hackrf_lna_gain = Some(lna_gain);
      }
      if let Some(amp_enabled) = message.hackrf_amp_enable {
        sdr_settings.gain.hackrf_amp_enable = Some(amp_enabled);
      }
      if let Some(tuner_agc) = message.tuner_agc {
        sdr_settings.gain.tuner_agc = tuner_agc;
      }
      if let Some(rtl_agc) = message.rtl_agc {
        sdr_settings.gain.rtl_agc = rtl_agc;
      }
      if let Some(ppm) = message.ppm {
        sdr_settings.ppm = ppm as f64;
      }

      // safety and hopping configuration updates
      let safety_enabled = message.tx_safety_enabled.unwrap_or(
        shared
          .tx_safety_enabled
          .load(std::sync::atomic::Ordering::Relaxed),
      );
      let safety_limit = message
        .tx_safety_limit
        .clone()
        .unwrap_or_else(|| shared.tx_safety_limit.lock().unwrap().clone());

      shared
        .tx_safety_enabled
        .store(safety_enabled, std::sync::atomic::Ordering::Relaxed);
      *shared.tx_safety_limit.lock().unwrap() = safety_limit.clone();

      crate::safety::TX_SAFETY_ENABLED
        .store(safety_enabled, std::sync::atomic::Ordering::Relaxed);
      crate::safety::TX_SAFETY_LIMIT_IS_PERSON.store(
        safety_limit == "person",
        std::sync::atomic::Ordering::Relaxed,
      );

      if let Some(hop_type) = &message.tx_hop_type {
        *shared.tx_hop_type.lock().unwrap() = hop_type.clone();
        crate::safety::TX_HOP_TYPE_IS_RANGE
          .store(hop_type == "range", std::sync::atomic::Ordering::Relaxed);
      }
      if let Some(hop_start) = message.tx_hop_start_frequency_hz {
        *shared.tx_hop_start_frequency_hz.lock().unwrap() = hop_start;
        *crate::safety::TX_HOP_START_HZ.lock().unwrap() = hop_start;
      }
      if let Some(hop_end) = message.tx_hop_end_frequency_hz {
        *shared.tx_hop_end_frequency_hz.lock().unwrap() = hop_end;
        *crate::safety::TX_HOP_END_HZ.lock().unwrap() = hop_end;
      }
      if let Some(hop_channels) = &message.tx_hop_channels {
        *shared.tx_hop_channels.lock().unwrap() = hop_channels.clone();
        let mut mask: u32 = 0;
        for ch in hop_channels {
          if ch.eq_ignore_ascii_case("a") {
            mask |= 1;
          } else if ch.eq_ignore_ascii_case("b") {
            mask |= 2;
          } else if ch.eq_ignore_ascii_case("c") {
            mask |= 4;
          }
        }
        crate::safety::TX_HOP_CHANNELS_MASK
          .store(mask, std::sync::atomic::Ordering::Relaxed);
      }
      if let Some(hop_rate) = message.tx_hop_rate_hz {
        *shared.tx_hop_rate_hz.lock().unwrap() = hop_rate;
        *crate::safety::TX_HOP_RATE_HZ.lock().unwrap() = hop_rate;
      }

      let tx_signal = normalize_tx_signal(message.tx_signal.as_deref());
      *crate::safety::TX_SIGNAL.lock().unwrap() = tx_signal.clone();

      let hop_active = message.tx_hop_enabled.unwrap_or_else(|| {
        shared
          .tx_hop_enabled
          .load(std::sync::atomic::Ordering::Relaxed)
      });
      shared
        .tx_hop_enabled
        .store(hop_active, std::sync::atomic::Ordering::Relaxed);
      crate::safety::TX_HOP_ENABLED
        .store(hop_active, std::sync::atomic::Ordering::Relaxed);

      // Enforce safety clamps on VGA gain and AMP enabled
      if safety_enabled {
        if safety_limit == "min" {
          sdr_settings.gain.hackrf_vga_gain = Some(0.0);
          sdr_settings.gain.hackrf_amp_enable = Some(false);
        } else {
          let max_dist = if safety_limit == "person" { 1.0 } else { 3.0 };
          let freq = tx_center_frequency_hz as f64;
          let limit_dbm =
            crate::safety::calculate_room_power_limit(freq, max_dist);
          let safe_gains = crate::safety::get_max_safe_vga_and_amp(limit_dbm);

          if let Some(vga) = sdr_settings.gain.hackrf_vga_gain {
            sdr_settings.gain.hackrf_vga_gain = Some(vga.min(safe_gains.vga));
          } else {
            sdr_settings.gain.hackrf_vga_gain =
              Some(0.0f64.min(safe_gains.vga));
          }
          if !safe_gains.amp {
            sdr_settings.gain.hackrf_amp_enable = Some(false);
          }
        }
      }

      *shared.sdr_settings.lock().unwrap() = sdr_settings.clone();

      let max_tx_power = crate::safety::get_approx_output_power(
        sdr_settings.gain.hackrf_vga_gain.unwrap_or(0.0),
        sdr_settings.gain.hackrf_amp_enable.unwrap_or(false),
      );
      let mut tx_power =
        message.power_dbm.unwrap_or(max_tx_power).min(max_tx_power);
      if safety_enabled && safety_limit == "min" {
        tx_power = -70.0;
      }
      *crate::safety::TX_POWER_DBM.lock().unwrap() = tx_power;
      *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap() =
        tx_center_frequency_hz as f64;
      let current_tx_bandwidth_hz =
        *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap();
      let tx_bw = match message.bandwidth {
        Some(bw) if bw > 0 => bw as f64,
        _ if current_tx_bandwidth_hz > 0.0 => current_tx_bandwidth_hz,
        _ => sdr_settings.sample_rate as f64,
      };
      *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap() = tx_bw;
      let is_mock_tx_active_receiver =
        is_mock_tx_device_label(&shared.device_info.lock().unwrap());
      if let Some(sr) = message.sample_rate {
        if sr.is_finite() && sr > 0.0 {
          let sr_hz = sr.round().clamp(1.0, u32::MAX as f64) as u32;
          crate::safety::TX_MONITOR_SAMPLE_RATE_HZ.store(
            if is_mock_tx_device {
              normalize_mock_tx_monitor_sample_rate(sr_hz)
            } else {
              sr_hz
            },
            Ordering::Relaxed,
          );
          if is_mock_tx_active_receiver {
            sdr_settings.sample_rate = if is_mock_tx_device {
              normalize_mock_tx_monitor_sample_rate(sr_hz)
            } else {
              sr_hz
            };
          }
        }
      }
      // The Tx worker owns the physical transition. Keep the global flag at
      // its last confirmed value until `transmit_iq` succeeds, otherwise the
      // monitor can report transmitting while HackRF never received IQ.
      let was_transmitting = crate::safety::TX_TRANSMITTING
        .load(std::sync::atomic::Ordering::Relaxed);
      let tx_status_changed = was_transmitting != enabled;

      if is_mock_tx_device {
        // Mock Tx has no physical operation that can fail between the control
        // message and the worker command. Publish its logical status now so
        // source snapshots do not remain on the old Rx/standby state while
        // the generated monitor frame is being requested. Physical HackRF
        // status remains worker-confirmed below.
        shared
          .mock_tx_transmitting
          .store(enabled, std::sync::atomic::Ordering::Relaxed);
        broadcast_device_status(shared, broadcast_tx);
      }

      let _ = cmd_tx.send(super::types::SdrCommand::SetTransmitStatus {
        enabled,
        device: device.clone(),
        tx_source_id,
        serial_number: serial_number.clone(),
        tx_signal: Some(tx_signal),
        center_frequency_hz: Some(tx_center_frequency_hz),
        sample_rate_hz: message
          .sample_rate
          .map(|sr| sr as u64)
          .or(Some(sdr_settings.sample_rate as u64)),
        bandwidth_hz: Some(tx_bw),
        tx_ifft_size: message.tx_ifft_size,
        power_dbm: Some(tx_power),
        lna_gain_db: sdr_settings.gain.hackrf_lna_gain,
        vga_gain_db: sdr_settings.gain.hackrf_vga_gain,
        amp_enabled: sdr_settings.gain.hackrf_amp_enable,
        tuner_agc: Some(sdr_settings.gain.tuner_agc),
        rtl_agc: Some(sdr_settings.gain.rtl_agc),
        ppm: Some(sdr_settings.ppm.round().clamp(-200.0, 200.0) as i32),
      });

      if tx_status_changed {
        let entry = if enabled {
          TxLogEntry::start(
            device.clone(),
            serial_number,
            Some(tx_center_frequency_hz),
            Some(sdr_settings.sample_rate as u64),
            Some(sdr_settings.gain.tuner_gain),
            sdr_settings.gain.hackrf_lna_gain,
            sdr_settings.gain.hackrf_vga_gain,
            sdr_settings.gain.hackrf_amp_enable,
            Some(sdr_settings.gain.tuner_agc),
            Some(sdr_settings.gain.rtl_agc),
            Some(sdr_settings.ppm as u32),
          )
        } else {
          TxLogEntry::start(
            device.clone(),
            serial_number,
            Some(tx_center_frequency_hz),
            Some(sdr_settings.sample_rate as u64),
            Some(sdr_settings.gain.tuner_gain),
            sdr_settings.gain.hackrf_lna_gain,
            sdr_settings.gain.hackrf_vga_gain,
            sdr_settings.gain.hackrf_amp_enable,
            Some(sdr_settings.gain.tuner_agc),
            Some(sdr_settings.gain.rtl_agc),
            Some(sdr_settings.ppm as u32),
          )
          .end()
        };
        write_global(&entry);
      }
      // Publish the backend's normalized TX result. The frontend treats this
      // as authoritative state; it does not need the private calibration
      // model or device-specific safety tables to render the result.
      let effective_ifft_size = message
        .tx_ifft_size
        .unwrap_or_else(|| *crate::safety::TX_IFFT_SIZE.lock().unwrap());
      let tx_safety = serde_json::json!({
        "type": "tx_safety",
        "source_id": active_source_id(shared),
        "effective_power_dbm": tx_power,
        "maximum_safe_power_dbm": max_tx_power,
        "minimum_iq_power_floor_dbm": crate::safety::get_quantized_iq_power_floor_dbm(
          8,
          effective_ifft_size as u32,
          30.0,
        ),
        "recommended_ifft_size": crate::safety::get_recommended_fft_size_for_iq_power_dbm(
          tx_power,
          8,
          30.0,
        ),
        "effective_ifft_size": effective_ifft_size,
        "vga_gain_db": sdr_settings.gain.hackrf_vga_gain,
        "amp_enabled": sdr_settings.gain.hackrf_amp_enable,
        "safety_clamped": safety_enabled,
        "validation_errors": Vec::<String>::new(),
      });
      let _ = broadcast_tx.send(tx_safety.to_string());
    }
    "restart_device" => {
      let source_id = message.source_id.clone();
      match source_id.as_deref() {
        Some(id) => info!("Client requested restart of source {}", id),
        None => info!("Client requested device restart"),
      }
      let _ =
        cmd_tx.send(super::types::SdrCommand::RestartDevice { source_id });
    }
    "select_source" => {
      if let Some(mut source_id) = message.source_id.clone() {
        if source_id == "mock_tx" {
          source_id = "mock-tx".to_string();
        } else if source_id == "mock_apt" {
          source_id = "mock-apt".to_string();
        }
        info!("Client requested source switch: {}", source_id);
        let active_source = active_source_id(shared);
        let pending_source = shared.pending_source_switch();
        if pending_source.as_deref() == Some(source_id.as_str()) {
          debug!(
            "Dropping duplicate source switch while handoff is pending: {}",
            source_id
          );
          return;
        }
        if active_source == source_id && pending_source.is_none() {
          debug!(
            "Dropping source switch request for already-active source: {}",
            source_id
          );
          return;
        }
        // Fence the old stream before queueing the blocking swap command.
        // This closes the refresh/device-switch window in which the frame
        // loop could otherwise publish a Mock APT frame to a Mock Tx client.
        shared.request_source_switch(&source_id);
        match cmd_tx.send(super::types::SdrCommand::SetActiveSource {
          source_id: source_id.clone(),
          sample_rate: None,
        }) {
          Ok(()) => {
            info!("Queued source switch: {}", source_id);
          }
          Err(error) => {
            shared.clear_pending_source_switch(&source_id);
            error!("Failed to enqueue source switch {}: {}", source_id, error);
            let payload = serde_json::json!({
              "type": "error",
              "source_id": source_id,
              "code": "source_switch_enqueue_failed",
              "message": format!("Unable to queue source switch: {error}"),
            });
            let _ = broadcast_tx.send(payload.to_string());
          }
        }
      } else {
        debug!("Ignoring select_source message without source_id");
      }
    }
    "training_capture" => {
      if let Some(action) = message.action.as_deref() {
        match action {
          "start" => {
            let label = message.label.unwrap_or_else(|| "target".to_string());
            let signal_area =
              message.signal_area.unwrap_or_else(|| "A".to_string());
            info!(
              "Client requested training start: label={}, area={}",
              label, signal_area
            );
            let _ = cmd_tx.send(super::types::SdrCommand::StartTraining {
              label,
              signal_area,
            });
          }
          "stop" => {
            info!("Client requested training stop");
            let _ = cmd_tx.send(super::types::SdrCommand::StopTraining);
          }
          _ => {
            debug!("Unknown training action: {}", action);
          }
        }
      }
    }
    "capture" => {
      let duration_mode = message
        .duration_mode
        .clone()
        .unwrap_or_else(|| "timed".to_string());

      let current_settings = shared.sdr_settings.lock().unwrap().clone();
      let bandwidth = message.bandwidth;
      let bandwidth_center_frequency = message.bandwidth_center_frequency;

      let capture_cmd = super::types::SdrCommand::StartCapture {
        job_id: message
          .job_id
          .clone()
          .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        source_id: message.source_id.clone(),
        fragments: message
          .fragments
          .as_ref()
          .map(|f| {
            f.iter()
              .map(|fr| (fr.min_freq, fr.max_freq))
              .collect::<Vec<(f64, f64)>>()
          })
          .unwrap_or_default(),
        duration_mode,
        duration_s: message.duration_s.unwrap_or(1.0),
        file_type: message
          .file_type
          .clone()
          .unwrap_or_else(|| ".napt".to_string()),
        acquisition_mode: message
          .acquisition_mode
          .clone()
          .unwrap_or_else(|| "whole_sample".to_string()),
        preserve_current_center: message
          .preserve_current_center
          .unwrap_or(false),
        encrypted: message.encrypted.unwrap_or(true),
        fido_vault: message.fido_vault.unwrap_or(false),
        session_token: session_token
          .map(crate::authentication::fido_vault::VaultSessionId::new),
        sample_rate: message.sample_rate.map(|rate| rate as u32),
        fft_size: message
          .fft_size
          .unwrap_or(current_settings.fft.default_size),
        fft_window: message
          .fft_window
          .clone()
          .unwrap_or_else(|| "hann".to_string()),
        frame_rate: message.frame_rate,
        geolocation: message.geolocation,
        ref_based_demod_baseline: message.ref_based_demod_baseline,
        capture_labels: message.capture_labels.map(|labels| {
          labels
            .into_iter()
            .map(|label| label.trim().chars().take(80).collect::<String>())
            .filter(|label| !label.is_empty())
            .take(32)
            .collect()
        }),
        is_ephemeral: message.live_mode.unwrap_or(false),
        channels: message.channels.clone(),
        bandwidth,
        bandwidth_center_frequency,
      };
      log::info!("Client requested capture: {:?}", capture_cmd);
      let _ = cmd_tx.send(capture_cmd);
    }
    "capture_stop" => {
      info!("Client requested capture stop");
      let _ = cmd_tx.send(super::types::SdrCommand::StopCapture {
        job_id: message.job_id.clone(),
      });
    }
    "power_scale" => {
      if let Some(scale_str) = message.power_scale.as_deref() {
        match scale_str {
          "dB" => {
            let _ = cmd_tx.send(super::types::SdrCommand::SetPowerScale {
              scale: super::types::PowerScale::DB,
            });
          }
          "dBm" => {
            let _ = cmd_tx.send(super::types::SdrCommand::SetPowerScale {
              scale: super::types::PowerScale::DBm,
            });
          }
          _ => {
            debug!("Unknown power scale: {}", scale_str);
          }
        }
      }
    }
    _ => {
      debug!("Unknown message type: {}", message.message_type);
    }
  }
}

#[cfg(test)]
mod tests {
  use super::{
    apply_tx_stream_options, build_mock_tx_standby_preview_frame,
    build_tx_preview_frame, cleanup_stream_subscriptions,
    drain_latest_source_iq_frame, encode_encrypted_iq_frame_v2, handle_message,
    is_frame_after_paused_request, is_tx_preview_source,
    live_tune_is_out_of_bounds, request_active_rx_stream_options,
    resolve_authoritative_subscribe_options, run_stream_writer,
    should_broadcast_channels_for_rx_options_update,
    should_send_source_iq_frame, source_iq_subscription_matches_active_source,
    source_iq_v2_frame_matches_source, stream_event_json,
    stream_rx_processor_settings, take_source_owned_paused_frame_request,
    IqFrameStatus, StreamCommand,
  };
  use crate::sdr::processor::SdrProcessor;
  use crate::server::shared_state::SharedState;
  use crate::server::stream_contract::StreamDeliveryPolicy;
  use crate::server::stream_manager::{
    RxStreamOptions, SourceStreamCapabilities, StreamEvent, StreamFrame,
    StreamKey, StreamMode, StreamOptions, StreamingSourceModeManager,
    TxStreamOptions,
  };
  use crate::server::types::{
    DeviceProfile, SdrCommand, SpectrumData, WebSocketMessage,
  };
  use crate::server::websocket_server::active_source_id;
  use base64::Engine;
  use serial_test::serial;
  use std::collections::HashMap;
  use std::sync::atomic::Ordering;
  use std::sync::mpsc;
  use std::sync::{Arc, Mutex};
  use std::task::{Context, Poll, Waker};
  use std::time::Duration;

  struct TaskDropNotice(Option<tokio::sync::oneshot::Sender<()>>);

  impl Drop for TaskDropNotice {
    fn drop(&mut self) {
      if let Some(notice) = self.0.take() {
        let _ = notice.send(());
      }
    }
  }

  struct ControlledWriterState {
    blocked: bool,
    waiting_waker: Option<Waker>,
    started: Option<tokio::sync::oneshot::Sender<()>>,
    messages: Vec<axum::extract::ws::Message>,
  }

  #[derive(Clone)]
  struct ControlledWriterSink(Arc<Mutex<ControlledWriterState>>);

  impl futures_util::Sink<axum::extract::ws::Message> for ControlledWriterSink {
    type Error = std::convert::Infallible;

    fn poll_ready(
      self: std::pin::Pin<&mut Self>,
      context: &mut Context<'_>,
    ) -> Poll<Result<(), Self::Error>> {
      let mut state = self.0.lock().unwrap();
      if state.blocked {
        if let Some(started) = state.started.take() {
          let _ = started.send(());
        }
        state.waiting_waker = Some(context.waker().clone());
        Poll::Pending
      } else {
        Poll::Ready(Ok(()))
      }
    }

    fn start_send(
      self: std::pin::Pin<&mut Self>,
      item: axum::extract::ws::Message,
    ) -> Result<(), Self::Error> {
      self.0.lock().unwrap().messages.push(item);
      Ok(())
    }

    fn poll_flush(
      self: std::pin::Pin<&mut Self>,
      _context: &mut Context<'_>,
    ) -> Poll<Result<(), Self::Error>> {
      Poll::Ready(Ok(()))
    }

    fn poll_close(
      self: std::pin::Pin<&mut Self>,
      _context: &mut Context<'_>,
    ) -> Poll<Result<(), Self::Error>> {
      Poll::Ready(Ok(()))
    }
  }

  struct FailingWriterSink;

  impl futures_util::Sink<axum::extract::ws::Message> for FailingWriterSink {
    type Error = std::io::Error;

    fn poll_ready(
      self: std::pin::Pin<&mut Self>,
      _context: &mut Context<'_>,
    ) -> Poll<Result<(), Self::Error>> {
      Poll::Ready(Ok(()))
    }

    fn start_send(
      self: std::pin::Pin<&mut Self>,
      _item: axum::extract::ws::Message,
    ) -> Result<(), Self::Error> {
      Err(std::io::Error::other("controlled socket failure"))
    }

    fn poll_flush(
      self: std::pin::Pin<&mut Self>,
      _context: &mut Context<'_>,
    ) -> Poll<Result<(), Self::Error>> {
      Poll::Ready(Ok(()))
    }

    fn poll_close(
      self: std::pin::Pin<&mut Self>,
      _context: &mut Context<'_>,
    ) -> Poll<Result<(), Self::Error>> {
      Poll::Ready(Ok(()))
    }
  }

  #[tokio::test]
  async fn blocked_frame_write_does_not_block_bounded_control_responses() {
    let (outbound_tx, outbound_rx) = tokio::sync::mpsc::channel(32);
    let (event_tx, event_rx) = tokio::sync::mpsc::channel(32);
    let key = StreamKey::new("mock-apt", StreamMode::Rx);
    let event_producer = tokio::spawn(async move {
      for sequence in 0..256 {
        if event_tx
          .send(StreamEvent::Error {
            key: key.clone(),
            stream_epoch: 1,
            options_revision: 1,
            code: "queued".to_string(),
            message: sequence.to_string(),
          })
          .await
          .is_err()
        {
          break;
        }
      }
    });
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let state = Arc::new(Mutex::new(ControlledWriterState {
      blocked: true,
      waiting_waker: None,
      started: Some(started_tx),
      messages: Vec::new(),
    }));
    let writer = tokio::spawn(run_stream_writer(
      ControlledWriterSink(Arc::clone(&state)),
      outbound_rx,
      event_rx,
      [0; 32],
      std::future::pending(),
    ));

    tokio::time::timeout(Duration::from_secs(1), started_rx)
      .await
      .expect("writer should begin the queued frame")
      .expect("writer sink should report its blocked write");
    tokio::time::timeout(
      Duration::from_millis(100),
      outbound_tx
        .send(axum::extract::ws::Message::Text("tune-response".into())),
    )
    .await
    .expect("bounded response enqueue should not wait for the socket")
    .expect("writer should still own the response channel");

    let waiting_waker = {
      let mut state = state.lock().unwrap();
      state.blocked = false;
      state.waiting_waker.take()
    };
    if let Some(waker) = waiting_waker {
      waker.wake();
    }
    drop(outbound_tx);
    event_producer.await.expect("event producer should finish");
    tokio::time::timeout(Duration::from_secs(1), writer)
      .await
      .expect("writer should drain and stop")
      .expect("writer task should complete");

    let state = state.lock().unwrap();
    let messages = &state.messages;
    let response_index = messages
      .iter()
      .position(|message| {
        matches!(message, axum::extract::ws::Message::Text(text) if text.as_str() == "tune-response")
      })
      .expect("tuning response should be written");
    assert!(
      response_index < 64,
      "control response starved behind stream events: index={response_index}"
    );
  }

  #[tokio::test]
  async fn blocked_latest_stream_writer_coalesces_queued_frames() {
    let (outbound_tx, outbound_rx) = tokio::sync::mpsc::channel(32);
    let (event_tx, event_rx) = tokio::sync::mpsc::channel(32);
    let key = StreamKey::new("mock-apt", StreamMode::Rx);
    let state = Arc::new(Mutex::new(ControlledWriterState {
      blocked: true,
      waiting_waker: None,
      started: None,
      messages: Vec::new(),
    }));
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    state.lock().unwrap().started = Some(started_tx);
    let writer = tokio::spawn(run_stream_writer(
      ControlledWriterSink(Arc::clone(&state)),
      outbound_rx,
      event_rx,
      [0; 32],
      std::future::pending(),
    ));

    event_tx
      .send(StreamEvent::Error {
        key: key.clone(),
        stream_epoch: 1,
        options_revision: 1,
        code: "test_barrier".to_string(),
        message: "hold the socket writer".to_string(),
      })
      .await
      .expect("writer should accept the barrier event");
    tokio::time::timeout(Duration::from_secs(1), started_rx)
      .await
      .expect("writer should block while sending the barrier")
      .expect("writer sink should report its blocked write");

    for sequence in 1..=8 {
      event_tx
        .send(StreamEvent::Frame(StreamFrame {
          key: key.clone(),
          stream_epoch: 1,
          options_revision: 1,
          sequence,
          timestamp: sequence as i64,
          center_frequency_hz: Some(137_500_000),
          sample_rate_hz: 3_200_000,
          iq_data: Arc::new(vec![0; 16]),
          demod_iq_data: None,
          iq_sample_encoding: None,
          spectrum_iq_data: None,
          spectrum_ppm_correction: None,
          is_tx_preview: false,
        }))
        .await
        .expect("queued frame should fit while the writer is blocked");
    }

    let waiting_waker = {
      let mut state = state.lock().unwrap();
      state.blocked = false;
      state.waiting_waker.take()
    };
    if let Some(waiting_waker) = waiting_waker {
      waiting_waker.wake();
    }
    drop(event_tx);
    drop(outbound_tx);
    tokio::time::timeout(Duration::from_secs(1), writer)
      .await
      .expect("writer should drain and stop")
      .expect("writer task should complete");

    let state = state.lock().unwrap();
    let frames: Vec<_> = state
      .messages
      .iter()
      .filter_map(|message| {
        let axum::extract::ws::Message::Text(text) = message else {
          return None;
        };
        let payload: serde_json::Value =
          serde_json::from_str(text.as_str()).ok()?;
        (payload["type"] == "stream_frame").then_some(payload)
      })
      .collect();
    assert_eq!(frames.len(), 1, "stale queued frames should be skipped");
    assert_eq!(frames[0]["sequence"], 8);
  }

  #[tokio::test]
  async fn writer_failure_closes_both_bounded_input_queues() {
    let (outbound_tx, outbound_rx) = tokio::sync::mpsc::channel(32);
    let (event_tx, event_rx) = tokio::sync::mpsc::channel(32);
    let writer = tokio::spawn(run_stream_writer(
      FailingWriterSink,
      outbound_rx,
      event_rx,
      [0; 32],
      std::future::pending(),
    ));

    outbound_tx
      .send(axum::extract::ws::Message::Text(
        "controlled failure".into(),
      ))
      .await
      .expect("writer should initially accept a queued response");
    tokio::time::timeout(Duration::from_secs(1), writer)
      .await
      .expect("writer should stop after its sink fails")
      .expect("writer task should exit cleanly");

    assert!(outbound_tx
      .try_send(axum::extract::ws::Message::Text("after failure".into()))
      .is_err());
    assert!(event_tx
      .try_send(StreamEvent::Error {
        key: StreamKey::new("mock-apt", StreamMode::Rx),
        stream_epoch: 1,
        options_revision: 1,
        code: "after_failure".to_string(),
        message: "writer should release the event receiver".to_string(),
      })
      .is_err());
  }

  #[tokio::test]
  async fn session_invalidation_cancels_a_blocked_writer_send() {
    let (outbound_tx, outbound_rx) = tokio::sync::mpsc::channel(32);
    let (_event_tx, event_rx) = tokio::sync::mpsc::channel(32);
    let state = Arc::new(Mutex::new(ControlledWriterState {
      blocked: true,
      waiting_waker: None,
      started: None,
      messages: Vec::new(),
    }));
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    state.lock().unwrap().started = Some(started_tx);
    let (invalid_tx, invalid_rx) = tokio::sync::oneshot::channel();
    let mut writer = tokio::spawn(run_stream_writer(
      ControlledWriterSink(Arc::clone(&state)),
      outbound_rx,
      event_rx,
      [0; 32],
      async move {
        let _ = invalid_rx.await;
      },
    ));

    outbound_tx
      .send(axum::extract::ws::Message::Text("blocked frame".into()))
      .await
      .expect("writer should accept a message before invalidation");
    tokio::time::timeout(Duration::from_secs(1), started_rx)
      .await
      .expect("writer should begin the blocked socket write")
      .expect("sink should report its blocked write");
    invalid_tx
      .send(())
      .expect("session invalidation should signal");
    let stopped = tokio::time::timeout(Duration::from_secs(1), &mut writer)
      .await
      .is_ok();
    if !stopped {
      writer.abort();
      let _ = writer.await;
    }
    assert!(stopped, "session invalidation must cancel a blocked send");
  }

  #[tokio::test]
  async fn connection_cleanup_aborts_forwarders_and_unsubscribes_streams() {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(10));
    let key = StreamKey::new("mock-apt", StreamMode::Rx);
    manager.register_source(
      key.source_id.clone(),
      SourceStreamCapabilities {
        can_receive: true,
        can_transmit: false,
        full_duplex: false,
      },
    );
    let options = StreamOptions::Rx(RxStreamOptions {
      center_frequency_hz: 137_100_000,
      sample_rate_hz: 3_200_000,
      fft_size: 1024,
      fft_window: None,
      frame_rate: Some(20),
      gain: None,

      ..Default::default()
    });
    let subscription = manager
      .subscribe(key.clone(), options)
      .expect("test stream should subscribe");
    let manager_subscription_id = subscription.subscription_id();
    let (dropped_tx, dropped_rx) = tokio::sync::oneshot::channel();
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let forwarder = tokio::spawn(async move {
      let _notice = TaskDropNotice(Some(dropped_tx));
      let _ = started_tx.send(());
      std::future::pending::<()>().await;
    });
    started_rx
      .await
      .expect("forwarder should start before cleanup");
    let mut subscriptions = HashMap::new();
    subscriptions.insert(
      "subscription-1".to_string(),
      (key.clone(), manager_subscription_id, forwarder),
    );

    cleanup_stream_subscriptions(&manager, &mut subscriptions).await;

    tokio::time::timeout(Duration::from_secs(1), dropped_rx)
      .await
      .expect("forwarder should be cancelled")
      .expect("forwarder drop signal should arrive");
    assert!(subscriptions.is_empty());
    assert!(manager.metrics(&key).is_none());
    drop(subscription);
  }

  #[test]
  fn capture_preflight_settings_reach_start_capture_command() {
    let message: WebSocketMessage = serde_json::from_value(serde_json::json!({
      "type": "capture",
      "jobId": "cli_preflight",
      "fragments": [{ "minFreq": 1_000_000.0, "maxFreq": 4_200_000.0 }],
      "durationMode": "timed",
      "durationS": 1.0,
      "fileType": ".iq",
      "acquisitionMode": "whole_sample",
      "preserveCurrentCenter": true,
      "encrypted": false,
      "sampleRateHz": 3_200_000.0,
      "fftSize": 65_536,
      "fftWindow": "hanning",
      "frameRate": 48
    }))
    .expect("capture preflight message");
    assert!(message.validate().is_ok());
    let (cmd_tx, cmd_rx) = mpsc::channel();
    let (broadcast_tx, _) = broadcast::channel(8);
    let shared = test_shared_state();

    handle_message(&cmd_tx, &shared, &broadcast_tx, message);
    let command = cmd_rx.recv().expect("StartCapture command");
    let debug = format!("{command:?}");

    assert!(debug.contains("sample_rate: Some(3200000)"), "{debug}");
    assert!(debug.contains("frame_rate: Some(48)"), "{debug}");
    assert!(debug.contains("fft_window: \"hanning\""), "{debug}");
    assert!(debug.contains("preserve_current_center: true"), "{debug}");
  }

  #[test]
  fn stream_subscribe_honors_camel_case_delivery_policy() {
    let command: StreamCommand = serde_json::from_str(
      r#"{
        "type":"stream_subscribe",
        "scope":"subscriber",
        "subscriptionId":"visualizer",
        "stream":{"sourceId":"mock-tx","mode":"tx"},
        "options":{
          "mode":"tx",
          "centerFrequencyHz":137100000,
          "sampleRateHz":2400000,
          "bandwidthHz":1200000,
          "signal":"wifi",
          "powerDbm":-18,
          "ifftSize":2048
        },
        "deliveryPolicy":"latest"
      }"#,
    )
    .expect("camelCase frontend subscribe command should deserialize");

    match command {
      StreamCommand::Subscribe {
        delivery_policy, ..
      } => {
        assert_eq!(delivery_policy, StreamDeliveryPolicy::Latest);
      }
      _ => panic!("expected stream_subscribe command"),
    }
  }

  #[test]
  fn managed_rx_options_translate_to_live_device_settings() {
    let options = RxStreamOptions {
      center_frequency_hz: 6_374_000,
      sample_rate_hz: 4_372_000,
      fft_size: 2_048,
      fft_window: Some("Rectangular".to_string()),
      frame_rate: Some(60),
      gain: Some(46.9),

      ..Default::default()
    };

    let (center_frequency_hz, settings) =
      stream_rx_processor_settings(&options).expect("valid RX options");

    assert_eq!(center_frequency_hz, 6_374_000);
    assert_eq!(settings.sample_rate, Some(4_372_000));
    assert_eq!(settings.fft_size, Some(2_048));
    assert_eq!(settings.fft_window.as_deref(), Some("Rectangular"));
    assert_eq!(settings.frame_rate, Some(60));
    assert_eq!(settings.gain, Some(46.9));
  }

  #[test]
  fn managed_range_tuning_does_not_require_a_channel_snapshot() {
    let baseline = RxStreamOptions {
      center_frequency_hz: 137_100_000,
      min_frequency_hz: Some(137_000_000),
      max_frequency_hz: Some(137_200_000),
      signal_area: Some("A".to_string()),
      mirror_spectrum_below_zero: Some(false),
      ..Default::default()
    };
    let retuned = RxStreamOptions {
      center_frequency_hz: baseline.center_frequency_hz + 1_000,
      min_frequency_hz: Some(137_001_000),
      max_frequency_hz: Some(137_201_000),
      ..baseline.clone()
    };

    assert!(!should_broadcast_channels_for_rx_options_update(
      Some(&baseline),
      &retuned,
    ));
  }

  #[test]
  fn managed_selection_metadata_changes_require_a_channel_snapshot() {
    let baseline = RxStreamOptions {
      signal_area: Some("A".to_string()),
      mirror_spectrum_below_zero: Some(false),
      ..Default::default()
    };
    let changed_area = RxStreamOptions {
      signal_area: Some("manual".to_string()),
      ..baseline.clone()
    };
    let changed_mirror = RxStreamOptions {
      mirror_spectrum_below_zero: Some(true),
      ..baseline.clone()
    };

    assert!(should_broadcast_channels_for_rx_options_update(
      Some(&baseline),
      &changed_area,
    ));
    assert!(should_broadcast_channels_for_rx_options_update(
      Some(&baseline),
      &changed_mirror,
    ));
    assert!(should_broadcast_channels_for_rx_options_update(
      None, &baseline,
    ));
  }

  #[test]
  #[serial]
  fn new_rx_subscriber_cannot_make_its_stale_center_the_device_center() {
    let shared = test_shared_state();
    shared.sdr_settings.lock().unwrap().center_frequency = 14_752_300;

    let effective = resolve_authoritative_subscribe_options(
      &shared,
      "mock-apt",
      super::super::stream_manager::StreamOptions::Rx(RxStreamOptions {
        center_frequency_hz: 1_600_000,
        sample_rate_hz: 3_200_000,
        fft_size: 2_048,
        fft_window: Some("Rectangular".to_string()),
        frame_rate: Some(60),
        gain: Some(10.0),

        ..Default::default()
      }),
    );

    match effective {
      super::super::stream_manager::StreamOptions::Rx(options) => {
        assert_eq!(options.center_frequency_hz, 14_752_300);
      }
      _ => panic!("expected RX options"),
    }
    assert_eq!(
      shared.sdr_settings.lock().unwrap().center_frequency,
      14_752_300,
    );
  }

  #[test]
  #[serial]
  fn managed_rx_options_reach_the_acquisition_fast_path() {
    let shared = test_shared_state();
    let options = RxStreamOptions {
      center_frequency_hz: 6_374_000,
      sample_rate_hz: 4_372_000,
      fft_size: 2_048,
      fft_window: Some("Rectangular".to_string()),
      frame_rate: Some(60),
      gain: Some(46.9),

      ..Default::default()
    };

    request_active_rx_stream_options(
      &shared,
      "rtl-sdr-1",
      options.clone(),
      None,
    );

    let pending = shared
      .take_pending_active_rx_options()
      .expect("complete RX options should reach acquisition");
    assert_eq!(pending.options, options);
    assert!(pending.applied_options.is_none());
    assert!(!shared.pending_center_freq_dirty.load(Ordering::Acquire));
    assert!(shared.pending_fast_settings.lock().unwrap().is_empty());
    let current = shared.sdr_settings.lock().unwrap();
    assert_eq!(current.center_frequency, 6_374_000);
    assert_eq!(current.sample_rate, 4_372_000);
  }

  #[test]
  #[serial]
  fn managed_center_frequency_only_change_does_not_enqueue_processor_settings()
  {
    let shared = test_shared_state();
    let baseline = RxStreamOptions {
      center_frequency_hz: 137_100_000,
      sample_rate_hz: 3_200_000,
      fft_size: 1024,
      fft_window: Some("Hanning".to_string()),
      frame_rate: Some(20),
      gain: Some(12.0),

      ..Default::default()
    };
    let next = RxStreamOptions {
      center_frequency_hz: baseline.center_frequency_hz + 1_000,
      ..baseline.clone()
    };
    shared.seed_active_rx_options("rtl-sdr-1", baseline.clone());
    request_active_rx_stream_options(
      &shared,
      "rtl-sdr-1",
      next.clone(),
      Some(baseline.clone()),
    );

    let pending = shared
      .take_pending_active_rx_options()
      .expect("center-frequency update should reach acquisition");
    let delta = crate::server::source_runtime::rx_settings_delta(
      &pending.applied_options.expect("seeded baseline"),
      &pending.options,
    );
    assert!(delta.sample_rate.is_none());
    assert!(delta.fft_size.is_none());
    assert!(delta.fft_window.is_none());
    assert!(delta.frame_rate.is_none());
    assert!(delta.gain.is_none());
    assert_eq!(
      pending.options.center_frequency_hz,
      next.center_frequency_hz
    );
    assert!(shared.pending_fast_settings.lock().unwrap().is_empty());
  }
  use tokio::sync::broadcast;
  use validator::Validate;

  #[test]
  fn tx_preview_accepts_hardware_tx_capabilities() {
    let snapshot = serde_json::json!({
      "sources": [
        {"id": "hackrf-1", "capability": "tx_rx"},
        {"id": "rtl-1", "capability": "rx"}
      ]
    });

    assert!(is_tx_preview_source(&snapshot, "hackrf-1"));
    assert!(!is_tx_preview_source(&snapshot, "rtl-1"));
  }

  #[test]
  #[serial]
  fn hardware_tx_preview_frame_is_source_owned_without_transmitting() {
    crate::safety::TX_TRANSMITTING.store(false, Ordering::Relaxed);
    let shared = test_shared_state();
    let frame = build_tx_preview_frame(&shared, "hackrf-1");

    assert_eq!(frame.source_id, "hackrf-1");
    assert!(!crate::safety::TX_TRANSMITTING.load(Ordering::Relaxed));
    assert!(!frame.iq_data.is_empty());
  }

  fn test_shared_state() -> Arc<SharedState> {
    std::env::set_var("UNSAFE_LOCAL_USER_PASSWORD", "test-password");
    SharedState::new(crate::infrastructure::redis::test_redis_url())
  }

  fn test_channels() -> (
    mpsc::Sender<SdrCommand>,
    mpsc::Receiver<SdrCommand>,
    broadcast::Sender<String>,
  ) {
    let (cmd_tx, cmd_rx) = mpsc::channel();
    let (broadcast_tx, _) = broadcast::channel(8);
    (cmd_tx, cmd_rx, broadcast_tx)
  }

  /// Compact payload-form fingerprint used by the swap regression test. It
  /// deliberately ignores source metadata and captures only byte-shape
  /// characteristics of the interleaved I/Q payload.
  fn payload_form(iq: &[u8]) -> (usize, u64, u64) {
    let mut magnitude_sum = 0u64;
    let mut adjacent_delta_sum = 0u64;
    for pair in iq.chunks_exact(2) {
      let i = i16::from(pair[0]) - 128;
      let q = i16::from(pair[1]) - 128;
      magnitude_sum +=
        u64::from(i.unsigned_abs()) + u64::from(q.unsigned_abs());
    }
    for window in iq.windows(2) {
      adjacent_delta_sum += u64::from(window[0].abs_diff(window[1]));
    }
    (iq.len(), magnitude_sum, adjacent_delta_sum)
  }

  #[test]
  fn rejects_negative_or_out_of_bounds_live_tunes() {
    assert!(live_tune_is_out_of_bounds(
      -10.0,
      4_390_000.0,
      Some((0.0, 30_000_000_000.0))
    ));
    assert!(live_tune_is_out_of_bounds(
      1_000.0,
      31_000_000_000.0,
      Some((0.0, 30_000_000_000.0))
    ));
    assert!(!live_tune_is_out_of_bounds(
      1_190_000.0,
      4_390_000.0,
      Some((0.0, 30_000_000_000.0))
    ));
  }

  #[test]
  #[serial]
  fn forwards_select_source_as_active_source_command() {
    let shared = test_shared_state();
    let (cmd_tx, cmd_rx, broadcast_tx) = test_channels();
    let mut broadcast_rx = broadcast_tx.subscribe();

    let message: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"select_source",
        "source_id":"rtl-sdr-1"
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, message);

    let cmd = cmd_rx.recv().expect("expected SetActiveSource command");
    match cmd {
      SdrCommand::SetActiveSource {
        source_id,
        sample_rate,
      } => {
        assert_eq!(source_id, "rtl-sdr-1");
        assert_eq!(sample_rate, None);
      }
      other => panic!("unexpected command: {:?}", other),
    }
    assert_eq!(shared.pending_source_switch().as_deref(), Some("rtl-sdr-1"));
    assert!(
      broadcast_rx.try_recv().is_err(),
      "queue acknowledgement must not mark a warm source loading"
    );
  }

  #[test]
  #[serial]
  fn drops_duplicate_select_source_while_switch_is_pending() {
    let shared = test_shared_state();
    let (cmd_tx, cmd_rx, broadcast_tx) = test_channels();
    shared.request_source_switch("rtl-sdr-1");

    let message: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"select_source",
        "source_id":"rtl-sdr-1"
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, message);

    assert!(
      cmd_rx.try_recv().is_err(),
      "a pending source switch must not be queued again"
    );
  }

  #[test]
  #[serial]
  fn ignores_legacy_sample_rate_when_selecting_source() {
    let shared = test_shared_state();
    let (cmd_tx, cmd_rx, broadcast_tx) = test_channels();
    let message: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"select_source",
        "source_id":"hackrf-1",
        "sample_rate":18250000
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, message);

    match cmd_rx.recv().expect("expected source switch command") {
      SdrCommand::SetActiveSource {
        source_id,
        sample_rate,
      } => {
        assert_eq!(source_id, "hackrf-1");
        assert_eq!(sample_rate, None);
      }
      other => panic!("unexpected command: {:?}", other),
    }
  }

  #[test]
  #[serial]
  fn mock_tx_status_overlays_on_active_mock_apt_source() {
    let shared = test_shared_state();
    shared.update_device_status(
      false,
      "Mock APT SDR".to_string(),
      crate::server::websocket_server::build_device_profile("mock_apt"),
    );
    shared.update_device_usb_strings(
      "mock-apt".to_string(),
      "N-APT".to_string(),
      "Mock APT SDR".to_string(),
    );
    let initial_rx_center_frequency =
      shared.sdr_settings.lock().unwrap().center_frequency;
    let initial_rx_sample_rate =
      shared.sdr_settings.lock().unwrap().sample_rate;
    let (cmd_tx, cmd_rx, broadcast_tx) = test_channels();
    let mut broadcast_rx = broadcast_tx.subscribe();
    let mut next_source_info = || -> serde_json::Value {
      for _ in 0..4 {
        let payload: serde_json::Value = serde_json::from_str(
          &broadcast_rx.try_recv().expect("broadcast payload"),
        )
        .expect("valid broadcast payload");
        if payload["type"] == "source_info" {
          return payload;
        }
      }
      panic!("expected source_info broadcast");
    };

    let enable: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"status",
        "status":"transmitting",
        "txDevice":"Mock Tx SDR",
        "centerFrequencyHz":1600000,
        "sampleRate":2400000,
        "bandwidthHz":3200000,
        "txIfftSize":8192,
        "vgaGainDb":12
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, enable);

    let cmd = cmd_rx
      .recv_timeout(Duration::from_millis(100))
      .expect("expected SetTransmitStatus command");
    match cmd {
      SdrCommand::SetTransmitStatus {
        enabled,
        device,
        serial_number,
        center_frequency_hz,
        sample_rate_hz,
        tx_ifft_size,
        power_dbm,
        vga_gain_db,
        ..
      } => {
        assert!(enabled);
        assert_eq!(device, "Mock Tx SDR");
        assert_eq!(serial_number, "mock-tx");
        assert_eq!(center_frequency_hz, Some(1_600_000));
        assert_eq!(sample_rate_hz, Some(2_400_000));
        assert_eq!(tx_ifft_size, Some(8192));
        assert_eq!(
          power_dbm,
          Some(crate::safety::get_approx_output_power(12.0, false))
        );
        assert_eq!(vga_gain_db, Some(12.0));
      }
      other => panic!("unexpected command: {:?}", other),
    }
    assert_eq!(
      shared.sdr_settings.lock().unwrap().center_frequency,
      initial_rx_center_frequency,
      "Mock Tx coordinate updates must not retune the receiver/VFO"
    );
    assert_eq!(
      shared.sdr_settings.lock().unwrap().sample_rate,
      initial_rx_sample_rate,
      "Mock Tx monitor settings must not change the receiver sample rate"
    );
    assert_eq!(
      crate::safety::TX_MONITOR_SAMPLE_RATE_HZ.load(Ordering::Relaxed),
      3_200_000
    );

    assert!(shared
      .mock_tx_transmitting
      .load(std::sync::atomic::Ordering::Relaxed));

    let payload = next_source_info();
    assert_eq!(payload["active_source"], "mock-apt");
    let sources = payload["sources"].as_array().expect("sources array");
    let active_source = sources
      .iter()
      .find(|source| source["id"].as_str() == Some("mock-apt"))
      .expect("active mock APT source");
    let mock_tx = sources
      .iter()
      .find(|source| source["id"].as_str() == Some("mock-tx"))
      .expect("mock Tx source");
    assert_eq!(active_source["status"], "receiving");
    assert_eq!(mock_tx["name"], "Mock Tx SDR");
    assert_eq!(mock_tx["status"], "transmitting");

    let disable: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"status",
        "status":"standby",
        "txDevice":"Mock Tx SDR"
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, disable);

    let cmd = cmd_rx
      .recv_timeout(Duration::from_millis(100))
      .expect("expected stop SetTransmitStatus command");
    match cmd {
      SdrCommand::SetTransmitStatus {
        enabled,
        device,
        serial_number,
        ..
      } => {
        assert!(!enabled);
        assert_eq!(device, "Mock Tx SDR");
        assert_eq!(serial_number, "mock-tx");
      }
      other => panic!("unexpected command: {:?}", other),
    }

    assert!(!shared
      .mock_tx_transmitting
      .load(std::sync::atomic::Ordering::Relaxed));

    let payload = next_source_info();
    assert_eq!(payload["active_source"], "mock-apt");
    let sources = payload["sources"].as_array().expect("sources array");
    let mock_tx = sources
      .iter()
      .find(|source| source["id"].as_str() == Some("mock-tx"))
      .expect("mock Tx source");
    assert_eq!(mock_tx["status"], "standby");
  }

  #[test]
  #[serial]
  fn request_next_frame_applies_mock_tx_preview_settings_without_transmitting()
  {
    let shared = test_shared_state();
    let (cmd_tx, cmd_rx, broadcast_tx) = test_channels();
    {
      let mut receiver_settings = shared.sdr_settings.lock().unwrap();
      receiver_settings.center_frequency = 138_000_000;
      receiver_settings.sample_rate = 4_372_000;
    }

    *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap() = 0.0;
    *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap() = 0.0;
    *crate::safety::TX_POWER_DBM.lock().unwrap() = 0.0;
    *crate::safety::TX_SIGNAL.lock().unwrap() = String::new();
    *crate::safety::TX_IFFT_SIZE.lock().unwrap() = 2048;
    crate::safety::TX_MONITOR_SAMPLE_RATE_HZ.store(0, Ordering::Relaxed);
    crate::safety::TX_TRANSMITTING
      .store(false, std::sync::atomic::Ordering::Relaxed);

    let message: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"request_next_frame",
        "source_id":"mock-tx",
        "centerFrequencyHz":137100000,
        "sample_rate":2400000,
        "bandwidthHz":2400000,
        "powerDbm":-18,
        "txSignal":"wifi",
        "txIfftSize":8192
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, message);

    let cmd = cmd_rx
      .recv_timeout(Duration::from_millis(100))
      .expect("expected RequestNextFrame command");
    match cmd {
      SdrCommand::RequestNextFrame => {}
      other => panic!("unexpected command: {:?}", other),
    }
    assert!(shared
      .allow_next_paused_frame
      .load(std::sync::atomic::Ordering::SeqCst));
    assert!(!shared
      .mock_tx_transmitting
      .load(std::sync::atomic::Ordering::Relaxed));
    assert!(!crate::safety::TX_TRANSMITTING
      .load(std::sync::atomic::Ordering::Relaxed));
    assert_eq!(
      *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap(),
      137_100_000.0
    );
    assert_eq!(*crate::safety::TX_BANDWIDTH_HZ.lock().unwrap(), 2_400_000.0);
    assert_eq!(*crate::safety::TX_POWER_DBM.lock().unwrap(), -18.0);
    assert_eq!(crate::safety::TX_SIGNAL.lock().unwrap().as_str(), "wifi");
    assert_eq!(*crate::safety::TX_IFFT_SIZE.lock().unwrap(), 8192);
    assert_eq!(
      crate::safety::TX_MONITOR_SAMPLE_RATE_HZ.load(Ordering::Relaxed),
      3_200_000
    );
    assert_eq!(
      *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap(),
      137_100_000.0,
      "incomplete preview passes must still align the monitor to the carrier"
    );

    let receiver_settings = shared.sdr_settings.lock().unwrap();
    assert_eq!(receiver_settings.center_frequency, 138_000_000);
    assert_eq!(receiver_settings.sample_rate, 4_372_000);
  }

  #[test]
  #[serial]
  fn managed_mock_tx_options_preserve_the_independent_monitor_view() {
    apply_tx_stream_options(
      &TxStreamOptions {
        center_frequency_hz: 137_100_000,
        sample_rate_hz: 1_200_000,
        bandwidth_hz: 1_200_000,
        view_center_hz: Some(137_350_000),
        view_sample_rate_hz: Some(4_372_000),
        signal: "wifi".to_string(),
        power_dbm: -18.0,
        ifft_size: 2048,
      },
      true,
    );

    assert_eq!(
      *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap(),
      137_100_000.0
    );
    assert_eq!(
      *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap(),
      137_350_000.0
    );
    assert_eq!(
      crate::safety::TX_MONITOR_SAMPLE_RATE_HZ.load(Ordering::Relaxed),
      4_372_000
    );
  }

  #[test]
  #[serial]
  fn request_next_frame_without_view_center_aligns_monitor_to_carrier() {
    let shared = test_shared_state();
    let (cmd_tx, _cmd_rx, broadcast_tx) = test_channels();
    crate::safety::TX_MONITOR_SAMPLE_RATE_HZ
      .store(3_200_000, Ordering::Relaxed);
    // Cold-load default monitor view left from process init / prior session.
    *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap() = 137_100_000.0;
    *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap() = 137_100_000.0;
    *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap() = 1_000_000.0;
    *crate::safety::TX_POWER_DBM.lock().unwrap() = -18.0;
    *crate::safety::TX_SIGNAL.lock().unwrap() = "wifi".to_string();
    *crate::safety::TX_IFFT_SIZE.lock().unwrap() = 2048;
    crate::safety::TX_TRANSMITTING.store(false, Ordering::Relaxed);

    // First settings pass often omits viewCenterHz while moving the carrier.
    let message: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"request_next_frame",
        "centerFrequencyHz":13875000,
        "sample_rate":3200000,
        "bandwidthHz":1000000,
        "powerDbm":-18,
        "txSignal":"wifi",
        "txIfftSize":2048
      }"#,
    )
    .unwrap();
    handle_message(&cmd_tx, &shared, &broadcast_tx, message);

    assert_eq!(
      *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap(),
      13_875_000.0
    );
    assert_eq!(
      *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap(),
      13_875_000.0,
      "missing viewCenter on the first preview pass must not leave the carrier off-window"
    );

    let frame = build_mock_tx_standby_preview_frame(&shared);
    let peak = frame
      .iq_data
      .iter()
      .map(|byte| (*byte as i16 - 128).abs())
      .max()
      .unwrap_or(0);
    assert!(
      peak > 3,
      "cold-load preview without viewCenter must still show a carrier, peak={peak}"
    );
  }

  #[test]
  #[serial]
  fn request_next_frame_for_inactive_mock_tx_arms_and_wakes_standby_publish() {
    let shared = test_shared_state();
    let (cmd_tx, cmd_rx, broadcast_tx) = test_channels();
    assert_eq!(active_source_id(&shared), "mock-apt");

    let message: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"request_next_frame",
        "source_id":"mock-tx",
        "centerFrequencyHz":137100000,
        "sample_rate":2400000
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, message);

    // Cold start / early Mock Tx preview must not wait for select_source to
    // become pending/active. Arm + wake so the loop can publish one standby
    // frame on the Mock Tx stream without advancing the active Rx source.
    let cmd = cmd_rx
      .recv_timeout(Duration::from_millis(100))
      .expect("expected RequestNextFrame for Mock Tx standby");
    match cmd {
      SdrCommand::RequestNextFrame => {}
      other => panic!("unexpected command: {:?}", other),
    }
    assert!(
      shared.paused_frame_request_for_source("mock-tx").is_some(),
      "inactive Mock Tx standby must arm for immediate publish"
    );
  }

  #[test]
  #[serial]
  fn request_next_frame_never_wakes_a_different_non_mock_tx_source() {
    let shared = test_shared_state();
    let (cmd_tx, cmd_rx, broadcast_tx) = test_channels();
    assert_eq!(active_source_id(&shared), "mock-apt");

    let message: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"request_next_frame",
        "source_id":"rtl-sdr-1",
        "centerFrequencyHz":137100000,
        "sample_rate":2400000
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, message);

    assert!(
      cmd_rx.recv_timeout(Duration::from_millis(50)).is_err(),
      "an inactive non-Mock-Tx preview must not wake the active SDR loop"
    );
    assert!(shared
      .paused_frame_request_for_source("rtl-sdr-1")
      .is_none());
  }

  #[test]
  #[serial]
  #[cfg(has_hackrf)]
  fn request_next_frame_wakes_tx_capable_half_duplex_source() {
    let shared = test_shared_state();
    let (cmd_tx, cmd_rx, broadcast_tx) = test_channels();
    assert_eq!(active_source_id(&shared), "mock-apt");

    // A physical HackRF in half-duplex mode advertises tx_rx capability even
    // when a separate Rx source is active. A standby preview request for it
    // must be honored so the Tx monitor can publish the synthesized payload.
    shared.hackrf_inventory.lock().unwrap().push(
      crate::server::shared_state::HackRfInventoryDevice {
        serial_number: "00000001".to_string(),
        index: 0,
      },
    );

    let message: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"request_next_frame",
        "source_id":"hackrf_one-00000001",
        "centerFrequencyHz":137100000,
        "sample_rate":2400000
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, message);

    let cmd = cmd_rx
      .recv_timeout(Duration::from_millis(100))
      .expect("tx-capable half-duplex preview should wake standby publish");
    match cmd {
      SdrCommand::RequestNextFrame => {}
      other => panic!("unexpected command: {:?}", other),
    }
    assert!(
      shared
        .paused_frame_request_for_source("hackrf_one-00000001")
        .is_some(),
      "half-duplex Tx preview should arm even when the source is not active"
    );
  }

  #[test]
  #[serial]
  fn request_next_frame_arms_pending_mock_tx_and_wakes_standby_publish() {
    let shared = test_shared_state();
    let (cmd_tx, cmd_rx, broadcast_tx) = test_channels();
    assert_eq!(active_source_id(&shared), "mock-apt");
    shared.request_source_switch("mock-tx");

    let message: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"request_next_frame",
        "source_id":"mock-tx",
        "centerFrequencyHz":137100000,
        "sample_rate":2400000
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, message);

    let cmd = cmd_rx
      .recv_timeout(Duration::from_millis(100))
      .expect("pending Mock Tx preview should wake standby publish");
    match cmd {
      SdrCommand::RequestNextFrame => {}
      other => panic!("unexpected command: {:?}", other),
    }
    assert!(
      shared.paused_frame_request_for_source("mock-tx").is_some(),
      "Mock Tx standby preview should arm during the pending handoff"
    );
  }

  #[test]
  fn paused_frame_request_cannot_be_consumed_by_another_source_socket() {
    let shared = test_shared_state();
    shared.mark_paused_frame_requested("mock-tx");

    assert!(
      take_source_owned_paused_frame_request(&shared, "mock-apt").is_none()
    );
    assert!(shared.paused_frame_request_for_source("mock-tx").is_some());
  }

  #[test]
  #[serial]
  fn mock_tx_standby_preview_is_source_owned_and_contains_iq() {
    let shared = test_shared_state();
    crate::safety::TX_MONITOR_SAMPLE_RATE_HZ
      .store(2_400_000, Ordering::Relaxed);
    *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap() = 137_100_000.0;
    *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap() = 137_100_000.0;
    *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap() = 2_400_000.0;
    *crate::safety::TX_SIGNAL.lock().unwrap() = "wifi".to_string();

    let frame = build_mock_tx_standby_preview_frame(&shared);

    assert_eq!(frame.source_id, "mock-tx");
    assert_eq!(frame.data_type.as_deref(), Some("iq_raw"));
    assert_eq!(frame.sample_rate, Some(3_200_000));
    assert!(!frame.iq_data.is_empty());
  }

  #[test]
  #[serial]
  fn start_tx_status_preserves_monitor_view_so_carrier_stays_visible() {
    let shared = test_shared_state();
    let (cmd_tx, _cmd_rx, broadcast_tx) = test_channels();
    crate::safety::TX_MONITOR_SAMPLE_RATE_HZ
      .store(3_200_000, Ordering::Relaxed);
    *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap() = 5_336_000.0;
    *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap() = 5_336_000.0;
    *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap() = 1_000_000.0;
    *crate::safety::TX_POWER_DBM.lock().unwrap() = -18.0;
    *crate::safety::TX_SIGNAL.lock().unwrap() = "wifi".to_string();
    *crate::safety::TX_IFFT_SIZE.lock().unwrap() = 2048;
    crate::safety::TX_TRANSMITTING.store(false, Ordering::Relaxed);

    let standby = build_mock_tx_standby_preview_frame(&shared);
    let standby_peak = standby
      .iq_data
      .iter()
      .map(|byte| (*byte as i16 - 128).abs())
      .max()
      .unwrap_or(0);
    assert!(
      standby_peak > 3,
      "standby preview should contain a visible carrier, peak={standby_peak}"
    );

    // Reproduce the Start Tx bug: move only the carrier far outside the current
    // monitor view. Without viewCenterHz the synthesizer returns a noise floor.
    let broken: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"status",
        "status":"transmitting",
        "txDevice":"Mock Tx SDR",
        "centerFrequencyHz":137100000,
        "bandwidthHz":1000000,
        "powerDbm":-18,
        "txSignal":"wifi"
      }"#,
    )
    .unwrap();
    handle_message(&cmd_tx, &shared, &broadcast_tx, broken);
    assert!(
      !crate::safety::TX_TRANSMITTING.load(Ordering::Relaxed),
      "status handling must wait for the Tx worker to confirm the hardware write"
    );
    let broken_frame = build_mock_tx_standby_preview_frame(&shared);
    let broken_peak = broken_frame
      .iq_data
      .iter()
      .map(|byte| (*byte as i16 - 128).abs())
      .max()
      .unwrap_or(0);
    assert!(
      broken_peak <= 3,
      "carrier outside the monitor view must collapse to the noise floor"
    );

    crate::safety::TX_TRANSMITTING.store(false, Ordering::Relaxed);
    *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap() = 5_336_000.0;
    *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap() = 5_336_000.0;

    let aligned: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"status",
        "status":"transmitting",
        "txDevice":"Mock Tx SDR",
        "centerFrequencyHz":13875000,
        "viewCenterHz":13875000,
        "sample_rate":3200000,
        "bandwidthHz":1000000,
        "powerDbm":-18,
        "txSignal":"wifi"
      }"#,
    )
    .unwrap();
    handle_message(&cmd_tx, &shared, &broadcast_tx, aligned);
    assert_eq!(
      *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap(),
      13_875_000.0
    );
    assert_eq!(
      *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap(),
      13_875_000.0
    );
    assert_eq!(
      crate::safety::TX_MONITOR_SAMPLE_RATE_HZ.load(Ordering::Relaxed),
      3_200_000
    );

    let live = build_mock_tx_standby_preview_frame(&shared);
    let live_peak = live
      .iq_data
      .iter()
      .map(|byte| (*byte as i16 - 128).abs())
      .max()
      .unwrap_or(0);
    assert!(
      live_peak > 3,
      "Start Tx that preserves the monitor view must keep a visible carrier, peak={live_peak}"
    );
  }

  #[test]
  #[serial]
  fn device_swap_changes_payload_form_independent_of_source_identifier() {
    let shared = test_shared_state();
    let mut mock_apt =
      SdrProcessor::new_mock_apt().expect("mock apt processor");
    mock_apt
      .initialize()
      .expect("mock apt device should initialize");
    mock_apt
      .read_and_process_frame()
      .expect("mock apt should produce a frame");
    let apt_form = payload_form(&mock_apt.frame.last_frame_raw_iq);

    crate::safety::TX_MONITOR_SAMPLE_RATE_HZ
      .store(2_400_000, Ordering::Relaxed);
    *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap() = 137_100_000.0;
    *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap() = 137_100_000.0;
    *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap() = 2_400_000.0;
    *crate::safety::TX_SIGNAL.lock().unwrap() = "wifi".to_string();
    let tx_frame = build_mock_tx_standby_preview_frame(&shared);
    let tx_form = payload_form(&tx_frame.iq_data);

    assert_ne!(
      apt_form, tx_form,
      "source swap must change the I/Q payload form"
    );
  }

  #[test]
  #[serial]
  fn status_disable_without_bandwidth_keeps_existing_tx_bandwidth() {
    let shared = test_shared_state();
    let (cmd_tx, cmd_rx, broadcast_tx) = test_channels();

    *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap() = 2_400_000.0;
    let message: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"status",
        "status":"standby",
        "txDevice":"Mock Tx SDR"
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, message);

    let cmd = cmd_rx
      .recv_timeout(Duration::from_millis(100))
      .expect("expected SetTransmitStatus command");
    match cmd {
      SdrCommand::SetTransmitStatus {
        enabled,
        bandwidth_hz,
        ..
      } => {
        assert!(!enabled);
        assert_eq!(bandwidth_hz, Some(2_400_000.0));
      }
      other => panic!("unexpected command: {:?}", other),
    }
    assert_eq!(*crate::safety::TX_BANDWIDTH_HZ.lock().unwrap(), 2_400_000.0);
  }

  #[test]
  #[serial]
  fn status_without_signal_defaults_to_wifi() {
    let shared = test_shared_state();
    let (cmd_tx, cmd_rx, broadcast_tx) = test_channels();

    let message: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"status",
        "status":"transmitting",
        "txDevice":"Mock Tx SDR"
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, message);

    let cmd = cmd_rx
      .recv_timeout(Duration::from_millis(100))
      .expect("expected SetTransmitStatus command");
    match cmd {
      SdrCommand::SetTransmitStatus {
        enabled,
        device,
        serial_number,
        tx_signal,
        ..
      } => {
        assert!(enabled);
        assert_eq!(device, "Mock Tx SDR");
        assert_eq!(serial_number, "mock-tx");
        assert_eq!(tx_signal.as_deref(), Some("wifi"));
      }
      other => panic!("unexpected command: {:?}", other),
    }

    assert_eq!(crate::safety::TX_SIGNAL.lock().unwrap().as_str(), "wifi");
  }

  #[test]
  #[serial]
  fn status_legacy_apt_signal_falls_back_to_wifi() {
    let shared = test_shared_state();
    let (cmd_tx, cmd_rx, broadcast_tx) = test_channels();

    let message: WebSocketMessage = serde_json::from_str(
      r#"{
        "type":"status",
        "status":"transmitting",
        "txDevice":"Mock Tx SDR",
        "txSignal":"apt"
      }"#,
    )
    .unwrap();

    handle_message(&cmd_tx, &shared, &broadcast_tx, message);

    let cmd = cmd_rx
      .recv_timeout(Duration::from_millis(100))
      .expect("expected SetTransmitStatus command");
    match cmd {
      SdrCommand::SetTransmitStatus { tx_signal, .. } => {
        assert_eq!(tx_signal.as_deref(), Some("wifi"));
      }
      other => panic!("unexpected command: {:?}", other),
    }
  }

  #[test]
  fn mock_tx_source_iq_frames_bypass_pause_while_transmitting() {
    assert!(should_send_source_iq_frame("mock-tx", true, false, true));
    assert!(should_send_source_iq_frame("mock-tx", true, true, false));
    assert!(should_send_source_iq_frame("mock-tx", false, false, false));
    assert!(!should_send_source_iq_frame("mock-tx", true, false, false));
    assert!(should_send_source_iq_frame("mock-apt", true, false, true));
  }

  #[test]
  fn hackrf_tx_monitor_frames_bypass_pause_while_transmitting() {
    assert!(should_send_source_iq_frame(
      "hackrf_one-test",
      true,
      false,
      true,
    ));
  }

  #[test]
  fn v2_iq_envelope_carries_source_epoch_sequence_and_decryptable_payload() {
    let key = [7u8; 32];
    let spectrum = SpectrumData {
      message_type: "spectrum".to_string(),
      waveform: Vec::new(),
      is_mock_apt: false,
      source_id: "rtl-sdr-v4".to_string(),
      stream_epoch: 7,
      sequence: 11,
      center_frequency_hz: Some(137_100_000),
      waveform_span_hz: None,
      timestamp: 1234,
      data_type: Some("iq_raw".to_string()),
      sample_rate: Some(2_400_000),
      power_scale: None,
      iq_data: vec![128, 129, 127, 126],
      demod_iq_data: Vec::new(),
      iq_sample_encoding: None,
      is_tx_monitor: false,
      is_tx_preview: Some(true),
    };

    let encoded = encode_encrypted_iq_frame_v2(
      &key,
      &spectrum,
      "rtl-sdr-v4",
      7,
      11,
      IqFrameStatus::Standby,
    )
    .expect("v2 frame should encode");
    assert_eq!(&encoded[0..4], b"NAPT");
    assert_eq!(encoded[4], 2);
    assert_eq!(encoded[10], 1);
    let header_len = u16::from_le_bytes([encoded[6], encoded[7]]) as usize;
    assert_eq!(header_len, 56 + "rtl-sdr-v4".len());
    assert_eq!(u64::from_le_bytes(encoded[16..24].try_into().unwrap()), 7);
    assert_eq!(u64::from_le_bytes(encoded[24..32].try_into().unwrap()), 11);
    assert_eq!(&encoded[56..header_len], b"rtl-sdr-v4");
    let decrypted =
      crate::crypto::decrypt_payload_binary(&key, &encoded[header_len..])
        .expect("v2 payload should decrypt");
    assert_eq!(decrypted, spectrum.iq_data);
  }

  #[test]
  fn max_fft_stream_frame_fits_the_multiplexed_websocket_write_budget() {
    let event =
      StreamEvent::Frame(crate::server::stream_manager::StreamFrame {
        key: StreamKey::new("mock-apt", StreamMode::Rx),
        stream_epoch: 1,
        options_revision: 1,
        sequence: 1,
        timestamp: 1234,
        center_frequency_hz: Some(1_600_000),
        sample_rate_hz: 3_200_000,
        iq_data: Arc::new(vec![128; 262_144 * 2]),
        demod_iq_data: None,
        iq_sample_encoding: None,
        spectrum_iq_data: Some(Arc::new(vec![127; 262_144 * 2 + 2])),
        spectrum_ppm_correction: Some(
          crate::signal_port::fft::types::PpmSpectrumCorrection {
            correction_hz: 41.2,
            input_per_output: 1.000_001,
            source_offset: 0.25,
          },
        ),
        is_tx_preview: false,
      });

    let encoded = stream_event_json(&event, &[7u8; 32])
      .expect("maximum-size stream frame should encode");
    let encoded_bytes = serde_json::to_vec(&encoded).unwrap();
    assert!(
      encoded_bytes.len() <= super::WS_MAX_WRITE_BUFFER_BYTES,
      "encoded stream frame is {} bytes but websocket write budget is {}",
      encoded_bytes.len(),
      super::WS_MAX_WRITE_BUFFER_BYTES,
    );
  }

  #[test]
  fn managed_stream_serializes_encrypted_raw_spectrum_iq_and_correction_model()
  {
    let raw_spectrum_iq = vec![10, 11, 12, 13, 14, 15];
    let event =
      StreamEvent::Frame(crate::server::stream_manager::StreamFrame {
        key: StreamKey::new("rtl-sdr-v4", StreamMode::Rx),
        stream_epoch: 2,
        options_revision: 3,
        sequence: 4,
        timestamp: 5,
        center_frequency_hz: Some(1_618_000),
        sample_rate_hz: 3_200_000,
        iq_data: Arc::new(vec![20, 21, 22, 23]),
        demod_iq_data: None,
        iq_sample_encoding: None,
        spectrum_iq_data: Some(Arc::new(raw_spectrum_iq.clone())),
        spectrum_ppm_correction: Some(
          crate::signal_port::fft::types::PpmSpectrumCorrection {
            correction_hz: 41.2,
            input_per_output: 1.000_001,
            source_offset: 0.25,
          },
        ),
        is_tx_preview: false,
      });

    let encoded = super::stream_event_json(&event, &[9u8; 32])
      .expect("spectrum frame should encode");
    let encrypted = encoded["spectrumIqData"].as_str().unwrap();
    let ciphertext = base64::engine::general_purpose::STANDARD
      .decode(encrypted)
      .unwrap();
    let decrypted =
      crate::crypto::decrypt_payload_binary(&[9u8; 32], &ciphertext)
        .expect("spectrum sibling payload should decrypt");
    assert_eq!(decrypted, raw_spectrum_iq);
    assert_eq!(
      encoded["spectrumPpmCorrection"]["correctionHz"],
      serde_json::json!(41.2)
    );
    assert_eq!(
      encoded["spectrumPpmCorrection"]["inputPerOutput"],
      serde_json::json!(1.000_001)
    );
    assert_eq!(
      encoded["spectrumPpmCorrection"]["sourceOffset"],
      serde_json::json!(0.25)
    );
  }

  #[test]
  fn v2_source_filter_requires_exact_frame_ownership() {
    assert!(source_iq_v2_frame_matches_source("rtl-sdr-1", "rtl-sdr-1"));
    assert!(!source_iq_v2_frame_matches_source("rtl-sdr-1", "rtl-sdr-2"));
  }

  #[test]
  fn source_iq_delivery_discards_backlog_and_keeps_latest_owned_frame() {
    let (spectrum_tx, mut spectrum_rx) = broadcast::channel(8);
    let frame = |source_id: &str, sequence: u64| {
      Arc::new(SpectrumData {
        message_type: "spectrum".to_string(),
        waveform: Vec::new(),
        is_mock_apt: source_id == "mock-apt",
        source_id: source_id.to_string(),
        stream_epoch: 1,
        sequence,
        center_frequency_hz: Some(137_100_000),
        waveform_span_hz: None,
        timestamp: sequence as i64,
        data_type: Some("iq_raw".to_string()),
        sample_rate: Some(3_200_000),
        power_scale: None,
        iq_data: vec![128, 128],
        demod_iq_data: Vec::new(),
        iq_sample_encoding: None,
        is_tx_monitor: false,
        is_tx_preview: None,
      })
    };

    spectrum_tx.send(frame("mock-tx", 1)).unwrap();
    spectrum_tx.send(frame("mock-apt", 2)).unwrap();
    spectrum_tx.send(frame("mock-tx", 3)).unwrap();
    let first = spectrum_rx.try_recv().unwrap();

    let latest =
      drain_latest_source_iq_frame(&mut spectrum_rx, "mock-tx", first);

    assert_eq!(latest.source_id, "mock-tx");
    assert_eq!(latest.sequence, 3);
    assert!(spectrum_rx.try_recv().is_err());
  }

  #[test]
  fn paused_request_rejects_frames_from_before_the_request_floor() {
    assert!(!is_frame_after_paused_request(7, 10, 7, 10));
    assert!(!is_frame_after_paused_request(7, 9, 7, 10));
    assert!(is_frame_after_paused_request(7, 11, 7, 10));
    assert!(!is_frame_after_paused_request(8, 1, 7, 10));
  }

  #[test]
  fn source_iq_subscription_accepts_the_active_rtl_source() {
    let shared = test_shared_state();
    shared.update_device_status(
      true,
      "RTL-SDR v4".to_string(),
      DeviceProfile {
        kind: "rtl-sdr".to_string(),
        is_rtl_sdr: true,
        supports_approx_dbm: true,
        iq_format: Some(crate::server::types::IqFormat::default()),
      },
    );
    shared.update_device_usb_strings(
      "00000001".to_string(),
      "RTLSDRBlog".to_string(),
      "Blog V4".to_string(),
    );

    assert!(source_iq_subscription_matches_active_source(
      &shared,
      "rtl-sdr-00000001",
      "00000001"
    ));
    assert!(!source_iq_subscription_matches_active_source(
      &shared, "mock-apt", "mock-apt"
    ));
  }

  #[test]
  fn source_iq_subscription_rejects_mock_active_for_hardware_subscription() {
    let shared = test_shared_state();
    shared.update_device_status(
      false,
      "Mock APT SDR".to_string(),
      crate::server::websocket_server::build_device_profile("mock_apt"),
    );
    shared.update_device_usb_strings(
      "mock-apt".to_string(),
      "N-APT".to_string(),
      "Mock APT SDR".to_string(),
    );

    assert!(!source_iq_subscription_matches_active_source(
      &shared,
      "rtl-sdr-00000001",
      "00000001"
    ));
    assert!(source_iq_subscription_matches_active_source(
      &shared, "mock-tx", "mock-tx"
    ));
  }

  #[test]
  fn source_iq_subscription_accepts_active_rtl_stream_key_alias() {
    let shared = test_shared_state();
    shared.update_device_status(
      true,
      "RTL-SDR v4".to_string(),
      DeviceProfile {
        kind: "rtl-sdr".to_string(),
        is_rtl_sdr: true,
        supports_approx_dbm: true,
        iq_format: Some(crate::server::types::IqFormat::default()),
      },
    );
    shared.update_device_usb_strings(
      "00000001".to_string(),
      "RTLSDRBlog".to_string(),
      "Blog V4".to_string(),
    );

    assert!(source_iq_subscription_matches_active_source(
      &shared,
      "rtl-sdr-stale-id",
      "00000001"
    ));
  }

  #[test]
  fn source_iq_subscription_accepts_pre_serial_rtl_socket_after_id_stabilizes()
  {
    let shared = test_shared_state();
    shared.update_device_status(
      true,
      "RTL-SDR v4".to_string(),
      DeviceProfile {
        kind: "rtl-sdr".to_string(),
        is_rtl_sdr: true,
        supports_approx_dbm: true,
        iq_format: Some(crate::server::types::IqFormat::default()),
      },
    );
    shared.update_device_usb_strings(
      "00000001".to_string(),
      "RTLSDRBlog".to_string(),
      "Blog V4".to_string(),
    );

    assert!(source_iq_subscription_matches_active_source(
      &shared,
      "rtl-sdr-0",
      "rtl-sdr-0"
    ));
  }
}
