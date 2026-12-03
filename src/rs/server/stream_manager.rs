use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt::{Display, Formatter};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::broadcast;

use super::stream_contract::StreamDeliveryPolicy;

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamMode {
  Rx,
  Tx,
}

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamKey {
  pub source_id: String,
  pub mode: StreamMode,
}

impl StreamKey {
  pub fn new(source_id: impl Into<String>, mode: StreamMode) -> Self {
    Self {
      source_id: source_id.into(),
      mode,
    }
  }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RxStreamOptions {
  pub center_frequency_hz: u64,
  pub sample_rate_hz: u32,
  #[serde(default)]
  pub min_frequency_hz: Option<u64>,
  #[serde(default)]
  pub max_frequency_hz: Option<u64>,
  #[serde(default)]
  pub signal_area: Option<String>,
  #[serde(default)]
  pub origin_id: Option<String>,
  pub fft_size: usize,
  pub fft_window: Option<String>,
  pub frame_rate: Option<u32>,
  #[serde(default)]
  pub max_frame_rate: Option<u32>,
  pub gain: Option<f64>,
  #[serde(default)]
  pub hackrf_lna_gain: Option<f64>,
  #[serde(default)]
  pub hackrf_vga_gain: Option<f64>,
  #[serde(default)]
  pub hackrf_amp_enable: Option<bool>,
  #[serde(default)]
  /// Hardware PPM. Zero while app correction is enabled.
  pub ppm: Option<i32>,
  #[serde(default)]
  pub app_ppm: Option<i32>,
  #[serde(default)]
  pub use_app_ppm_correction: Option<bool>,
  #[serde(default)]
  pub tuner_agc: Option<bool>,
  #[serde(default)]
  pub rtl_agc: Option<bool>,
  #[serde(default)]
  pub offset_tuning: Option<bool>,
  #[serde(default)]
  pub direct_sampling: Option<u8>,
  #[serde(default)]
  pub tuner_bandwidth: Option<u32>,
  #[serde(default)]
  pub mirror_spectrum_below_zero: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TxStreamOptions {
  pub center_frequency_hz: u64,
  pub sample_rate_hz: u32,
  pub bandwidth_hz: u32,
  /// The monitor may acquire a wider/off-center view than the Tx carrier.
  #[serde(default)]
  pub view_center_hz: Option<u64>,
  #[serde(default)]
  pub view_sample_rate_hz: Option<u32>,
  pub signal: String,
  pub power_dbm: f64,
  pub ifft_size: usize,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum StreamOptions {
  Rx(RxStreamOptions),
  Tx(TxStreamOptions),
}

impl StreamOptions {
  fn mode(&self) -> StreamMode {
    match self {
      Self::Rx(_) => StreamMode::Rx,
      Self::Tx(_) => StreamMode::Tx,
    }
  }
}

#[derive(Clone, Debug, PartialEq)]
pub struct StreamFrame {
  pub key: StreamKey,
  pub stream_epoch: u64,
  pub options_revision: u64,
  pub sequence: u64,
  pub timestamp: i64,
  pub center_frequency_hz: Option<u64>,
  pub sample_rate_hz: u32,
  pub iq_data: Arc<Vec<u8>>,
  /// Optional exact high-precision bytes for the demodulation path.
  pub demod_iq_data: Option<Arc<Vec<u8>>>,
  pub iq_sample_encoding: Option<crate::signal_port::fft::types::IqSampleEncoding>,
  /// Untouched RTL-SDR source bytes paired with a frontend GPU correction.
  pub spectrum_iq_data: Option<Arc<Vec<u8>>>,
  pub spectrum_ppm_correction:
    Option<crate::signal_port::fft::types::PpmSpectrumCorrection>,
  pub is_tx_preview: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TxStreamPayload {
  pub center_frequency_hz: u64,
  pub sample_rate_hz: u32,
  pub iq_data: Arc<Vec<u8>>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum StreamEvent {
  Opened {
    key: StreamKey,
    stream_epoch: u64,
    options_revision: u64,
    options: StreamOptions,
  },
  OptionsApplied {
    key: StreamKey,
    stream_epoch: u64,
    options_revision: u64,
    options: StreamOptions,
  },
  Frame(StreamFrame),
  State {
    key: StreamKey,
    stream_epoch: u64,
    options_revision: u64,
    state: StreamState,
    reason: Option<String>,
  },
  Error {
    key: StreamKey,
    stream_epoch: u64,
    options_revision: u64,
    code: String,
    message: String,
  },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StreamState {
  Opening,
  Ready,
  Stopping,
  Unavailable,
  Error,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct SourceStreamCapabilities {
  pub can_receive: bool,
  pub can_transmit: bool,
  pub full_duplex: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamMetrics {
  pub subscriber_count: usize,
  pub accepted_frames: u64,
  pub sequence: u64,
  pub stream_epoch: u64,
  pub options_revision: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct StreamMetricsSnapshot {
  pub key: StreamKey,
  pub subscriber_count: usize,
  pub accepted_frames: u64,
  pub sequence: u64,
  pub stream_epoch: u64,
  pub options_revision: u64,
}

#[derive(Debug, Eq, PartialEq)]
pub enum StreamError {
  InvalidOptions,
  Capability(String),
  Arbitration(String),
  MissingStream,
  OptionsPending,
}

impl StreamError {
  pub fn code(&self) -> &'static str {
    match self {
      Self::InvalidOptions => "options",
      Self::Capability(_) => "capability",
      Self::Arbitration(_) => "arbitration",
      Self::MissingStream => "missing_stream",
      Self::OptionsPending => "options_pending",
    }
  }
}

impl Display for StreamError {
  fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
    match self {
      Self::InvalidOptions => {
        formatter.write_str("stream options do not match stream mode")
      }
      Self::Capability(message) | Self::Arbitration(message) => {
        formatter.write_str(message)
      }
      Self::MissingStream => formatter.write_str("stream is not active"),
      Self::OptionsPending => {
        formatter.write_str("stream options have not been applied")
      }
    }
  }
}

impl std::error::Error for StreamError {}

struct StreamEntry {
  options: StreamOptions,
  stream_epoch: u64,
  options_revision: u64,
  options_pending: bool,
  sequence: u64,
  accepted_frames: u64,
  subscribers: HashMap<u64, SubscriberContract>,
  close_generation: u64,
  sender: broadcast::Sender<StreamEvent>,
}

/// Per-connection subscriber state. This is deliberately separate from the
/// source/device state: the backend may use unanimity across these contracts
/// to idle acquisition, but it must not turn one subscriber's pause into a
/// global pause visible to the other subscribers.
struct SubscriberContract {
  mock_tx_preview_pending: bool,
  paused: Arc<AtomicBool>,
  next_frame_requested: Arc<AtomicBool>,
  delivery_policy: Arc<AtomicU8>,
}

struct ManagerInner {
  streams: Mutex<HashMap<StreamKey, StreamEntry>>,
  capabilities: Mutex<HashMap<String, SourceStreamCapabilities>>,
  tx_payloads: Mutex<HashMap<StreamKey, TxStreamPayload>>,
  tx_frames: broadcast::Sender<StreamFrame>,
  next_epoch: AtomicU64,
  next_subscription: AtomicU64,
  no_subscriber_grace: Duration,
}

#[derive(Clone)]
pub struct StreamingSourceModeManager {
  inner: Arc<ManagerInner>,
}

pub struct StreamSubscription {
  manager: Weak<ManagerInner>,
  key: StreamKey,
  subscription_id: u64,
  receiver: broadcast::Receiver<StreamEvent>,
  active: Arc<AtomicBool>,
  paused: Arc<AtomicBool>,
  next_frame_requested: Arc<AtomicBool>,
  delivery_policy: Arc<AtomicU8>,
  pending_event: Option<StreamEvent>,
}

fn delivery_policy_to_u8(policy: StreamDeliveryPolicy) -> u8 {
  match policy {
    StreamDeliveryPolicy::Latest => 0,
    StreamDeliveryPolicy::Lossless => 1,
  }
}

fn delivery_policy_from_u8(value: u8) -> StreamDeliveryPolicy {
  if value == delivery_policy_to_u8(StreamDeliveryPolicy::Latest) {
    StreamDeliveryPolicy::Latest
  } else {
    StreamDeliveryPolicy::Lossless
  }
}

impl StreamingSourceModeManager {
  pub fn new(no_subscriber_grace: Duration) -> Self {
    let (tx_frames, _) = broadcast::channel(64);
    Self {
      inner: Arc::new(ManagerInner {
        streams: Mutex::new(HashMap::new()),
        capabilities: Mutex::new(HashMap::new()),
        tx_payloads: Mutex::new(HashMap::new()),
        tx_frames,
        next_epoch: AtomicU64::new(1),
        next_subscription: AtomicU64::new(1),
        no_subscriber_grace,
      }),
    }
  }

  pub fn register_source(
    &self,
    source_id: impl Into<String>,
    capabilities: SourceStreamCapabilities,
  ) {
    self
      .inner
      .capabilities
      .lock()
      .unwrap()
      .insert(source_id.into(), capabilities);
  }

  pub fn subscribe(
    &self,
    key: StreamKey,
    options: StreamOptions,
  ) -> Result<StreamSubscription, StreamError> {
    self.subscribe_with_policy(key, options, StreamDeliveryPolicy::Lossless)
  }

  pub fn subscribe_with_policy(
    &self,
    key: StreamKey,
    options: StreamOptions,
    delivery_policy: StreamDeliveryPolicy,
  ) -> Result<StreamSubscription, StreamError> {
    self.subscribe_with_policy_inner(key, options, delivery_policy, false)
  }

  /// Subscribe with an initial RX configuration that must be applied before
  /// any frame is delivered. The WebSocket handler uses this while it applies
  /// the source-owned settings on the acquisition path.
  pub fn subscribe_with_pending_options(
    &self,
    key: StreamKey,
    options: StreamOptions,
    delivery_policy: StreamDeliveryPolicy,
  ) -> Result<StreamSubscription, StreamError> {
    self.subscribe_with_policy_inner(key, options, delivery_policy, true)
  }

  fn subscribe_with_policy_inner(
    &self,
    key: StreamKey,
    options: StreamOptions,
    delivery_policy: StreamDeliveryPolicy,
    options_pending_on_new_stream: bool,
  ) -> Result<StreamSubscription, StreamError> {
    if key.source_id.trim().is_empty() || options.mode() != key.mode {
      return Err(StreamError::InvalidOptions);
    }
    self.validate_capability(&key)?;

    let mut streams = self.inner.streams.lock().unwrap();
    if self.has_conflicting_mode(&key, &streams) {
      return Err(StreamError::Arbitration(format!(
        "source {} is already streaming the other half-duplex mode",
        key.source_id
      )));
    }
    if let Some(entry) = streams.get_mut(&key) {
      if options.mode() != entry.options.mode() {
        return Err(StreamError::InvalidOptions);
      }
      entry.close_generation = entry.close_generation.wrapping_add(1);
      let receiver = entry.sender.subscribe();
      // A second subscriber hydrates from the existing device-owned stream.
      // It must not turn its stale local request into a global reconfiguration;
      // callers use update_options for an intentional device-scoped change.
      let subscription_id = self.next_subscription();
      let paused = Arc::new(AtomicBool::new(false));
      let next_frame_requested = Arc::new(AtomicBool::new(false));
      let delivery_policy =
        Arc::new(AtomicU8::new(delivery_policy_to_u8(delivery_policy)));
      entry.subscribers.insert(
        subscription_id,
        SubscriberContract {
          mock_tx_preview_pending: false,
          paused: paused.clone(),
          next_frame_requested: next_frame_requested.clone(),
          delivery_policy: delivery_policy.clone(),
        },
      );
      return Ok(self.make_subscription(
        key,
        receiver,
        subscription_id,
        paused,
        next_frame_requested,
        delivery_policy,
      ));
    }

    let (sender, receiver) = broadcast::channel(32);
    let stream_epoch = self.next_epoch();
    let options_revision = 1;
    let subscription_id = self.next_subscription();
    let paused = Arc::new(AtomicBool::new(false));
    let next_frame_requested = Arc::new(AtomicBool::new(false));
    let delivery_policy =
      Arc::new(AtomicU8::new(delivery_policy_to_u8(delivery_policy)));
    let mut subscribers = HashMap::new();
    subscribers.insert(
      subscription_id,
      SubscriberContract {
        mock_tx_preview_pending: false,
        paused: paused.clone(),
        next_frame_requested: next_frame_requested.clone(),
        delivery_policy: delivery_policy.clone(),
      },
    );
    streams.insert(
      key.clone(),
      StreamEntry {
        options,
        stream_epoch,
        options_revision,
        options_pending: options_pending_on_new_stream,
        sequence: 0,
        accepted_frames: 0,
        subscribers,
        close_generation: 0,
        sender,
      },
    );
    Ok(self.make_subscription(
      key,
      receiver,
      subscription_id,
      paused,
      next_frame_requested,
      delivery_policy,
    ))
  }

  fn make_subscription(
    &self,
    key: StreamKey,
    receiver: broadcast::Receiver<StreamEvent>,
    subscription_id: u64,
    paused: Arc<AtomicBool>,
    next_frame_requested: Arc<AtomicBool>,
    delivery_policy: Arc<AtomicU8>,
  ) -> StreamSubscription {
    StreamSubscription {
      manager: Arc::downgrade(&self.inner),
      key,
      subscription_id,
      receiver,
      active: Arc::new(AtomicBool::new(true)),
      paused,
      next_frame_requested,
      delivery_policy,
      pending_event: None,
    }
  }

  fn validate_capability(&self, key: &StreamKey) -> Result<(), StreamError> {
    let capabilities = self
      .inner
      .capabilities
      .lock()
      .unwrap()
      .get(&key.source_id)
      .copied()
      .unwrap_or(SourceStreamCapabilities {
        can_receive: true,
        can_transmit: true,
        full_duplex: true,
      });
    let allowed = match key.mode {
      StreamMode::Rx => capabilities.can_receive,
      StreamMode::Tx => capabilities.can_transmit,
    };
    if allowed {
      Ok(())
    } else {
      Err(StreamError::Capability(format!(
        "source {} does not support {:?} streaming",
        key.source_id, key.mode
      )))
    }
  }

  fn has_conflicting_mode(
    &self,
    key: &StreamKey,
    streams: &HashMap<StreamKey, StreamEntry>,
  ) -> bool {
    let capabilities = self
      .inner
      .capabilities
      .lock()
      .unwrap()
      .get(&key.source_id)
      .copied()
      .unwrap_or(SourceStreamCapabilities {
        can_receive: true,
        can_transmit: true,
        full_duplex: true,
      });
    if capabilities.full_duplex {
      return false;
    }
    streams.keys().any(|existing| {
      existing.source_id == key.source_id && existing.mode != key.mode
    })
  }

  fn next_epoch(&self) -> u64 {
    self.inner.next_epoch.fetch_add(1, Ordering::Relaxed)
  }

  fn next_subscription(&self) -> u64 {
    self.inner.next_subscription.fetch_add(1, Ordering::Relaxed)
  }

  pub fn publish_iq_frame(
    &self,
    key: &StreamKey,
    timestamp: i64,
    sample_rate_hz: u32,
    iq_data: Arc<Vec<u8>>,
  ) -> Result<StreamFrame, StreamError> {
    self.publish_iq_frame_with_metadata(
      key,
      timestamp,
      None,
      sample_rate_hz,
      iq_data,
      false,
    )
  }

  pub fn publish_iq_frame_with_metadata(
    &self,
    key: &StreamKey,
    timestamp: i64,
    center_frequency_hz: Option<u64>,
    sample_rate_hz: u32,
    iq_data: Arc<Vec<u8>>,
    is_tx_preview: bool,
  ) -> Result<StreamFrame, StreamError> {
    self.publish_iq_frame_with_metadata_inner(
      key,
      timestamp,
      center_frequency_hz,
      sample_rate_hz,
      iq_data,
      None,
      None,
      None,
      None,
      is_tx_preview,
      true,
    )
  }

  pub fn publish_iq_frame_with_spectrum_correction(
    &self,
    key: &StreamKey,
    timestamp: i64,
    center_frequency_hz: Option<u64>,
    sample_rate_hz: u32,
    iq_data: Arc<Vec<u8>>,
    spectrum_iq_data: Option<Arc<Vec<u8>>>,
    spectrum_ppm_correction: Option<
      crate::signal_port::fft::types::PpmSpectrumCorrection,
    >,
    is_tx_preview: bool,
  ) -> Result<StreamFrame, StreamError> {
    self.publish_iq_frame_with_metadata_inner(
      key,
      timestamp,
      center_frequency_hz,
      sample_rate_hz,
      iq_data,
      spectrum_iq_data,
      spectrum_ppm_correction,
      None,
      None,
      is_tx_preview,
      true,
    )
  }

  /// Publish a U8 display frame together with optional native-depth bytes.
  /// The paired encoding is carried with the same sequence and epoch so the
  /// client cannot accidentally interpret samples using stale device state.
  pub fn publish_iq_frame_with_sample_encoding(
    &self,
    key: &StreamKey,
    timestamp: i64,
    center_frequency_hz: Option<u64>,
    sample_rate_hz: u32,
    iq_data: Arc<Vec<u8>>,
    spectrum_iq_data: Option<Arc<Vec<u8>>>,
    spectrum_ppm_correction: Option<
      crate::signal_port::fft::types::PpmSpectrumCorrection,
    >,
    demod_iq_data: Option<Arc<Vec<u8>>>,
    iq_sample_encoding: Option<
      crate::signal_port::fft::types::IqSampleEncoding,
    >,
    is_tx_preview: bool,
  ) -> Result<StreamFrame, StreamError> {
    self.publish_iq_frame_with_metadata_inner(
      key,
      timestamp,
      center_frequency_hz,
      sample_rate_hz,
      iq_data,
      spectrum_iq_data,
      spectrum_ppm_correction,
      demod_iq_data,
      iq_sample_encoding,
      is_tx_preview,
      true,
    )
  }

  /// Publish a display-only monitor frame to source subscribers.
  ///
  /// The TX monitor itself listens to `tx_frames` for upstream payloads from
  /// the transmitter. Its own generated display frames must not be emitted to
  /// that same bus or the monitor will immediately wake itself and spin.
  pub fn publish_monitor_iq_frame_with_metadata(
    &self,
    key: &StreamKey,
    timestamp: i64,
    center_frequency_hz: Option<u64>,
    sample_rate_hz: u32,
    iq_data: Arc<Vec<u8>>,
    is_tx_preview: bool,
  ) -> Result<StreamFrame, StreamError> {
    self.publish_iq_frame_with_metadata_inner(
      key,
      timestamp,
      center_frequency_hz,
      sample_rate_hz,
      iq_data,
      None,
      None,
      None,
      None,
      is_tx_preview,
      false,
    )
  }

  /// Publish a device-option application failure to every subscriber of the
  /// stream that owns the device.
  pub fn publish_error(
    &self,
    key: &StreamKey,
    code: impl Into<String>,
    message: impl Into<String>,
  ) -> Result<(), StreamError> {
    let streams = self.inner.streams.lock().unwrap();
    let entry = streams.get(key).ok_or(StreamError::MissingStream)?;
    let _ = entry.sender.send(StreamEvent::Error {
      key: key.clone(),
      stream_epoch: entry.stream_epoch,
      options_revision: entry.options_revision,
      code: code.into(),
      message: message.into(),
    });
    Ok(())
  }

  fn publish_iq_frame_with_metadata_inner(
    &self,
    key: &StreamKey,
    timestamp: i64,
    center_frequency_hz: Option<u64>,
    sample_rate_hz: u32,
    iq_data: Arc<Vec<u8>>,
    spectrum_iq_data: Option<Arc<Vec<u8>>>,
    spectrum_ppm_correction: Option<
      crate::signal_port::fft::types::PpmSpectrumCorrection,
    >,
    demod_iq_data: Option<Arc<Vec<u8>>>,
    iq_sample_encoding: Option<
      crate::signal_port::fft::types::IqSampleEncoding,
    >,
    is_tx_preview: bool,
    emit_to_tx_bus: bool,
  ) -> Result<StreamFrame, StreamError> {
    let mut streams = self.inner.streams.lock().unwrap();
    let entry = streams.get_mut(key).ok_or(StreamError::MissingStream)?;
    if entry.options_pending {
      return Err(StreamError::OptionsPending);
    }
    entry.sequence += 1;
    entry.accepted_frames += 1;
    let frame = StreamFrame {
      key: key.clone(),
      stream_epoch: entry.stream_epoch,
      options_revision: entry.options_revision,
      sequence: entry.sequence,
      timestamp,
      center_frequency_hz,
      sample_rate_hz,
      iq_data,
      demod_iq_data,
      iq_sample_encoding,
      spectrum_iq_data,
      spectrum_ppm_correction,
      is_tx_preview,
    };
    if is_tx_preview {
      for subscriber in entry.subscribers.values_mut() {
        if subscriber.mock_tx_preview_pending {
          subscriber.mock_tx_preview_pending = false;
          subscriber.next_frame_requested.store(true, Ordering::Release);
        }
      }
    }
    let _ = entry.sender.send(StreamEvent::Frame(frame.clone()));
    if emit_to_tx_bus && key.mode == StreamMode::Tx {
      let _ = self.inner.tx_frames.send(frame.clone());
    }
    Ok(frame)
  }

  /// Subscribe to the source-owned Tx frame publication. This is the single
  /// fan-out point for monitor/legacy consumers; it carries the same immutable
  /// IQ buffer and sequence that managed WebSocket subscribers receive.
  pub fn subscribe_tx_frames(&self) -> broadcast::Receiver<StreamFrame> {
    self.inner.tx_frames.subscribe()
  }

  pub fn options(&self, key: &StreamKey) -> Option<StreamOptions> {
    self
      .inner
      .streams
      .lock()
      .unwrap()
      .get(key)
      .map(|entry| entry.options.clone())
  }

  /// Returns true only when there is at least one subscriber and every
  /// subscriber has opted into the backend's universal idle optimization.
  /// A missing stream or a stream with no subscribers must keep producing so a
  /// new subscriber can still attach and receive its first frame.
  pub fn all_subscribers_paused(&self, key: &StreamKey) -> bool {
    let streams = self.inner.streams.lock().unwrap();
    let Some(entry) = streams.get(key) else {
      return false;
    };
    !entry.subscribers.is_empty()
      && entry.subscribers.values().all(|subscriber| {
        subscriber.paused.load(Ordering::Acquire)
          && !subscriber.next_frame_requested.load(Ordering::Acquire)
      })
  }

  /// Returns whether the managed stream has at least one subscriber. This is
  /// distinct from `all_subscribers_paused`: a managed subscriber is an
  /// explicit per-client delivery contract and must prevent the legacy global
  /// pause flag from blocking another client's live stream.
  pub fn has_subscribers(&self, key: &StreamKey) -> bool {
    self
      .inner
      .streams
      .lock()
      .unwrap()
      .get(key)
      .is_some_and(|entry| !entry.subscribers.is_empty())
  }

  /// Snapshot subscribed RX streams so the server can promote a stream that
  /// was opened while its source was active to an independent runtime after
  /// another source takes the legacy control processor.
  pub fn rx_stream_keys_with_subscribers(&self) -> Vec<StreamKey> {
    self
      .inner
      .streams
      .lock()
      .unwrap()
      .iter()
      .filter(|(key, entry)| {
        key.mode == StreamMode::Rx && !entry.subscribers.is_empty()
      })
      .map(|(key, _)| key.clone())
      .collect()
  }

  pub fn capabilities(
    &self,
    source_id: &str,
  ) -> Option<SourceStreamCapabilities> {
    self
      .inner
      .capabilities
      .lock()
      .unwrap()
      .get(source_id)
      .copied()
  }

  /// Allow exactly one newly published frame through a paused subscriber.
  /// Device tuning remains shared, but this delivery exception remains local
  /// to the subscriber that requested the retuned preview.
  pub(crate) fn has_ready_mock_tx_preview(&self, key: &StreamKey) -> bool {
    let streams = self.inner.streams.lock().unwrap();
    streams.get(key).is_some_and(|entry| {
      !entry.options_pending
        && entry
          .subscribers
          .values()
          .any(|subscriber| subscriber.mock_tx_preview_pending)
    })
  }

  pub fn request_next_frame(
    &self,
    key: &StreamKey,
    subscription_id: u64,
  ) -> Result<(), StreamError> {
    let mut streams = self.inner.streams.lock().unwrap();
    let entry = streams.get_mut(key).ok_or(StreamError::MissingStream)?;
    let subscriber = entry
      .subscribers
      .get_mut(&subscription_id)
      .ok_or(StreamError::MissingStream)?;
    subscriber
      .next_frame_requested
      .store(true, Ordering::Release);
    subscriber.mock_tx_preview_pending =
      key.mode == StreamMode::Tx && key.source_id == "mock-tx";
    Ok(())
  }

  /// Update one subscriber's local pause contract and return whether all
  /// subscribers are now paused. The aggregate is an optimization only; the
  /// subscriber flag itself remains local and is never broadcast as device
  /// state.
  pub fn set_subscriber_paused(
    &self,
    key: &StreamKey,
    subscription_id: u64,
    paused: bool,
  ) -> Result<bool, StreamError> {
    let streams = self.inner.streams.lock().unwrap();
    let entry = streams.get(key).ok_or(StreamError::MissingStream)?;
    let subscriber = entry
      .subscribers
      .get(&subscription_id)
      .ok_or(StreamError::MissingStream)?;
    subscriber.paused.store(paused, Ordering::Release);
    Ok(
      !entry.subscribers.is_empty()
        && entry
          .subscribers
          .values()
          .all(|subscriber| subscriber.paused.load(Ordering::Acquire)),
    )
  }

  pub fn set_subscriber_delivery_policy(
    &self,
    key: &StreamKey,
    subscription_id: u64,
    delivery_policy: StreamDeliveryPolicy,
  ) -> Result<StreamDeliveryPolicy, StreamError> {
    let streams = self.inner.streams.lock().unwrap();
    let entry = streams.get(key).ok_or(StreamError::MissingStream)?;
    let subscriber = entry
      .subscribers
      .get(&subscription_id)
      .ok_or(StreamError::MissingStream)?;
    subscriber
      .delivery_policy
      .store(delivery_policy_to_u8(delivery_policy), Ordering::Release);
    Ok(delivery_policy)
  }

  pub fn metrics(&self, key: &StreamKey) -> Option<StreamMetrics> {
    self
      .inner
      .streams
      .lock()
      .unwrap()
      .get(key)
      .map(|entry| StreamMetrics {
        subscriber_count: entry.subscribers.len(),
        accepted_frames: entry.accepted_frames,
        sequence: entry.sequence,
        stream_epoch: entry.stream_epoch,
        options_revision: entry.options_revision,
      })
  }

  pub fn metrics_snapshot(&self) -> Vec<StreamMetricsSnapshot> {
    self
      .inner
      .streams
      .lock()
      .unwrap()
      .iter()
      .map(|(key, entry)| StreamMetricsSnapshot {
        key: key.clone(),
        subscriber_count: entry.subscribers.len(),
        accepted_frames: entry.accepted_frames,
        sequence: entry.sequence,
        stream_epoch: entry.stream_epoch,
        options_revision: entry.options_revision,
      })
      .collect()
  }

  pub fn has_stream(&self, key: &StreamKey) -> bool {
    self.inner.streams.lock().unwrap().contains_key(key)
  }

  /// Snapshot all currently managed Tx stream keys. Tx monitoring is
  /// source-scoped: Mock Tx and a HackRF stream may both need ticks.
  pub fn tx_stream_keys(&self) -> Vec<StreamKey> {
    let streams = self.inner.streams.lock().unwrap();
    streams
      .keys()
      .filter(|key| key.mode == StreamMode::Tx)
      .cloned()
      .collect()
  }

  pub fn set_tx_payload(
    &self,
    key: StreamKey,
    center_frequency_hz: u64,
    sample_rate_hz: u32,
    iq_data: Vec<u8>,
  ) {
    self.set_tx_payload_shared(
      key,
      center_frequency_hz,
      sample_rate_hz,
      Arc::new(iq_data),
    );
  }

  pub fn set_tx_payload_shared(
    &self,
    key: StreamKey,
    center_frequency_hz: u64,
    sample_rate_hz: u32,
    iq_data: Arc<Vec<u8>>,
  ) {
    self.inner.tx_payloads.lock().unwrap().insert(
      key,
      TxStreamPayload {
        center_frequency_hz,
        sample_rate_hz,
        iq_data,
      },
    );
  }

  pub fn tx_payload(&self, key: &StreamKey) -> Option<TxStreamPayload> {
    self.inner.tx_payloads.lock().unwrap().get(key).cloned()
  }

  pub fn clear_tx_payload(&self, key: &StreamKey) {
    self.inner.tx_payloads.lock().unwrap().remove(key);
  }

  pub fn update_options(
    &self,
    key: &StreamKey,
    options: StreamOptions,
  ) -> Result<(u64, u64, bool), StreamError> {
    if options.mode() != key.mode {
      return Err(StreamError::InvalidOptions);
    }
    self.validate_capability(key)?;
    let mut streams = self.inner.streams.lock().unwrap();
    let entry = streams.get_mut(key).ok_or(StreamError::MissingStream)?;
    if entry.options == options {
      return Ok((entry.stream_epoch, entry.options_revision, false));
    }
    entry.options = options.clone();
    entry.options_revision += 1;
    entry.stream_epoch = self.next_epoch();
    entry.sequence = 0;
    entry.options_pending = false;
    let epoch = entry.stream_epoch;
    let revision = entry.options_revision;
    let _ = entry.sender.send(StreamEvent::OptionsApplied {
      key: key.clone(),
      stream_epoch: epoch,
      options_revision: revision,
      options,
    });
    Ok((epoch, revision, true))
  }

  /// Record a requested RX configuration and block frame publication until
  /// the owning acquisition path confirms it has applied that configuration.
  pub fn update_options_pending(
    &self,
    key: &StreamKey,
    options: StreamOptions,
  ) -> Result<(u64, u64, bool), StreamError> {
    if options.mode() != key.mode {
      return Err(StreamError::InvalidOptions);
    }
    self.validate_capability(key)?;
    let mut streams = self.inner.streams.lock().unwrap();
    let entry = streams.get_mut(key).ok_or(StreamError::MissingStream)?;
    if entry.options == options {
      entry.options_pending = true;
      return Ok((entry.stream_epoch, entry.options_revision, false));
    }
    entry.options = options;
    entry.options_revision += 1;
    entry.stream_epoch = self.next_epoch();
    entry.sequence = 0;
    entry.options_pending = true;
    Ok((entry.stream_epoch, entry.options_revision, true))
  }

  /// Acknowledge the latest matching configuration after the source has
  /// successfully applied it. Superseded attempts cannot acknowledge newer
  /// options by accident.
  pub fn confirm_options_applied(
    &self,
    key: &StreamKey,
    options: StreamOptions,
  ) -> Result<bool, StreamError> {
    if options.mode() != key.mode {
      return Err(StreamError::InvalidOptions);
    }
    let mut streams = self.inner.streams.lock().unwrap();
    let entry = streams.get_mut(key).ok_or(StreamError::MissingStream)?;
    if entry.options != options {
      return Ok(false);
    }
    entry.options_pending = false;
    let _ = entry.sender.send(StreamEvent::OptionsApplied {
      key: key.clone(),
      stream_epoch: entry.stream_epoch,
      options_revision: entry.options_revision,
      options,
    });
    Ok(true)
  }

  pub fn unsubscribe(
    &self,
    key: &StreamKey,
    subscription_id: u64,
    immediate: bool,
  ) {
    let mut streams = self.inner.streams.lock().unwrap();
    let Some(entry) = streams.get_mut(key) else {
      return;
    };
    if entry.subscribers.remove(&subscription_id).is_none() {
      return;
    }
    entry.close_generation = entry.close_generation.wrapping_add(1);
    if !entry.subscribers.is_empty() {
      return;
    }

    if immediate {
      streams.remove(key);
      return;
    }

    let close_generation = entry.close_generation;
    let delay = self.inner.no_subscriber_grace;
    let weak = Arc::downgrade(&self.inner);
    let key = key.clone();
    log::debug!(
      "stream subscriber {} released {:?}; scheduling close in {:?}",
      subscription_id,
      key,
      delay
    );
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
      handle.spawn(async move {
        tokio::time::sleep(delay).await;
        let Some(inner) = weak.upgrade() else {
          return;
        };
        let mut streams = inner.streams.lock().unwrap();
        let should_remove = streams.get(&key).is_some_and(|entry| {
          entry.subscribers.is_empty()
            && entry.close_generation == close_generation
        });
        if should_remove {
          streams.remove(&key);
        }
      });
    }
  }
}

impl StreamSubscription {
  pub fn subscription_id(&self) -> u64 {
    self.subscription_id
  }

  pub async fn recv(
    &mut self,
  ) -> Result<StreamEvent, broadcast::error::RecvError> {
    loop {
      let event = if let Some(pending) = self.pending_event.take() {
        pending
      } else {
        match self.receiver.recv().await {
          Ok(event) => event,
          Err(broadcast::error::RecvError::Lagged(_))
            if delivery_policy_from_u8(
              self.delivery_policy.load(Ordering::Acquire),
            ) == StreamDeliveryPolicy::Latest =>
          {
            continue
          }
          Err(error) => return Err(error),
        }
      };
      if matches!(&event, StreamEvent::Frame(_)) {
        let requested_next_frame =
          self.next_frame_requested.swap(false, Ordering::AcqRel);
        if self.paused.load(Ordering::Acquire) && !requested_next_frame {
          continue;
        }
      }

      if delivery_policy_from_u8(self.delivery_policy.load(Ordering::Acquire))
        == StreamDeliveryPolicy::Latest
        && matches!(&event, StreamEvent::Frame(_))
      {
        let mut latest = event;
        loop {
          match self.receiver.try_recv() {
            Ok(next @ StreamEvent::Frame(_)) => {
              if !self.paused.load(Ordering::Acquire) {
                latest = next;
              }
            }
            Ok(control) => {
              self.pending_event = Some(control);
              break;
            }
            Err(broadcast::error::TryRecvError::Empty) => break,
            // A latest-only consumer is explicitly allowed to drop stale
            // frames. Keep draining until the next control event.
            Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
            Err(broadcast::error::TryRecvError::Closed) => break,
          }
        }
        return Ok(latest);
      }
      return Ok(event);
    }
  }

  pub fn delivery_policy(&self) -> StreamDeliveryPolicy {
    delivery_policy_from_u8(self.delivery_policy.load(Ordering::Acquire))
  }

  pub fn set_delivery_policy(
    &self,
    delivery_policy: StreamDeliveryPolicy,
  ) -> Result<StreamDeliveryPolicy, StreamError> {
    let manager = self.manager.upgrade().ok_or(StreamError::MissingStream)?;
    let manager = StreamingSourceModeManager { inner: manager };
    manager.set_subscriber_delivery_policy(
      &self.key,
      self.subscription_id,
      delivery_policy,
    )
  }

  pub fn set_paused(&self, paused: bool) -> Result<bool, StreamError> {
    let manager = self.manager.upgrade().ok_or(StreamError::MissingStream)?;
    let manager = StreamingSourceModeManager { inner: manager };
    manager.set_subscriber_paused(&self.key, self.subscription_id, paused)
  }

  pub fn update_options(
    &mut self,
    options: StreamOptions,
  ) -> Result<(), StreamError> {
    let manager = self.manager.upgrade().ok_or(StreamError::MissingStream)?;
    let manager = StreamingSourceModeManager { inner: manager };
    manager.update_options(&self.key, options).map(|_| ())
  }

  pub fn unsubscribe(&self) {
    if !self.active.swap(false, Ordering::AcqRel) {
      return;
    }
    if let Some(inner) = self.manager.upgrade() {
      StreamingSourceModeManager { inner }.unsubscribe(
        &self.key,
        self.subscription_id,
        false,
      );
    }
  }

  pub fn unsubscribe_immediately(&self) {
    if !self.active.swap(false, Ordering::AcqRel) {
      return;
    }
    if let Some(inner) = self.manager.upgrade() {
      StreamingSourceModeManager { inner }.unsubscribe(
        &self.key,
        self.subscription_id,
        true,
      );
    }
  }
}

impl Drop for StreamSubscription {
  fn drop(&mut self) {
    self.unsubscribe();
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::server::stream_contract::{
    stream_control_scope, StreamControlAction, StreamControlScope,
  };

  fn rx_options() -> StreamOptions {
    StreamOptions::Rx(RxStreamOptions {
      center_frequency_hz: 100_000_000,
      sample_rate_hz: 2_400_000,
      fft_size: 1024,
      fft_window: None,
      frame_rate: None,
      gain: None,

      ..Default::default()
    })
  }

  fn tx_options() -> StreamOptions {
    StreamOptions::Tx(TxStreamOptions {
      center_frequency_hz: 100_000_000,
      sample_rate_hz: 2_400_000,
      bandwidth_hz: 2_400_000,
      view_center_hz: None,
      view_sample_rate_hz: None,
      signal: "wifi".to_string(),
      power_dbm: -18.0,
      ifft_size: 1024,
    })
  }

  fn half_duplex_manager() -> StreamingSourceModeManager {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(10));
    manager.register_source(
      "hackrf_one-00000001",
      SourceStreamCapabilities {
        can_receive: true,
        can_transmit: true,
        full_duplex: false,
      },
    );
    manager
  }

  #[test]
  fn half_duplex_tx_subscribe_succeeds_without_rx_stream() {
    let manager = half_duplex_manager();
    let key = StreamKey::new("hackrf_one-00000001", StreamMode::Tx);

    // The frontend releases the Rx stream before requesting a Tx preview;
    // the Tx subscription must therefore be accepted.
    let subscription = manager.subscribe(key.clone(), tx_options()).expect(
      "half-duplex Tx subscribe must succeed when no Rx stream is held",
    );
    assert!(manager.has_stream(&key));
    subscription.unsubscribe();
  }

  #[tokio::test]
  async fn publishes_option_application_errors_to_stream_subscribers() {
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
    let mut subscription =
      manager.subscribe(key.clone(), rx_options()).unwrap();

    manager
      .publish_error(&key, "options_apply", "device rejected options")
      .expect("active stream should accept its error event");

    match subscription
      .recv()
      .await
      .expect("error event should arrive")
    {
      StreamEvent::Error { code, message, .. } => {
        assert_eq!(code, "options_apply");
        assert_eq!(message, "device rejected options");
      }
      event => panic!("expected error event, got {event:?}"),
    }
  }

  #[test]
  fn half_duplex_tx_subscribe_is_rejected_while_rx_stream_is_held() {
    let manager = half_duplex_manager();
    let rx_key = StreamKey::new("hackrf_one-00000001", StreamMode::Rx);
    let tx_key = StreamKey::new("hackrf_one-00000001", StreamMode::Tx);

    let rx_subscription =
      manager.subscribe(rx_key.clone(), rx_options()).unwrap();
    let error = match manager.subscribe(tx_key.clone(), tx_options()) {
      Err(error) => error,
      Ok(_) => {
        panic!("half-duplex Tx subscribe must be rejected while Rx is held")
      }
    };
    assert!(matches!(error, StreamError::Arbitration(_)));

    // Releasing the Rx stream unblocks the Tx subscribe. The removal runs on
    // the grace timer, so this needs a runtime.
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
      rx_subscription.unsubscribe();
      tokio::time::sleep(Duration::from_millis(30)).await;
      manager.subscribe(tx_key.clone(), tx_options()).expect(
        "releasing the half-duplex Rx stream must unblock the Tx subscribe",
      );
    });
    assert!(manager.has_stream(&tx_key));
  }

  #[test]
  fn immediate_unsubscribe_releases_half_duplex_mode() {
    let manager = half_duplex_manager();
    let rx_key = StreamKey::new("hackrf_one-00000001", StreamMode::Rx);
    let tx_key = StreamKey::new("hackrf_one-00000001", StreamMode::Tx);
    let rx_subscription = manager.subscribe(rx_key, rx_options()).unwrap();

    rx_subscription.unsubscribe_immediately();

    assert!(manager.subscribe(tx_key, tx_options()).is_ok());
  }

  #[test]
  fn full_duplex_source_can_hold_rx_and_tx_streams() {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(10));
    manager.register_source(
      "mock-tx",
      SourceStreamCapabilities {
        can_receive: true,
        can_transmit: true,
        full_duplex: true,
      },
    );
    let rx_key = StreamKey::new("mock-tx", StreamMode::Rx);
    let tx_key = StreamKey::new("mock-tx", StreamMode::Tx);

    let _rx = manager.subscribe(rx_key, rx_options()).unwrap();
    manager
      .subscribe(tx_key, tx_options())
      .expect("full-duplex sources may hold both streams simultaneously");
  }

  #[test]
  fn metrics_snapshot_exposes_live_subscriber_delivery_state() {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(10));
    let key = StreamKey::new("mock-apt", StreamMode::Rx);
    let subscription = manager.subscribe(key.clone(), rx_options()).unwrap();

    manager
      .publish_iq_frame(&key, 123, 2_400_000, Arc::new(vec![1, 2, 3]))
      .expect("published frame should be accepted by the active stream");

    let snapshot = manager.metrics_snapshot();
    assert_eq!(snapshot.len(), 1);
    assert_eq!(snapshot[0].key, key);
    assert_eq!(snapshot[0].subscriber_count, 1);
    assert_eq!(snapshot[0].accepted_frames, 1);

    subscription.unsubscribe();
  }

  #[tokio::test]
  async fn monitor_publication_does_not_reenter_tx_monitor_bus() {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(10));
    manager.register_source(
      "mock-tx",
      SourceStreamCapabilities {
        can_receive: false,
        can_transmit: true,
        full_duplex: true,
      },
    );
    let key = StreamKey::new("mock-tx", StreamMode::Tx);
    let mut subscriber = manager.subscribe(key.clone(), tx_options()).unwrap();
    let mut monitor_bus = manager.subscribe_tx_frames();

    manager
      .publish_monitor_iq_frame_with_metadata(
        &key,
        123,
        Some(100_000_000),
        2_400_000,
        Arc::new(vec![1, 2, 3]),
        false,
      )
      .expect("monitor frame should be accepted by the active stream");

    assert!(matches!(
      monitor_bus.try_recv(),
      Err(broadcast::error::TryRecvError::Empty)
    ));
    assert!(matches!(
      subscriber.recv().await,
      Ok(StreamEvent::Frame(frame)) if frame.sequence == 1
    ));

    subscriber.unsubscribe();
  }

  #[tokio::test]
  async fn paused_subscriber_receives_only_its_requested_retune_frame() {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(10));
    let key = StreamKey::new("mock-apt", StreamMode::Rx);
    let mut paused = manager.subscribe(key.clone(), rx_options()).unwrap();
    let mut active = manager.subscribe(key.clone(), rx_options()).unwrap();

    paused.set_paused(true).unwrap();
    assert!(manager.has_subscribers(&key));
    manager
      .request_next_frame(&key, paused.subscription_id())
      .unwrap();
    manager
      .publish_iq_frame(&key, 1, 2_400_000, Arc::new(vec![1]))
      .unwrap();

    assert!(matches!(
      paused.recv().await.unwrap(),
      StreamEvent::Frame(frame) if frame.sequence == 1
    ));
    assert!(matches!(
      active.recv().await.unwrap(),
      StreamEvent::Frame(frame) if frame.sequence == 1
    ));

    manager
      .publish_iq_frame(&key, 2, 2_400_000, Arc::new(vec![2]))
      .unwrap();
    assert!(matches!(
      active.recv().await.unwrap(),
      StreamEvent::Frame(frame) if frame.sequence == 2
    ));
    assert!(
      tokio::time::timeout(Duration::from_millis(10), paused.recv())
        .await
        .is_err(),
      "a paused subscriber must not receive continuous frames"
    );
  }

  #[test]
  fn late_subscriber_cannot_overwrite_device_owned_options() {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(10));
    let key = StreamKey::new("mock-apt", StreamMode::Rx);
    let first = manager.subscribe(key.clone(), rx_options()).unwrap();
    let second_options = StreamOptions::Rx(RxStreamOptions {
      center_frequency_hz: 101_000_000,
      sample_rate_hz: 5_000_000,
      fft_size: 4096,
      fft_window: None,
      frame_rate: None,
      gain: None,

      ..Default::default()
    });

    let second = manager.subscribe(key.clone(), second_options).unwrap();

    assert_eq!(manager.options(&key), Some(rx_options()));
    assert_eq!(manager.metrics(&key).unwrap().options_revision, 1);
    first.unsubscribe();
    second.unsubscribe();
  }

  #[tokio::test]
  async fn latest_subscriber_drains_frames_without_crossing_control_events() {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(10));
    let key = StreamKey::new("mock-apt", StreamMode::Rx);
    let mut subscription = manager
      .subscribe_with_policy(
        key.clone(),
        rx_options(),
        StreamDeliveryPolicy::Latest,
      )
      .unwrap();

    for sequence in 1..=3 {
      manager
        .publish_iq_frame(
          &key,
          sequence as i64,
          2_400_000,
          Arc::new(vec![sequence as u8]),
        )
        .unwrap();
    }

    let latest = subscription.recv().await.unwrap();
    assert!(matches!(latest, StreamEvent::Frame(frame) if frame.sequence == 3));

    manager
      .update_options(
        &key,
        StreamOptions::Rx(RxStreamOptions {
          center_frequency_hz: 101_000_000,
          sample_rate_hz: 2_400_000,
          fft_size: 1024,
          fft_window: None,
          frame_rate: None,
          gain: None,

          ..Default::default()
        }),
      )
      .unwrap();
    manager
      .publish_iq_frame(&key, 4, 2_400_000, Arc::new(vec![4]))
      .unwrap();

    let frame_before_control = subscription.recv().await.unwrap();
    assert!(matches!(
      frame_before_control,
      StreamEvent::OptionsApplied { .. }
    ));
    let frame_after_control = subscription.recv().await.unwrap();
    assert!(
      matches!(frame_after_control, StreamEvent::Frame(frame) if frame.sequence == 1)
    );
  }

  #[tokio::test]
  async fn latest_subscriber_recovers_from_bounded_broadcast_lag() {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(10));
    let key = StreamKey::new("mock-apt", StreamMode::Rx);
    let mut subscription = manager
      .subscribe_with_policy(
        key.clone(),
        rx_options(),
        StreamDeliveryPolicy::Latest,
      )
      .unwrap();

    for sequence in 1..=64 {
      manager
        .publish_iq_frame(
          &key,
          sequence,
          2_400_000,
          Arc::new(vec![sequence as u8]),
        )
        .unwrap();
    }

    let latest = subscription.recv().await.unwrap();
    assert!(
      matches!(latest, StreamEvent::Frame(frame) if frame.sequence == 64)
    );
  }

  #[test]
  fn identical_device_options_are_not_republished() {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(10));
    let key = StreamKey::new("mock-apt", StreamMode::Rx);
    let mut subscription =
      manager.subscribe(key.clone(), rx_options()).unwrap();

    let (_, revision, changed) = manager
      .update_options(&key, rx_options())
      .expect("existing stream options should be accepted");

    assert_eq!(revision, 1);
    assert!(!changed);
    assert!(matches!(
      subscription.receiver.try_recv(),
      Err(broadcast::error::TryRecvError::Empty)
    ));
  }

  #[test]
  fn stream_contract_scopes_rx_pause_and_device_controls() {
    assert_eq!(
      stream_control_scope(StreamMode::Rx, StreamControlAction::Pause),
      StreamControlScope::Subscriber
    );
    assert_eq!(
      stream_control_scope(StreamMode::Rx, StreamControlAction::Settings),
      StreamControlScope::Device
    );
    assert_eq!(
      stream_control_scope(StreamMode::Rx, StreamControlAction::Tune),
      StreamControlScope::Device
    );
  }

  #[test]
  fn stream_contract_scopes_tx_stop_and_settings_to_the_device() {
    assert_eq!(
      stream_control_scope(StreamMode::Tx, StreamControlAction::Stop),
      StreamControlScope::Device
    );
    assert_eq!(
      stream_control_scope(StreamMode::Tx, StreamControlAction::Pause),
      StreamControlScope::Device
    );
    assert_eq!(
      stream_control_scope(StreamMode::Tx, StreamControlAction::Settings),
      StreamControlScope::Device
    );
  }

  #[test]
  fn tx_frame_snapshot_keeps_multiple_sources_independent() {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(10));
    let mock_tx = StreamKey::new("mock-tx", StreamMode::Tx);
    let hackrf = StreamKey::new("hackrf-one", StreamMode::Tx);
    manager.subscribe(mock_tx.clone(), tx_options()).unwrap();
    manager.subscribe(hackrf.clone(), tx_options()).unwrap();

    let mut keys = manager.tx_stream_keys();
    keys.sort_by(|left, right| left.source_id.cmp(&right.source_id));
    assert_eq!(keys, vec![hackrf, mock_tx]);
  }

  #[test]
  fn shared_tx_payload_keeps_the_same_iq_allocation() {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(10));
    let key = StreamKey::new("hackrf-one", StreamMode::Tx);
    let iq = Arc::new(vec![1, 2, 3, 4]);

    manager.set_tx_payload_shared(
      key.clone(),
      100_000_000,
      2_400_000,
      iq.clone(),
    );

    let stored = manager.tx_payload(&key).unwrap();
    assert!(Arc::ptr_eq(&iq, &stored.iq_data));
  }
}
