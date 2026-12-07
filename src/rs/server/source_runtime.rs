//! Concurrent source-runtime ownership and per-source duplex arbitration.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use sha2::{Digest, Sha256};

use super::shared_state::SharedState;
use super::stream_manager::{
  RxStreamOptions, SourceStreamCapabilities, StreamMode,
};
use super::stream_manager::{
  StreamKey, StreamOptions, StreamingSourceModeManager,
};
use super::websocket_server::open_device_for_source_id;
use crate::sdr::processor::SdrProcessor;
use crate::server::types::SdrProcessorSettings;

#[derive(Debug, PartialEq, Eq)]
pub enum SourceRuntimeError {
  UnsupportedMode {
    source_id: String,
    mode: StreamMode,
  },
  ModeConflict {
    source_id: String,
    existing_mode: StreamMode,
    requested_mode: StreamMode,
  },
  Startup(String),
}

impl std::fmt::Display for SourceRuntimeError {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    match self {
      Self::UnsupportedMode { source_id, mode } => {
        write!(formatter, "source {source_id} does not support {mode:?}")
      }
      Self::ModeConflict {
        source_id,
        existing_mode,
        requested_mode,
      } => write!(
        formatter,
        "source {source_id} is already reserved for {existing_mode:?}; cannot reserve {requested_mode:?}"
      ),
      Self::Startup(message) => formatter.write_str(message),
    }
  }
}

impl std::error::Error for SourceRuntimeError {}

/// Stable identity for one logical source/mode stream within an authenticated
/// session. The physical source ID remains separate so half-duplex arbitration
/// can be enforced per device while RX and TX retain distinct stream identities.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct SourceStreamIdentity {
  session_id: String,
  source_id: String,
  mode: StreamMode,
}

impl SourceStreamIdentity {
  pub fn new(
    session_id: impl Into<String>,
    source_id: impl Into<String>,
    mode: StreamMode,
  ) -> Self {
    Self {
      session_id: session_id.into(),
      source_id: source_id.into(),
      mode,
    }
  }

  /// Build the public identity from the authenticated token without exposing
  /// the token itself. The same session token and physical source ID produce
  /// the same identity for the lifetime of that session.
  pub fn from_session_token(
    session_token: &str,
    source_id: &str,
    mode: StreamMode,
  ) -> Self {
    Self::new(
      format!("session-{}", stable_component("session", session_token)),
      format!("source-{}", stable_component("source", source_id)),
      mode,
    )
  }

  pub fn id(&self) -> String {
    format!(
      "{}--{}--{}",
      self.session_id,
      self.source_id,
      match self.mode {
        StreamMode::Rx => "rx",
        StreamMode::Tx => "tx",
      }
    )
  }

  pub fn url_path(&self) -> String {
    format!("/ws/streams/{}", self.id())
  }
}

fn stable_component(namespace: &str, value: &str) -> String {
  let mut hasher = Sha256::new();
  hasher.update(namespace.as_bytes());
  hasher.update([0]);
  hasher.update(value.as_bytes());
  let digest = hasher.finalize();
  digest[..16]
    .iter()
    .map(|byte| format!("{byte:02x}"))
    .collect()
}

#[derive(Default)]
pub struct SourceRuntimeRegistry {
  reservations: HashMap<String, HashSet<StreamMode>>,
}

impl SourceRuntimeRegistry {
  pub fn new() -> Self {
    Self::default()
  }

  pub fn reserve(
    &mut self,
    source_id: impl Into<String>,
    mode: StreamMode,
    capabilities: SourceStreamCapabilities,
  ) -> Result<(), SourceRuntimeError> {
    let source_id = source_id.into();
    let supported = match mode {
      StreamMode::Rx => capabilities.can_receive,
      StreamMode::Tx => capabilities.can_transmit,
    };
    if !supported {
      return Err(SourceRuntimeError::UnsupportedMode { source_id, mode });
    }

    let modes = self.reservations.entry(source_id.clone()).or_default();
    if !capabilities.full_duplex {
      if let Some(&existing_mode) =
        modes.iter().find(|existing_mode| **existing_mode != mode)
      {
        return Err(SourceRuntimeError::ModeConflict {
          source_id,
          existing_mode,
          requested_mode: mode,
        });
      }
    }
    modes.insert(mode);
    Ok(())
  }

  pub fn release(&mut self, source_id: &str, mode: StreamMode) {
    let should_remove =
      self.reservations.get_mut(source_id).is_some_and(|modes| {
        modes.remove(&mode);
        modes.is_empty()
      });
    if should_remove {
      self.reservations.remove(source_id);
    }
  }

  pub fn is_reserved(&self, source_id: &str, mode: StreamMode) -> bool {
    self
      .reservations
      .get(source_id)
      .is_some_and(|modes| modes.contains(&mode))
  }

  pub fn running_source_count(&self) -> usize {
    self.reservations.values().map(HashSet::len).sum()
  }
}

#[derive(Clone)]
struct RuntimeOptionsUpdate {
  revision: u64,
  options: RxStreamOptions,
  requested_at: std::time::Instant,
}

struct RuntimeHandle {
  stop: tokio::sync::watch::Sender<bool>,
  finished: tokio::sync::watch::Receiver<bool>,
  options: tokio::sync::watch::Sender<RuntimeOptionsUpdate>,
}

#[derive(Default)]
struct RuntimeManagerInner {
  registry: SourceRuntimeRegistry,
  handles: HashMap<StreamKey, RuntimeHandle>,
}

/// Owns one independent acquisition task per source/mode stream.
///
/// The legacy active-source processor remains responsible for the existing
/// control-plane path. This manager is the concurrent path: every entry owns
/// its own processor and can publish to its own `(source_id, mode)` stream.
#[derive(Clone, Default)]
pub struct SourceRuntimeManager {
  inner: Arc<Mutex<RuntimeManagerInner>>,
  startup_locks: Arc<Mutex<HashMap<StreamKey, Arc<tokio::sync::Mutex<()>>>>>,
}

impl SourceRuntimeManager {
  pub fn new() -> Self {
    Self {
      inner: Arc::new(Mutex::new(RuntimeManagerInner {
        registry: SourceRuntimeRegistry::new(),
        handles: HashMap::new(),
      })),
      startup_locks: Arc::new(Mutex::new(HashMap::new())),
    }
  }

  pub async fn start(
    &self,
    key: StreamKey,
    capabilities: SourceStreamCapabilities,
    mut processor: SdrProcessor,
    options: StreamOptions,
    stream_manager: StreamingSourceModeManager,
  ) -> Result<(), SourceRuntimeError> {
    if key.mode != StreamMode::Rx {
      return Err(SourceRuntimeError::UnsupportedMode {
        source_id: key.source_id,
        mode: key.mode,
      });
    }

    // Opening a USB device is not idempotent on all backends. Serialize only
    // starts for the same physical source/mode; different sources continue
    // to initialize concurrently.
    let startup_lock = self.startup_lock(&key);
    let _startup_guard = startup_lock.lock().await;

    {
      let mut inner = self
        .inner
        .lock()
        .expect("source runtime registry lock poisoned");
      if inner.handles.contains_key(&key) {
        return Ok(());
      }
      inner
        .registry
        .reserve(key.source_id.clone(), key.mode, capabilities)?;
    }

    let initial_options = match options {
      StreamOptions::Rx(options) => options,
      StreamOptions::Tx(_) => {
        self.release_reservation(&key);
        return Err(SourceRuntimeError::UnsupportedMode {
          source_id: key.source_id,
          mode: StreamMode::Tx,
        });
      }
    };
    let initial_options_for_runtime = initial_options.clone();
    let initialized = tokio::task::spawn_blocking(move || {
      let configure_before_reader = processor.device_type() == "RTL-SDR";
      let apply_initial_options = |processor: &mut SdrProcessor| {
        apply_rx_options(processor, &initial_options)
          .map_err(|error| SourceRuntimeError::Startup(error.to_string()))
      };
      if configure_before_reader {
        // Apply tuner controls before USB acquisition can queue samples
        // that the initial settings would immediately discard.
        apply_initial_options(&mut processor)?;
      }
      processor
        .initialize()
        .map_err(|error| SourceRuntimeError::Startup(error.to_string()))?;
      if !configure_before_reader {
        apply_initial_options(&mut processor)?;
      }
      Ok::<_, SourceRuntimeError>(Arc::new(Mutex::new(processor)))
    })
    .await
    .map_err(|error| SourceRuntimeError::Startup(error.to_string()))?;
    let processor = match initialized {
      Ok(processor) => processor,
      Err(error) => {
        self.release_reservation(&key);
        return Err(error);
      }
    };

    let (stop, stop_rx) = tokio::sync::watch::channel(false);
    let (finished_tx, finished_rx) = tokio::sync::watch::channel(false);
    let (options, options_rx) =
      tokio::sync::watch::channel(RuntimeOptionsUpdate {
        revision: 0,
        options: initial_options_for_runtime.clone(),
        requested_at: std::time::Instant::now(),
      });
    {
      let mut inner = self
        .inner
        .lock()
        .expect("source runtime registry lock poisoned");
      if inner.handles.contains_key(&key) {
        self.release_reservation_locked(&mut inner, &key);
        return Ok(());
      }
      inner
        .handles
        .insert(key.clone(), RuntimeHandle {
          stop,
          finished: finished_rx,
          options,
        });
    }

    // Register the runtime before confirming startup settings so concurrent
    // option writes can update its watch channel instead of being lost while
    // the source is opening.
    let mut applied_options_for_runtime = initial_options_for_runtime.clone();
    if let Some(StreamOptions::Rx(current_options)) =
      stream_manager.options(&key)
    {
      if current_options != applied_options_for_runtime {
        let processor_for_apply = Arc::clone(&processor);
        let options_for_apply = current_options.clone();
        let apply_result = tokio::task::spawn_blocking(move || {
          let mut processor = processor_for_apply.lock().map_err(|_| {
            anyhow::anyhow!("source processor lock was poisoned")
          })?;
          apply_rx_options(&mut processor, &options_for_apply)
        })
        .await;
        match apply_result {
          Ok(Ok(())) => applied_options_for_runtime = current_options,
          Ok(Err(error)) => {
            self
              .inner
              .lock()
              .expect("source runtime registry lock poisoned")
              .handles
              .remove(&key);
            self.release_reservation(&key);
            return Err(SourceRuntimeError::Startup(error.to_string()));
          }
          Err(error) => {
            self
              .inner
              .lock()
              .expect("source runtime registry lock poisoned")
              .handles
              .remove(&key);
            self.release_reservation(&key);
            return Err(SourceRuntimeError::Startup(error.to_string()));
          }
        }
      }
    }

    if let Err(error) = stream_manager.confirm_options_applied(
      &key,
      StreamOptions::Rx(applied_options_for_runtime.clone()),
    ) {
      self
        .inner
        .lock()
        .expect("source runtime registry lock poisoned")
        .handles
        .remove(&key);
      self.release_reservation(&key);
      return Err(SourceRuntimeError::Startup(error.to_string()));
    }

    let inner = Arc::clone(&self.inner);
    tokio::spawn(run_runtime(
      key,
      processor,
      stream_manager,
      stop_rx,
      finished_tx,
      options_rx,
      applied_options_for_runtime,
      inner,
    ));
    Ok(())
  }

  pub fn update_rx_options(
    &self,
    key: &StreamKey,
    options: RxStreamOptions,
  ) -> Result<(), SourceRuntimeError> {
    let inner = self
      .inner
      .lock()
      .expect("source runtime registry lock poisoned");
    let Some(handle) = inner.handles.get(key) else {
      return Err(SourceRuntimeError::Startup(format!(
        "source runtime {} is not running",
        key.source_id
      )));
    };
    let mut update = handle.options.borrow().clone();
    update.revision = update.revision.wrapping_add(1);
    update.options = options;
    update.requested_at = std::time::Instant::now();
    handle.options.send(update).map_err(|_| {
      SourceRuntimeError::Startup(format!(
        "source runtime {} is stopping",
        key.source_id
      ))
    })
  }

  pub fn is_running(&self, key: &StreamKey) -> bool {
    self
      .inner
      .lock()
      .expect("source runtime registry lock poisoned")
      .handles
      .contains_key(key)
  }

  /// Promote subscribed RX streams away from the legacy active-source
  /// processor. A subscription may have been opened while its source was the
  /// active source; once another source takes that processor, the subscriber
  /// still needs a source-owned runtime to keep receiving frames.
  pub async fn ensure_inactive_rx_runtimes(
    &self,
    active_source_id: &str,
    shared: Arc<SharedState>,
    stream_manager: StreamingSourceModeManager,
  ) {
    for key in stream_manager.rx_stream_keys_with_subscribers() {
      self.wait_if_stopping(&key).await;
      if key.source_id == active_source_id || self.is_running(&key) {
        continue;
      }
      let Some(capabilities) = stream_manager.capabilities(&key.source_id)
      else {
        continue;
      };
      let Some(options) = stream_manager.options(&key) else {
        continue;
      };
      let source_id = key.source_id.clone();
      let shared_for_open = Arc::clone(&shared);
      let processor = match tokio::task::spawn_blocking(move || {
        let device = open_device_for_source_id(&shared_for_open, &source_id)
          .map_err(|error| SourceRuntimeError::Startup(error.to_string()))?;
        SdrProcessor::with_device(device)
          .map_err(|error| SourceRuntimeError::Startup(error.to_string()))
      })
      .await
      {
        Ok(Ok(processor)) => processor,
        Ok(Err(error)) => {
          log::warn!(
            "Failed to promote inactive source runtime {}: {}",
            key.source_id,
            error
          );
          continue;
        }
        Err(error) => {
          log::warn!(
            "Inactive source runtime promotion task failed for {}: {}",
            key.source_id,
            error
          );
          continue;
        }
      };
      if let Err(error) = self
        .start(
          key.clone(),
          capabilities,
          processor,
          options,
          stream_manager.clone(),
        )
        .await
      {
        log::warn!(
          "Failed to start promoted source runtime {}: {}",
          key.source_id,
          error
        );
      }
    }
  }

  /// Stop the source-owned RX runtime before its source resumes ownership of
  /// the legacy control processor. The stream entry and subscribers remain in
  /// place, so the active acquisition loop can publish into the same stream.
  pub fn stop(&self, key: &StreamKey) {
    let inner = self
      .inner
      .lock()
      .expect("source runtime registry lock poisoned");
    if let Some(handle) = inner.handles.get(key) {
      let _ = handle.stop.send(true);
    }
  }

  /// Stop a source-owned reader and wait until its processor has been dropped.
  /// The active-source processor must not take the same USB device while this
  /// runtime is still inside a blocking read.
  pub async fn stop_and_wait(&self, key: &StreamKey) {
    let startup_lock = self.startup_lock(key);
    let _startup_guard = startup_lock.lock().await;
    let Some(mut finished) = ({
      let inner = self
        .inner
        .lock()
        .expect("source runtime registry lock poisoned");
      inner.handles.get(key).map(|handle| {
        let _ = handle.stop.send(true);
        handle.finished.clone()
      })
    }) else {
      return;
    };
    while !*finished.borrow() {
      if finished.changed().await.is_err() {
        break;
      }
    }
  }

  /// If another transition has already signaled a runtime to stop, wait before
  /// opening a replacement processor for the same physical device.
  pub async fn wait_if_stopping(&self, key: &StreamKey) {
    let Some(mut finished) = ({
      let inner = self
        .inner
        .lock()
        .expect("source runtime registry lock poisoned");
      inner.handles.get(key).and_then(|handle| {
        (*handle.stop.subscribe().borrow()).then(|| handle.finished.clone())
      })
    }) else {
      return;
    };
    while !*finished.borrow() {
      if finished.changed().await.is_err() {
        break;
      }
    }
  }

  fn startup_lock(
    &self,
    key: &StreamKey,
  ) -> Arc<tokio::sync::Mutex<()>> {
    let mut locks = self
      .startup_locks
      .lock()
      .expect("source runtime startup lock poisoned");
    locks
      .entry(key.clone())
      .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
      .clone()
  }

  pub fn running_source_count(&self) -> usize {
    self
      .inner
      .lock()
      .expect("source runtime registry lock poisoned")
      .registry
      .running_source_count()
  }

  pub fn stop_all(&self) {
    let inner = self
      .inner
      .lock()
      .expect("source runtime registry lock poisoned");
    for handle in inner.handles.values() {
      let _ = handle.stop.send(true);
    }
  }

  fn release_reservation(&self, key: &StreamKey) {
    let mut inner = self
      .inner
      .lock()
      .expect("source runtime registry lock poisoned");
    self.release_reservation_locked(&mut inner, key);
  }

  fn release_reservation_locked(
    &self,
    inner: &mut RuntimeManagerInner,
    key: &StreamKey,
  ) {
    inner.registry.release(&key.source_id, key.mode);
  }
}

fn apply_rx_options(
  processor: &mut SdrProcessor,
  options: &RxStreamOptions,
) -> anyhow::Result<()> {
  let center_frequency_hz = u32::try_from(options.center_frequency_hz)
    .map_err(|_| anyhow::anyhow!("center frequency exceeds u32"))?;
  processor.apply_settings(rx_processor_settings(options))?;
  processor.set_center_frequency(center_frequency_hz)?;
  Ok(())
}

pub(crate) fn rx_settings_delta(
  current: &RxStreamOptions,
  next: &RxStreamOptions,
) -> SdrProcessorSettings {
  SdrProcessorSettings {
    sample_rate: (current.sample_rate_hz != next.sample_rate_hz)
      .then_some(next.sample_rate_hz),
    fft_size: (current.fft_size != next.fft_size).then_some(next.fft_size),
    fft_window: (current.fft_window != next.fft_window)
      .then(|| next.fft_window.clone())
      .flatten(),
    frame_rate: (current.frame_rate != next.frame_rate)
      .then_some(next.frame_rate)
      .flatten(),
    max_frame_rate: (current.max_frame_rate != next.max_frame_rate)
      .then_some(next.max_frame_rate)
      .flatten(),
    gain: (current.gain != next.gain).then_some(next.gain).flatten(),
    hackrf_lna_gain: (current.hackrf_lna_gain != next.hackrf_lna_gain)
      .then_some(next.hackrf_lna_gain)
      .flatten(),
    hackrf_vga_gain: (current.hackrf_vga_gain != next.hackrf_vga_gain)
      .then_some(next.hackrf_vga_gain)
      .flatten(),
    hackrf_amp_enable: (current.hackrf_amp_enable != next.hackrf_amp_enable)
      .then_some(next.hackrf_amp_enable)
      .flatten(),
    ppm: (current.ppm != next.ppm).then_some(next.ppm).flatten(),
    app_ppm: (current.app_ppm != next.app_ppm)
      .then_some(next.app_ppm)
      .flatten(),
    use_app_ppm_correction: (current.use_app_ppm_correction
      != next.use_app_ppm_correction)
      .then_some(next.use_app_ppm_correction)
      .flatten(),
    tuner_agc: (current.tuner_agc != next.tuner_agc)
      .then_some(next.tuner_agc)
      .flatten(),
    rtl_agc: (current.rtl_agc != next.rtl_agc)
      .then_some(next.rtl_agc)
      .flatten(),
    offset_tuning: (current.offset_tuning != next.offset_tuning)
      .then_some(next.offset_tuning)
      .flatten(),
    direct_sampling: (current.direct_sampling != next.direct_sampling)
      .then_some(next.direct_sampling)
      .flatten(),
    tuner_bandwidth: (current.tuner_bandwidth != next.tuner_bandwidth)
      .then_some(next.tuner_bandwidth)
      .flatten(),
    ..Default::default()
  }
}

pub(crate) fn rx_processor_settings(
  options: &RxStreamOptions,
) -> SdrProcessorSettings {
  SdrProcessorSettings {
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
  }
}

fn has_rx_settings_delta(settings: &SdrProcessorSettings) -> bool {
  settings.sample_rate.is_some()
    || settings.fft_size.is_some()
    || settings.fft_window.is_some()
    || settings.frame_rate.is_some()
    || settings.max_frame_rate.is_some()
    || settings.gain.is_some()
    || settings.hackrf_lna_gain.is_some()
    || settings.hackrf_vga_gain.is_some()
    || settings.hackrf_amp_enable.is_some()
    || settings.ppm.is_some()
    || settings.app_ppm.is_some()
    || settings.use_app_ppm_correction.is_some()
    || settings.tuner_agc.is_some()
    || settings.rtl_agc.is_some()
    || settings.offset_tuning.is_some()
    || settings.direct_sampling.is_some()
    || settings.tuner_bandwidth.is_some()
}

pub(crate) fn apply_rx_options_live(
  processor: &mut SdrProcessor,
  current: Option<&RxStreamOptions>,
  next: &RxStreamOptions,
  requested_at: std::time::Instant,
) -> anyhow::Result<Option<std::time::Instant>> {
  let center_frequency_hz = u32::try_from(next.center_frequency_hz)
    .map_err(|_| anyhow::anyhow!("center frequency exceeds u32"))?;
  let settings = current
    .map(|current| rx_settings_delta(current, next))
    .unwrap_or_else(|| rx_processor_settings(next));
  if has_rx_settings_delta(&settings) {
    processor.apply_settings(settings)?;
  }
  if center_frequency_hz != processor.get_center_frequency() {
    let metrics = crate::performance::pipeline_metrics();
    metrics.record_latency(
      crate::performance::Stage::CommandToRetune,
      requested_at.elapsed(),
    );
    processor.set_center_frequency_live(center_frequency_hz)?;
    return Ok(Some(std::time::Instant::now()));
  }
  Ok(None)
}

async fn apply_runtime_options_update(
  key: &StreamKey,
  processor: &Arc<Mutex<SdrProcessor>>,
  stream_manager: &StreamingSourceModeManager,
  update: RuntimeOptionsUpdate,
  last_seen_revision: &mut u64,
  applied_options: &mut RxStreamOptions,
  pending_retune_started_at: &mut Option<std::time::Instant>,
) {
  if update.revision > last_seen_revision.saturating_add(1) {
    crate::performance::pipeline_metrics().increment(
      crate::performance::CounterKind::SupersededRuntimeOptions,
      update.revision - *last_seen_revision - 1,
    );
  }
  *last_seen_revision = update.revision;

  let processor = Arc::clone(processor);
  let current = applied_options.clone();
  let next = update.options.clone();
  let requested_at = update.requested_at;
  let apply_result = tokio::task::spawn_blocking(move || {
    let mut processor = processor
      .lock()
      .map_err(|_| anyhow::anyhow!("source processor lock was poisoned"))?;
    apply_rx_options_live(&mut processor, Some(&current), &next, requested_at)
  })
  .await;

  match apply_result {
    Ok(Ok(retune_started_at)) => {
      let applied_options_for_ack = update.options.clone();
      *applied_options = update.options;
      if let Err(error) = stream_manager.confirm_options_applied(
        key,
        StreamOptions::Rx(applied_options_for_ack),
      ) {
        let _ =
          stream_manager.publish_error(key, "options_apply", error.to_string());
      }
      if retune_started_at.is_some() {
        *pending_retune_started_at = retune_started_at;
      }
    }
    Ok(Err(error)) => {
      let _ =
        stream_manager.publish_error(key, "options_apply", error.to_string());
    }
    Err(error) => {
      let _ = stream_manager.publish_error(
        key,
        "options_apply",
        format!("source processor became unavailable: {error}"),
      );
    }
  }
}

async fn run_runtime(
  key: StreamKey,
  processor: Arc<Mutex<SdrProcessor>>,
  stream_manager: StreamingSourceModeManager,
  mut stop_rx: tokio::sync::watch::Receiver<bool>,
  finished_tx: tokio::sync::watch::Sender<bool>,
  mut options_rx: tokio::sync::watch::Receiver<RuntimeOptionsUpdate>,
  mut applied_options: RxStreamOptions,
  inner: Arc<Mutex<RuntimeManagerInner>>,
) {
  let mut consecutive_read_errors = 0u32;
  let mut last_seen_revision = 0u64;
  let mut pending_retune_started_at = None;
  let frame_interval = Duration::from_secs_f64(
    1.0
      / processor
        .lock()
        .map(|p| p.display_frame_rate)
        .unwrap_or(30)
        .max(1) as f64,
  );
  let mut frame_tick = tokio::time::interval(frame_interval);
  frame_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
  // Tokio's first tick is immediate: low requested frame rates must not
  // delay the initial frame. Subsequent ticks follow the applied cadence.
  loop {
    // Pace from the applied processor rate, including its device/FFT limits.
    // Reads have completed before this lock; no device I/O runs under it here.
    let interval = Duration::from_secs_f64(
      1.0
        / processor
          .lock()
          .map(|p| p.display_frame_rate)
          .unwrap_or(30)
          .max(1) as f64,
    );
    if frame_tick.period() != interval {
      frame_tick = tokio::time::interval_at(
        tokio::time::Instant::now() + interval,
        interval,
      );
      frame_tick
        .set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    }
    tokio::select! {
      changed = stop_rx.changed() => {
        if changed.is_err() || *stop_rx.borrow() { break; }
      }
      changed = options_rx.changed() => {
        if changed.is_err() { break; }
        let update = options_rx.borrow_and_update().clone();
        apply_runtime_options_update(
          &key,
          &processor,
          &stream_manager,
          update,
          &mut last_seen_revision,
          &mut applied_options,
          &mut pending_retune_started_at,
        ).await;
        if pending_retune_started_at.is_some() {
          // A live retune is the user's request for a new view. Do not make
          // the complete replacement FFT wait for the next display cadence;
          // the frontend keeps the previous complete plot visible until this
          // frame arrives, so an immediate read removes latency without
          // exposing a partially covered or blank spectrum.
          frame_tick.reset_immediately();
        }
      }
      _ = frame_tick.tick() => {
        // The timer can win a fair select while the watch channel is also
        // ready. Consume its latest value here so every acquisition observes
        // the newest pending hardware options.
        if matches!(options_rx.has_changed(), Ok(true)) {
          let update = options_rx.borrow_and_update().clone();
          apply_runtime_options_update(
            &key,
            &processor,
            &stream_manager,
            update,
            &mut last_seen_revision,
            &mut applied_options,
            &mut pending_retune_started_at,
          ).await;
          // A newer request may arrive during the blocking hardware write.
          // Let the next fair select consume it before starting a read.
          if matches!(options_rx.has_changed(), Ok(true)) {
            continue;
          }
        }
        if !stream_manager.has_subscribers(&key) || stream_manager.all_subscribers_paused(&key) {
          continue;
        }
        let processor = Arc::clone(&processor);
        let restart_reader = consecutive_read_errors == 1;
        let frame = tokio::task::spawn_blocking(move || {
          let mut processor = processor.lock().map_err(|_| {
            anyhow::anyhow!("source processor lock was poisoned")
          })?;
          if restart_reader && processor.device_type() == "RTL-SDR" {
            processor.initialize()?;
          }
          processor.read_iq_frame_with_noise(false)?;
          Ok::<_, anyhow::Error>((
            processor.displayed_center_frequency(),
            processor.get_sample_rate(),
            Arc::new(processor.frame.last_frame_raw_iq.clone()),
            (!processor.frame.last_frame_demod_iq.is_empty()).then(|| {
              Arc::new(processor.frame.last_frame_demod_iq.clone())
            }),
            (!processor.frame.last_frame_demod_iq.is_empty())
              .then(|| processor.frame.last_frame_iq_encoding.clone()),
            (!processor.frame.last_frame_spectrum_iq.is_empty()).then(|| {
              Arc::new(processor.frame.last_frame_spectrum_iq.clone())
            }),
            processor.frame.last_frame_spectrum_ppm_correction,
          ))
        }).await.map_err(anyhow::Error::from).and_then(|result| result);
        let (
          center_frequency,
          sample_rate,
          iq_data,
          demod_iq_data,
          iq_sample_encoding,
          spectrum_iq_data,
          spectrum_ppm_correction,
        ) = match frame {
          Ok(frame) => {
            consecutive_read_errors = 0;
            frame
          }
          Err(error) => {
            consecutive_read_errors = consecutive_read_errors.saturating_add(1);
            if consecutive_read_errors == 2 {
              let _ = stream_manager.publish_error(&key, "rx_read", error.to_string());
            }
            continue;
          }
        };
        {
          let published = stream_manager.publish_iq_frame_with_sample_encoding(
            &key,
            jiff::Timestamp::now().as_millisecond(),
            Some(center_frequency.into()),
            sample_rate,
            iq_data,
            spectrum_iq_data,
            spectrum_ppm_correction,
            demod_iq_data,
            iq_sample_encoding,
            false,
          ).is_ok();
          if published {
            if let Some(retune_started_at) = pending_retune_started_at.take() {
              crate::performance::pipeline_metrics().record_latency(
                crate::performance::Stage::RetuneToFirstFrame,
                retune_started_at.elapsed(),
              );
            }
          }
        }
      }
    }
  }

  drop(processor);
  {
    let mut inner = inner.lock().expect("source runtime registry lock poisoned");
    inner.handles.remove(&key);
    inner.registry.release(&key.source_id, key.mode);
  }
  let _ = finished_tx.send(true);
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::sdr::processor::SdrProcessor;
  use crate::server::stream_manager::{
    RxStreamOptions, SourceStreamCapabilities, StreamEvent, StreamFrame,
    StreamKey, StreamMode, StreamOptions, StreamSubscription,
    StreamingSourceModeManager,
  };
  use std::time::Duration;

  #[test]
  fn initial_rx_settings_preserve_app_ppm_mode_and_calibration() {
    let options = RxStreamOptions {
      center_frequency_hz: 1_618_000,
      sample_rate_hz: 3_200_000,
      fft_size: 4096,
      ppm: Some(0),
      app_ppm: Some(-7),
      use_app_ppm_correction: Some(true),
      ..Default::default()
    };

    let settings = rx_processor_settings(&options);

    assert_eq!(settings.ppm, Some(0));
    assert_eq!(settings.app_ppm, Some(-7));
    assert_eq!(settings.use_app_ppm_correction, Some(true));
  }

  #[test]
  fn startup_rx_options_apply_app_ppm_to_the_processor() {
    let mut processor = SdrProcessor::new_mock_apt().expect("mock processor");
    let options = RxStreamOptions {
      center_frequency_hz: 1_618_000,
      sample_rate_hz: 3_200_000,
      fft_size: 4096,
      ppm: Some(0),
      app_ppm: Some(-7),
      use_app_ppm_correction: Some(true),
      ..Default::default()
    };

    apply_rx_options(&mut processor, &options)
      .expect("startup options should apply");

    assert_eq!(processor.current_ppm, 0);
    assert_eq!(processor.current_app_ppm, -7);
    assert!(processor.use_app_ppm_correction);
  }

  async fn receive_frame(subscription: &mut StreamSubscription) -> StreamFrame {
    loop {
      match subscription
        .recv()
        .await
        .expect("stream should remain open")
      {
        StreamEvent::Frame(frame) => return frame,
        StreamEvent::Opened { .. }
        | StreamEvent::OptionsApplied { .. }
        | StreamEvent::State { .. } => {}
        StreamEvent::Error { code, message, .. } => {
          panic!("unexpected stream error {code}: {message}")
        }
      }
    }
  }

  #[tokio::test]
  async fn runtime_honors_frame_rate_and_unanimous_pause() {
    let manager = StreamingSourceModeManager::new(Duration::from_millis(20));
    let runtimes = SourceRuntimeManager::new();
    let key = StreamKey::new("mock-apt-paced", StreamMode::Rx);
    let capabilities = SourceStreamCapabilities {
      can_receive: true,
      can_transmit: false,
      full_duplex: false,
    };
    manager.register_source(key.source_id.clone(), capabilities);
    let options = StreamOptions::Rx(RxStreamOptions {
      center_frequency_hz: 137_100_000,
      sample_rate_hz: 3_200_000,
      fft_size: 1024,
      fft_window: None,
      frame_rate: Some(5),
      gain: None,
      ..RxStreamOptions::default()
    });
    let mut subscription =
      manager.subscribe(key.clone(), options.clone()).unwrap();
    runtimes
      .start(
        key.clone(),
        capabilities,
        SdrProcessor::new_mock_apt().unwrap(),
        options,
        manager.clone(),
      )
      .await
      .unwrap();
    receive_frame(&mut subscription).await;
    assert!(tokio::time::timeout(
      Duration::from_millis(70),
      receive_frame(&mut subscription)
    )
    .await
    .is_err());
    manager
      .set_subscriber_paused(&key, subscription.subscription_id(), true)
      .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let before = manager.metrics(&key).unwrap().accepted_frames;
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(manager.metrics(&key).unwrap().accepted_frames, before);
    manager
      .request_next_frame(&key, subscription.subscription_id())
      .unwrap();
    tokio::time::timeout(
      Duration::from_secs(1),
      receive_frame(&mut subscription),
    )
    .await
    .expect("paused one-shot must wake acquisition");
    assert_eq!(manager.metrics(&key).unwrap().accepted_frames, before + 1);
    runtimes.stop_all();
  }

  #[test]
  fn allows_independent_sources_to_run_at_the_same_time() {
    let mut registry = SourceRuntimeRegistry::new();

    registry
      .reserve(
        "rtl-sdr-serial-a",
        StreamMode::Rx,
        SourceStreamCapabilities {
          can_receive: true,
          can_transmit: false,
          full_duplex: false,
        },
      )
      .expect("RTL-SDR RX should be reservable");
    registry
      .reserve(
        "hackrf_one-serial-b",
        StreamMode::Tx,
        SourceStreamCapabilities {
          can_receive: true,
          can_transmit: true,
          full_duplex: false,
        },
      )
      .expect("HackRF TX should be reservable independently");

    assert_eq!(registry.running_source_count(), 2);
    assert!(registry.is_reserved("rtl-sdr-serial-a", StreamMode::Rx));
    assert!(registry.is_reserved("hackrf_one-serial-b", StreamMode::Tx));
  }

  #[test]
  fn rejects_opposite_modes_only_for_the_same_half_duplex_source() {
    let mut registry = SourceRuntimeRegistry::new();
    let half_duplex = SourceStreamCapabilities {
      can_receive: true,
      can_transmit: true,
      full_duplex: false,
    };

    registry
      .reserve("hackrf_one-serial-a", StreamMode::Rx, half_duplex)
      .expect("RX should be reservable first");
    let error = registry
      .reserve("hackrf_one-serial-a", StreamMode::Tx, half_duplex)
      .expect_err("half-duplex RX/TX must not overlap");
    assert!(matches!(error, SourceRuntimeError::ModeConflict { .. }));

    registry
      .reserve("hackrf_one-serial-b", StreamMode::Tx, half_duplex)
      .expect("another half-duplex device may run TX");
  }

  #[test]
  fn permits_rx_and_tx_on_one_full_duplex_source() {
    let mut registry = SourceRuntimeRegistry::new();
    let full_duplex = SourceStreamCapabilities {
      can_receive: true,
      can_transmit: true,
      full_duplex: true,
    };

    registry
      .reserve("duplex-source", StreamMode::Rx, full_duplex)
      .expect("full-duplex RX should be reservable");
    registry
      .reserve("duplex-source", StreamMode::Tx, full_duplex)
      .expect("full-duplex TX should be reservable alongside RX");

    assert_eq!(registry.running_source_count(), 2);
  }

  #[test]
  fn stream_identity_is_stable_per_session_source_and_mode() {
    let rx = SourceStreamIdentity::new(
      "session-a",
      "hackrf_one-serial-a",
      StreamMode::Rx,
    );
    let same_rx = SourceStreamIdentity::new(
      "session-a",
      "hackrf_one-serial-a",
      StreamMode::Rx,
    );
    let tx = SourceStreamIdentity::new(
      "session-a",
      "hackrf_one-serial-a",
      StreamMode::Tx,
    );
    let other_session = SourceStreamIdentity::new(
      "session-b",
      "hackrf_one-serial-a",
      StreamMode::Rx,
    );

    assert_eq!(rx, same_rx);
    assert_ne!(rx, tx);
    assert_ne!(rx, other_session);
    assert_eq!(rx.id(), "session-a--hackrf_one-serial-a--rx");
    assert_eq!(
      tx.url_path(),
      "/ws/streams/session-a--hackrf_one-serial-a--tx"
    );
  }

  #[test]
  fn session_token_derivation_is_stable_opaque_and_mode_specific() {
    let rx = SourceStreamIdentity::from_session_token(
      "2d3f7ad7-4c3f-4b4d-9b0c-7e0d8c0be4a1",
      "hackrf_one-serial-a",
      StreamMode::Rx,
    );
    let same_rx = SourceStreamIdentity::from_session_token(
      "2d3f7ad7-4c3f-4b4d-9b0c-7e0d8c0be4a1",
      "hackrf_one-serial-a",
      StreamMode::Rx,
    );
    let tx = SourceStreamIdentity::from_session_token(
      "2d3f7ad7-4c3f-4b4d-9b0c-7e0d8c0be4a1",
      "hackrf_one-serial-a",
      StreamMode::Tx,
    );

    assert_eq!(rx, same_rx);
    assert_ne!(rx, tx);
    assert!(!rx.id().contains("2d3f7ad7-4c3f-4b4d-9b0c-7e0d8c0be4a1"));
    assert!(rx.id().chars().all(|character| {
      character.is_ascii_alphanumeric() || matches!(character, '-' | '_')
    }));
  }

  #[tokio::test]
  async fn publishes_frames_from_two_source_instances_concurrently() {
    let stream_manager =
      StreamingSourceModeManager::new(Duration::from_millis(20));
    let runtime_manager = SourceRuntimeManager::new();
    let capabilities = SourceStreamCapabilities {
      can_receive: true,
      can_transmit: false,
      full_duplex: false,
    };
    let options = |center_frequency_hz| {
      StreamOptions::Rx(RxStreamOptions {
        center_frequency_hz,
        sample_rate_hz: 3_200_000,
        fft_size: 1024,
        fft_window: None,
        frame_rate: Some(20),
        gain: None,

        ..Default::default()
      })
    };
    let key_a = StreamKey::new("rtl-sdr-a", StreamMode::Rx);
    let key_b = StreamKey::new("rtl-sdr-b", StreamMode::Rx);
    stream_manager.register_source(key_a.source_id.clone(), capabilities);
    stream_manager.register_source(key_b.source_id.clone(), capabilities);
    let mut subscription_a = stream_manager
      .subscribe(key_a.clone(), options(137_100_000))
      .expect("source A subscription should open");
    let mut subscription_b = stream_manager
      .subscribe(key_b.clone(), options(144_800_000))
      .expect("source B subscription should open");

    runtime_manager
      .start(
        key_a.clone(),
        capabilities,
        SdrProcessor::new_mock_apt().expect("source A processor"),
        options(137_100_000),
        stream_manager.clone(),
      )
      .await
      .expect("source A runtime should start");
    runtime_manager
      .start(
        key_b.clone(),
        capabilities,
        SdrProcessor::new_mock_apt().expect("source B processor"),
        options(144_800_000),
        stream_manager.clone(),
      )
      .await
      .expect("source B runtime should start");

    let frame_a = tokio::time::timeout(
      Duration::from_secs(2),
      receive_frame(&mut subscription_a),
    )
    .await
    .expect("source A should publish a frame");
    let frame_b = tokio::time::timeout(
      Duration::from_secs(2),
      receive_frame(&mut subscription_b),
    )
    .await
    .expect("source B should publish a frame");

    assert_eq!(frame_a.key, key_a);
    assert_eq!(frame_b.key, key_b);
    assert_eq!(runtime_manager.running_source_count(), 2);
    runtime_manager.stop_all();
  }

  #[tokio::test]
  async fn applies_the_initial_rx_center_and_sample_rate_before_publishing() {
    let stream_manager =
      StreamingSourceModeManager::new(Duration::from_millis(20));
    let runtime_manager = SourceRuntimeManager::new();
    let capabilities = SourceStreamCapabilities {
      can_receive: true,
      can_transmit: false,
      full_duplex: false,
    };
    let key = StreamKey::new("rtl-sdr-channel-a", StreamMode::Rx);
    let center_frequency_hz = 1_618_000;
    let options = StreamOptions::Rx(RxStreamOptions {
      center_frequency_hz,
      sample_rate_hz: 3_200_000,
      fft_size: 1024,
      fft_window: Some("Rectangular".to_string()),
      frame_rate: Some(30),
      gain: Some(46.9),
      ..Default::default()
    });
    stream_manager.register_source(key.source_id.clone(), capabilities);
    let mut subscription = stream_manager
      .subscribe(key.clone(), options.clone())
      .expect("RTL-SDR RX subscription should open");

    runtime_manager
      .start(
        key,
        capabilities,
        SdrProcessor::new_mock_apt().expect("mock processor for RTL startup"),
        options,
        stream_manager,
      )
      .await
      .expect("RX runtime should apply its initial tuning options");

    let frame = tokio::time::timeout(
      Duration::from_secs(2),
      receive_frame(&mut subscription),
    )
    .await
    .expect("runtime should publish a frame after applying options");
    assert_eq!(frame.center_frequency_hz, Some(center_frequency_hz));
    assert_eq!(frame.sample_rate_hz, 3_200_000);

    runtime_manager.stop_all();
  }

  #[test]
  fn center_frequency_only_change_produces_no_unrelated_settings() {
    let current = RxStreamOptions {
      center_frequency_hz: 137_100_000,
      sample_rate_hz: 3_200_000,
      fft_size: 1024,
      fft_window: Some("Hanning".to_string()),
      frame_rate: Some(20),
      gain: Some(12.0),

      ..Default::default()
    };
    let next = RxStreamOptions {
      center_frequency_hz: 137_200_000,
      ..current.clone()
    };

    let delta = rx_settings_delta(&current, &next);

    assert!(delta.sample_rate.is_none());
    assert!(delta.fft_size.is_none());
    assert!(delta.fft_window.is_none());
    assert!(delta.frame_rate.is_none());
    assert!(delta.gain.is_none());
    assert!(!has_rx_settings_delta(&delta));
  }

  #[test]
  fn live_center_only_update_leaves_processor_configuration_unchanged() {
    let mut processor = SdrProcessor::new_mock_apt().expect("mock processor");
    let current = RxStreamOptions {
      center_frequency_hz: u64::from(processor.get_center_frequency()),
      sample_rate_hz: processor.get_sample_rate(),
      fft_size: processor.fft_processor.config().fft_size,
      fft_window: None,
      frame_rate: None,
      gain: None,

      ..Default::default()
    };
    let next = RxStreamOptions {
      center_frequency_hz: current.center_frequency_hz + 1_000,
      ..current.clone()
    };
    let sample_rate_before = processor.get_sample_rate();
    let fft_size_before = processor.fft_processor.config().fft_size;
    let frame_rate_before = processor.display_frame_rate;

    let retune_started = apply_rx_options_live(
      &mut processor,
      Some(&current),
      &next,
      std::time::Instant::now(),
    )
    .expect("center-only live update should succeed");

    assert!(retune_started.is_some());
    assert_eq!(
      processor.get_center_frequency(),
      next.center_frequency_hz as u32,
    );
    assert_eq!(processor.get_sample_rate(), sample_rate_before);
    assert_eq!(processor.fft_processor.config().fft_size, fft_size_before);
    assert_eq!(processor.display_frame_rate, frame_rate_before);
  }

  #[test]
  fn live_rx_options_apply_changed_sample_rate_and_fft_size() {
    let mut processor = SdrProcessor::new_mock_apt().expect("mock processor");
    let current = RxStreamOptions {
      center_frequency_hz: u64::from(processor.get_center_frequency()),
      sample_rate_hz: processor.get_sample_rate(),
      fft_size: processor.fft_processor.config().fft_size,
      fft_window: None,
      frame_rate: None,
      gain: None,

      ..Default::default()
    };
    let next = RxStreamOptions {
      sample_rate_hz: current.sample_rate_hz + 100_000,
      fft_size: 2048,
      ..current.clone()
    };

    apply_rx_options_live(
      &mut processor,
      Some(&current),
      &next,
      std::time::Instant::now(),
    )
    .expect("changed settings should apply");

    assert_eq!(processor.get_sample_rate(), next.sample_rate_hz);
    assert_eq!(processor.fft_processor.config().fft_size, next.fft_size);
  }

  #[tokio::test]
  async fn coalesces_rx_option_burst_to_latest_center_frequency() {
    let stream_manager =
      StreamingSourceModeManager::new(Duration::from_millis(20));
    let runtime_manager = SourceRuntimeManager::new();
    let capabilities = SourceStreamCapabilities {
      can_receive: true,
      can_transmit: false,
      full_duplex: false,
    };
    let key = StreamKey::new("mock-apt", StreamMode::Rx);
    let options = |center_frequency_hz| RxStreamOptions {
      center_frequency_hz,
      sample_rate_hz: 4_372_000,
      fft_size: 1024,
      fft_window: None,
      frame_rate: Some(20),
      gain: Some(0.0),

      ..Default::default()
    };
    stream_manager.register_source(key.source_id.clone(), capabilities);
    let mut subscription = stream_manager
      .subscribe(key.clone(), StreamOptions::Rx(options(2_204_000)))
      .expect("runtime stream should open");
    runtime_manager
      .start(
        key.clone(),
        capabilities,
        SdrProcessor::new_mock_apt().expect("mock processor"),
        StreamOptions::Rx(options(2_204_000)),
        stream_manager.clone(),
      )
      .await
      .expect("runtime should start");
    let superseded_before = crate::performance::pipeline_metrics()
      .snapshot()
      .counters
      .superseded_runtime_options;

    for frequency in 2_205_000..2_225_000 {
      runtime_manager
        .update_rx_options(&key, options(frequency))
        .expect("runtime should accept latest options");
    }

    let final_frequency = 2_224_999;
    let observed = tokio::time::timeout(Duration::from_secs(2), async {
      loop {
        let frame = receive_frame(&mut subscription).await;
        if frame.center_frequency_hz == Some(final_frequency) {
          break frame.center_frequency_hz.unwrap();
        }
      }
    })
    .await
    .expect("runtime should publish the final requested frequency");

    assert_eq!(observed, final_frequency);
    let superseded_after = crate::performance::pipeline_metrics()
      .snapshot()
      .counters
      .superseded_runtime_options;
    assert!(
      superseded_after.saturating_sub(superseded_before) >= 19_999,
      "watch options should supersede every intermediate update"
    );
    runtime_manager.stop_all();
  }

  #[tokio::test]
  async fn keeps_mock_apt_rx_frames_advancing_while_mock_tx_is_transmitting() {
    use std::sync::atomic::Ordering;

    let stream_manager =
      StreamingSourceModeManager::new(Duration::from_millis(20));
    let runtime_manager = SourceRuntimeManager::new();
    let capabilities = SourceStreamCapabilities {
      can_receive: true,
      can_transmit: false,
      full_duplex: false,
    };
    let key = StreamKey::new("mock-apt", StreamMode::Rx);
    let options = StreamOptions::Rx(RxStreamOptions {
      center_frequency_hz: 2_204_000,
      sample_rate_hz: 4_372_000,
      fft_size: 1024,
      fft_window: None,
      frame_rate: Some(20),
      gain: None,

      ..Default::default()
    });
    stream_manager.register_source(key.source_id.clone(), capabilities);
    let mut subscription = stream_manager
      .subscribe(key.clone(), options.clone())
      .expect("Mock APT RX subscription should open");

    crate::safety::TX_TRANSMITTING.store(true, Ordering::Relaxed);
    let result = async {
      runtime_manager
        .start(
          key.clone(),
          capabilities,
          SdrProcessor::new_mock_apt().expect("Mock APT processor"),
          options,
          stream_manager.clone(),
        )
        .await
        .expect("Mock APT runtime should start");

      let first = tokio::time::timeout(
        Duration::from_millis(500),
        receive_frame(&mut subscription),
      )
      .await
      .expect("Mock APT should publish the first RX frame");
      let second = tokio::time::timeout(
        Duration::from_millis(500),
        receive_frame(&mut subscription),
      )
      .await
      .expect("Mock APT should publish a subsequent RX frame");

      assert!(second.sequence > first.sequence);
      assert_ne!(second.iq_data.as_ref(), first.iq_data.as_ref());
    }
    .await;
    crate::safety::TX_TRANSMITTING.store(false, Ordering::Relaxed);
    runtime_manager.stop_all();
    result
  }

  #[tokio::test]
  async fn coalesces_concurrent_start_requests_for_one_source_mode() {
    let stream_manager =
      StreamingSourceModeManager::new(Duration::from_millis(20));
    let runtime_manager = SourceRuntimeManager::new();
    let capabilities = SourceStreamCapabilities {
      can_receive: true,
      can_transmit: false,
      full_duplex: false,
    };
    let key = StreamKey::new("rtl-sdr-shared", StreamMode::Rx);
    let options = StreamOptions::Rx(RxStreamOptions {
      center_frequency_hz: 137_100_000,
      sample_rate_hz: 3_200_000,
      fft_size: 1024,
      fft_window: None,
      frame_rate: Some(20),
      gain: None,

      ..Default::default()
    });
    stream_manager.register_source(key.source_id.clone(), capabilities);
    let _subscription = stream_manager
      .subscribe(key.clone(), options.clone())
      .expect("shared source subscription should open");

    let (first, second) = tokio::join!(
      runtime_manager.start(
        key.clone(),
        capabilities,
        SdrProcessor::new_mock_apt().expect("first processor"),
        options.clone(),
        stream_manager.clone(),
      ),
      runtime_manager.start(
        key.clone(),
        capabilities,
        SdrProcessor::new_mock_apt().expect("second processor"),
        options,
        stream_manager.clone(),
      ),
    );

    first.expect("first start should succeed");
    second.expect("coalesced start should succeed");
    assert_eq!(runtime_manager.running_source_count(), 1);
    runtime_manager.stop_all();
  }
}
