//! TX monitor synthesis and physical transmit orchestration.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use tokio::sync::{broadcast, Mutex};

use crate::sdr::processor::SdrProcessor;
use crate::server::shared_state::SharedState;
use crate::server::stream_manager::{
  StreamError, StreamKey, StreamMode, StreamOptions,
  StreamingSourceModeManager,
};
use crate::server::websocket_server::complex_baseband;
use crate::server::websocket_server::{
  active_source_id, broadcast_device_status,
};

fn tx_recovery_failure_kind(
  inventory_known: bool,
  selected_source_id: &str,
  inventory: &[crate::server::shared_state::HackRfInventoryDevice],
) -> &'static str {
  if !inventory_known {
    return "device_presence_unverified";
  }

  let selected_serial = selected_source_id
    .strip_prefix("hackrf_one-")
    .unwrap_or_default();
  let selected_device_present = if selected_serial.is_empty() {
    !inventory.is_empty()
  } else {
    inventory.iter().any(|device| {
      device.serial_number.eq_ignore_ascii_case(selected_serial)
    })
  };

  if selected_device_present {
    "stream_recovery_failed"
  } else {
    "device_disconnected"
  }
}

fn tx_recovery_failure_message(
  failure_kind: &str,
  detail: &str,
) -> String {
  match failure_kind {
    "device_disconnected" => format!(
      "USB inventory confirms the selected HackRF was absent when TX recovery failed: {detail}"
    ),
    "stream_recovery_failed" => format!(
      "The selected HackRF remained present in USB inventory, but TX stream recovery failed. This does not indicate that underrun protection failed: {detail}"
    ),
    _ => format!(
      "TX stream recovery failed, but the USB inventory could not confirm whether the HackRF disconnected: {detail}"
    ),
  }
}

/// State and settings carried by a transmit-status command.
#[derive(Debug, Clone)]
pub struct TxStatusRequest {
  pub enabled: bool,
  pub device: String,
  pub tx_source_id: Option<String>,
  pub tx_signal: Option<String>,
  pub center_frequency_hz: Option<u64>,
  pub sample_rate_hz: Option<u64>,
  pub bandwidth_hz: Option<f64>,
  pub tx_ifft_size: Option<usize>,
  pub power_dbm: Option<f64>,
  pub lna_gain_db: Option<f64>,
  pub vga_gain_db: Option<f64>,
  pub amp_enabled: Option<bool>,
  pub tuner_agc: Option<bool>,
  pub rtl_agc: Option<bool>,
  pub ppm: Option<i32>,
}

/// Outcome of a request-only standby preview attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StandbyPreviewOutcome {
  /// A standby preview frame was published for the requesting source.
  Published,
  /// No preview frame was published. The request may be absent, Tx may still
  /// be active, or the stream may be waiting for its options to apply.
  NoRequest,
}

/// A bound Mock Tx must publish status even while Mock APT owns the active
/// receive processor; status ownership follows the Tx source, not the active
/// backend kind.
pub(crate) fn should_broadcast_tx_status(
  active_kind: &str,
  is_mock_tx_device: bool,
) -> bool {
  is_mock_tx_device || matches!(active_kind, "mock_tx" | "hackrf_one")
}

const TX_HEALTH_POLL_INTERVAL: std::time::Duration =
  std::time::Duration::from_millis(100);

/// Poll the physical HackRF independently from the display monitor stream.
pub(crate) fn spawn_tx_health_monitor(
  shared_state: Arc<SharedState>,
  processor: Arc<Mutex<SdrProcessor>>,
  broadcast_tx: broadcast::Sender<String>,
) -> tokio::task::JoinHandle<()> {
  tokio::spawn(async move {
    let mut ticker = tokio::time::interval(TX_HEALTH_POLL_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
      ticker.tick().await;
      if shared_state.shutdown.load(Ordering::Relaxed) {
        break;
      }
      if !crate::safety::TX_TRANSMITTING.load(Ordering::Relaxed) {
        continue;
      }
      let active_source = active_source_id(&shared_state);
      if active_source != "hackrf_one"
        && !active_source.starts_with("hackrf_one-")
      {
        continue;
      }

      let mut processor = processor.lock().await;
      let mut failure = None;
      match processor.poll_transmit_health() {
        Some(health) => {
          if let Some(status) = health.guard_status {
            if shared_state.set_tx_underrun_guard_status(Some(status)) {
              broadcast_device_status(&shared_state, &broadcast_tx);
            }
          }
          if health.recovery_needed {
            match processor.recover_transmit() {
              Ok(true) => {
                log::warn!(
                  "HackRF TX stream stopped; one bounded recovery succeeded"
                );
                if shared_state.set_tx_underrun_guard_status(
                  processor.tx_underrun_guard_status(),
                ) {
                  broadcast_device_status(&shared_state, &broadcast_tx);
                }
              }
              Ok(false) => {
                failure = Some(
                  "HackRF TX stream stopped without a recoverable IQ buffer."
                    .to_string(),
                );
              }
              Err(error) => failure = Some(error.to_string()),
            }
          }
        }
        None => {
          failure = Some(
            "HackRF TX health monitoring lost the active IQ context."
              .to_string(),
          );
        }
      }

      if let Some(error) = failure {
        let inventory_known = shared_state
          .usb_inventory_known
          .load(Ordering::Acquire);
        let hackrf_inventory =
          shared_state.hackrf_inventory.lock().unwrap().clone();
        let failure_kind = tx_recovery_failure_kind(
          inventory_known,
          &active_source,
          &hackrf_inventory,
        );
        let recovery_failure = crate::sdr::TxStreamRecoveryFailure {
          failure_kind: failure_kind.to_string(),
          message: tx_recovery_failure_message(failure_kind, &error),
        };
        shared_state
          .set_tx_stream_recovery_failure(Some(recovery_failure));
        let _ = processor.transmit_iq(None);
        crate::safety::TX_TRANSMITTING.store(false, Ordering::Relaxed);
        shared_state.set_device_backend_error(Some(error));
        shared_state.set_device_state("stale", Some("restart"));
        shared_state.set_tx_underrun_guard_status(
          processor.tx_underrun_guard_status(),
        );
        broadcast_device_status(&shared_state, &broadcast_tx);
      }
    }
  })
}

#[cfg(test)]
mod status_tests {
  use crate::server::shared_state::HackRfInventoryDevice;

  #[test]
  fn classifies_a_missing_selected_hackrf_as_device_disconnect() {
    assert_eq!(
      super::tx_recovery_failure_kind(true, "hackrf_one-ABC123", &[]),
      "device_disconnected"
    );
  }

  #[test]
  fn distinguishes_a_visible_hackrf_from_an_unverified_usb_inventory() {
    let inventory = vec![HackRfInventoryDevice {
      serial_number: "ABC123".to_string(),
      index: 0,
    }];
    assert_eq!(
      super::tx_recovery_failure_kind(
        true,
        "hackrf_one-ABC123",
        &inventory,
      ),
      "stream_recovery_failed"
    );
    assert_eq!(
      super::tx_recovery_failure_kind(false, "hackrf_one-ABC123", &[]),
      "device_presence_unverified"
    );
  }

  #[test]
  fn bound_mock_tx_broadcasts_status_when_mock_apt_is_active() {
    assert!(super::should_broadcast_tx_status("mock_apt", true));
    assert!(super::should_broadcast_tx_status("hackrf_one", false));
    assert!(!super::should_broadcast_tx_status("mock_apt", false));
  }
}

/// Publishes the latest TX monitor frame without entering the RX acquisition
/// loop. Display consumers are allowed to skip frames; physical TX remains
/// controlled by `TxWorker::apply_status` and the safety gates.
pub(crate) fn spawn_monitor_stream(
  shared_state: Arc<SharedState>,
  processor: Option<Arc<Mutex<SdrProcessor>>>,
  stream_manager: StreamingSourceModeManager,
  broadcast_tx: broadcast::Sender<String>,
) -> tokio::task::JoinHandle<()> {
  tokio::spawn(async move {
    let mut ticker = tokio::time::interval(
      crate::server::websocket_server::TX_MONITOR_FRAME_INTERVAL,
    );
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
      ticker.tick().await;
      if shared_state.shutdown.load(Ordering::Relaxed) {
        break;
      }
      let tx_is_active = crate::safety::TX_TRANSMITTING.load(Ordering::Relaxed);
      let mut tx_keys = stream_manager.tx_stream_keys();
      let active_source = active_source_id(&shared_state);
      if tx_is_active
        && (active_source == crate::server::websocket_server::MOCK_TX_SOURCE_ID
          || active_source == "hackrf_one"
          || active_source.starts_with("hackrf_one-"))
      {
        let active_key = StreamKey::new(active_source, StreamMode::Tx);
        if !tx_keys.contains(&active_key) {
          tx_keys.push(active_key);
        }
      }
      for tx_key in tx_keys {
      let managed_tx_stream = stream_manager.has_stream(&tx_key);
      if !managed_tx_stream
        || !crate::server::websocket_server::should_run_tx_monitor(
          tx_is_active,
          managed_tx_stream,
        )
      {
        continue;
      }
      // The logical Mock Tx stream can be bound while a receive-capable
      // source remains the active processor. Branch on the stream that owns
      // the monitor frame, not on the processor's active source.
      let frame = if tx_key.source_id
        == crate::server::websocket_server::MOCK_TX_SOURCE_ID
      {
        let frame_state = shared_state.clone();
        match tokio::task::spawn_blocking(move || {
                    crate::server::websocket_handlers::build_mock_tx_monitor_frame(
                      &frame_state,
                      false,
                    )
                })
                .await
                {
                    Ok(frame) => frame,
                    Err(_) => continue,
                }
      } else if let Some(payload) = stream_manager.tx_payload(&tx_key) {
        let iq_data = if tx_key.source_id.starts_with("hackrf_one") {
          let next_iq = crate::tx::into_iq_aligned_arc(
            synthesize_next_hardware_tx_iq(
              &shared_state,
              (payload.iq_data.len() / 2).max(256),
              payload.center_frequency_hz,
              payload.sample_rate_hz,
            ),
          );
          let Some(processor) = processor.as_ref() else {
            let error =
              "HackRF TX monitor has no processor for the physical stream.";
            crate::safety::TX_TRANSMITTING.store(false, Ordering::Relaxed);
            shared_state.set_device_backend_error(Some(error.to_string()));
            shared_state.set_device_state("stale", Some("restart"));
            broadcast_device_status(&shared_state, &broadcast_tx);
            continue;
          };
          let mut processor = processor.lock().await;
          if let Err(error) =
            processor.update_transmit_iq_shared(next_iq.clone())
          {
            let error = format!(
              "HackRF rejected the next IQ block: {error}"
            );
            let _ = processor.transmit_iq(None);
            crate::safety::TX_TRANSMITTING
              .store(false, Ordering::Relaxed);
            shared_state.set_device_backend_error(Some(error.clone()));
            shared_state.set_device_state("stale", Some("restart"));
            shared_state.set_tx_underrun_guard_status(
              processor.tx_underrun_guard_status(),
            );
            broadcast_device_status(&shared_state, &broadcast_tx);
            continue;
          }
          stream_manager.set_tx_payload_shared(
            tx_key.clone(),
            payload.center_frequency_hz,
            payload.sample_rate_hz,
            next_iq.clone(),
          );
          (*next_iq).clone()
        } else {
          (*payload.iq_data).clone()
        };
        crate::server::websocket_handlers::build_tx_monitor_frame_from_iq(
          &shared_state,
          &tx_key.source_id,
          payload.center_frequency_hz as f64,
          payload.sample_rate_hz,
          iq_data,
          false,
        )
      } else {
        continue;
      };
      let _ = stream_manager.publish_monitor_iq_frame_with_metadata(
        &tx_key,
        frame.timestamp,
        frame.center_frequency_hz.map(|frequency| frequency as u64),
        frame.sample_rate.unwrap_or(1),
        Arc::new(frame.iq_data),
        Some(&crate::safety::TX_TRANSMITTING),
      );
      }
    }
  })
}

fn synthesize_next_hardware_tx_iq(
  shared_state: &SharedState,
  sample_count: usize,
  view_center_frequency_hz: u64,
  sample_rate_hz: u32,
) -> Vec<u8> {
  let tx_center_frequency_hz =
    *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap();
  let tx_bandwidth_hz = *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap();
  let tx_signal = crate::safety::TX_SIGNAL.lock().unwrap().clone();
  let tx_ifft_size = *crate::safety::TX_IFFT_SIZE.lock().unwrap();
  let tx_power_dbm = *crate::safety::TX_POWER_DBM.lock().unwrap();
  complex_baseband::synthesize_mock_tx_monitor_iq_shared_phase(
    sample_count,
    view_center_frequency_hz as f64,
    sample_rate_hz,
    if tx_center_frequency_hz > 0.0 {
      tx_center_frequency_hz
    } else {
      view_center_frequency_hz as f64
    },
    tx_bandwidth_hz,
    &tx_signal,
    tx_ifft_size,
    tx_power_dbm,
    &complex_baseband::resolve_mock_tx_iq_power_model(),
    &shared_state.mock_tx_phase_accumulator,
  )
}

/// Owns transmit-side state changes without coupling them to RX acquisition.
#[derive(Clone)]
pub struct TxWorker {
  processor: Arc<Mutex<SdrProcessor>>,
  shared_state: Arc<SharedState>,
  broadcast_tx: broadcast::Sender<String>,
  stream_manager: StreamingSourceModeManager,
}

impl TxWorker {
  pub fn new(
    processor: Arc<Mutex<SdrProcessor>>,
    shared_state: Arc<SharedState>,
    broadcast_tx: broadcast::Sender<String>,
    stream_manager: StreamingSourceModeManager,
  ) -> Self {
    Self {
      processor,
      shared_state,
      broadcast_tx,
      stream_manager,
    }
  }

  /// Fulfill a request-only standby preview without waking RX.
  ///
  /// Mock Tx synthesizes its preview here. A half-duplex hardware source
  /// (HackRF in Tx standby while a separate Rx source remains active) is
  /// served from the payload `TxWorker::apply_status` already stored on the
  /// stream manager — the same bytes handed to the transmitter, so the
  /// preview matches what a transmission would produce. The request owner
  /// decides which source's Tx stream receives the frame; a bound half-duplex
  /// source may not be the active SDR source.
  pub fn try_publish_standby_preview(&self) -> StandbyPreviewOutcome {
    let tx_is_active = crate::safety::TX_TRANSMITTING.load(Ordering::Relaxed);
    if tx_is_active {
      return StandbyPreviewOutcome::NoRequest;
    }
    let managed_request = self.shared_state.managed_tx_preview_request();
    let request_owner = managed_request
      .as_ref()
      .map(|request| request.0.clone())
      .or_else(|| self.shared_state.paused_frame_request_owner());
    let clear_request = || {
      if let Some(request) = managed_request.as_ref() {
        self.shared_state.clear_managed_tx_preview_request(request);
      } else {
        self.shared_state.clear_paused_frame_request();
      }
    };
    let tx_key = StreamKey::new(
      crate::server::websocket_server::MOCK_TX_SOURCE_ID,
      StreamMode::Tx,
    );

    // Managed subscribers own their preview demand across active-source changes.
    let managed_preview = self.stream_manager.has_ready_mock_tx_preview(&tx_key);
    if managed_preview || request_owner.as_deref() == Some(tx_key.source_id.as_str()) {
      // Start/stop commands can change the shared monitor settings even when
      // the managed options stay the same. Generate the requested geometry
      // from the managed stream's options so the client accepts the preview.
      use crate::server::websocket_handlers::{
        build_managed_mock_tx_standby_preview, build_mock_tx_standby_preview_frame,
      };
      let frame = match self.stream_manager.options(&tx_key) {
        Some(StreamOptions::Tx(options)) if managed_preview => {
          build_managed_mock_tx_standby_preview(&self.shared_state, &options)
        }
        _ => build_mock_tx_standby_preview_frame(&self.shared_state),
      };
      let publish_result = self.stream_manager.publish_monitor_iq_frame_with_metadata(
        &tx_key,
        frame.timestamp,
        frame.center_frequency_hz.map(|frequency| frequency as u64),
        frame.sample_rate.unwrap_or(1),
        Arc::new(frame.iq_data),
        None,
      );
      return match publish_result {
        Ok(_) => {
          clear_request();
          StandbyPreviewOutcome::Published
        }
        // Keep the request armed. The websocket loop retries after the stream
        // options acknowledgement clears this temporary publication gate.
        Err(StreamError::OptionsPending) => StandbyPreviewOutcome::NoRequest,
        Err(error) => {
          log::warn!("Unable to publish Mock Tx standby preview: {error}");
          clear_request();
          StandbyPreviewOutcome::NoRequest
        }
      };
    }

    let Some(request_owner) = request_owner else {
      return StandbyPreviewOutcome::NoRequest;
    };

    // Half-duplex hardware path — publish a standby preview so the requested
    // source gets its frame even though the general SDR loop is reading a
    // different (Rx) source. Reuse the stored transmit payload only when its
    // center and sample rate still match the selected TX geometry; otherwise
    // synthesize a fresh preview from the source-owned options.
    let hardware_tx_key = StreamKey::new(request_owner.clone(), StreamMode::Tx);
    // Managed Tx requests do not traverse the legacy status handler. Hydrate
    // the same synthesis inputs from the source-owned stream options before
    // building the one-shot, otherwise HackRF standby can be generated with
    // an old global center/rate and the client correctly rejects it as stale.
    if let Some(StreamOptions::Tx(options)) =
      self.stream_manager.options(&hardware_tx_key)
    {
      crate::server::websocket_handlers::apply_tx_stream_options(&options, false);
    }
    // Standby uses the requested monitor viewport and signal. A cached
    // transmitter payload describes the carrier and can belong to a previous
    // waveform even when the carrier center and sample rate still match.
    let frame = crate::server::websocket_handlers::build_tx_preview_frame(
      &self.shared_state,
      &request_owner,
    );
    let publish_result = self.stream_manager.publish_monitor_iq_frame_with_metadata(
      &hardware_tx_key,
      frame.timestamp,
      frame.center_frequency_hz.map(|frequency| frequency as u64),
      frame.sample_rate.unwrap_or(1),
      Arc::new(frame.iq_data),
      None,
    );
    match publish_result {
      Ok(_) => {
        clear_request();
        StandbyPreviewOutcome::Published
      }
      // Keep the request armed. The websocket loop retries after the stream
      // options acknowledgement clears this temporary publication gate.
      Err(StreamError::OptionsPending) => StandbyPreviewOutcome::NoRequest,
      Err(error) => {
        log::warn!(
          "Unable to publish {} standby preview: {error}",
          request_owner
        );
        clear_request();
        StandbyPreviewOutcome::NoRequest
      }
    }
  }

  pub async fn apply_status(
    &self,
    request: TxStatusRequest,
  ) -> anyhow::Result<StandbyPreviewOutcome> {
    let TxStatusRequest {
      enabled,
      device,
      tx_source_id,
      tx_signal,
      center_frequency_hz,
      sample_rate_hz,
      bandwidth_hz,
      tx_ifft_size,
      power_dbm,
      lna_gain_db,
      vga_gain_db,
      amp_enabled,
      tuner_agc,
      rtl_agc,
      ppm,
    } = request;
    let active_kind = self
      .shared_state
      .device_profile
      .lock()
      .unwrap()
      .kind
      .clone();
    let active_source_id = active_source_id(&self.shared_state);
    let device_normalized =
      device.to_ascii_lowercase().replace(['_', '-'], " ");
    let is_mock_tx_device = matches!(
      device_normalized.as_str(),
      "mock tx" | "mock tx device" | "mock tx sdr"
    );
    let is_hackrf_tx_request = tx_source_id
      .as_deref()
      .is_some_and(|source_id| source_id.starts_with("hackrf_one-"))
      || matches!(device_normalized.as_str(), "hackrf one" | "hackrf");

    // A TX request is device-scoped. The active RX processor can still belong
    // to another source while its ordered source-switch command is pending;
    // never report success or set the global TX flag unless the requested
    // HackRF owns the processor that will receive transmit_iq().
    if enabled
      && is_hackrf_tx_request
      && (active_kind != "hackrf_one"
        || tx_source_id
          .as_deref()
          .is_some_and(|source_id| source_id != active_source_id.as_str()))
    {
      anyhow::bail!(
        "HackRF TX target is not active (target={}, active={})",
        tx_source_id.as_deref().unwrap_or("HackRF One"),
        active_source_id
      );
    }

    if let Some(tx_signal) = tx_signal.as_deref() {
      *crate::safety::TX_SIGNAL.lock().unwrap() = tx_signal.to_string();
    }

    // Enforce the configured TX radiation limit server-side so client-supplied
    // power or gains cannot bypass the safety feature.
    let safety_active =
      enabled && crate::safety::TX_SAFETY_ENABLED.load(Ordering::Relaxed);
    let mut power_dbm = power_dbm;
    let mut vga_gain_db = vga_gain_db;
    let mut amp_enabled = amp_enabled;
    let mut power_limit_dbm: Option<f64> = None;
    if safety_active {
      let safety_limit =
        self.shared_state.tx_safety_limit.lock().unwrap().clone();
      if safety_limit == "min" {
        power_dbm = Some(-70.0);
        vga_gain_db = Some(0.0);
        amp_enabled = Some(false);
      } else {
        let max_distance_m = if crate::safety::TX_SAFETY_LIMIT_IS_PERSON
          .load(Ordering::Relaxed)
        {
          1.0
        } else {
          3.0
        };
        let frequency_hz = center_frequency_hz
          .map(|frequency| frequency as f64)
          .unwrap_or(*crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap());
        let limit_dbm = crate::safety::calculate_room_power_limit(
          frequency_hz,
          max_distance_m,
        );
        power_dbm = power_dbm.map(|power| power.min(limit_dbm));
        let safe_gains = crate::safety::get_max_safe_vga_and_amp(limit_dbm);
        vga_gain_db = Some(vga_gain_db.unwrap_or(0.0).min(safe_gains.vga));
        if !safe_gains.amp {
          amp_enabled = Some(false);
        }
        power_limit_dbm = Some(limit_dbm);
      }
    }
    let effective_power_dbm = complex_baseband::resolve_effective_tx_power_dbm(
      power_dbm,
      vga_gain_db,
      amp_enabled,
    )
    .or_else(|| {
      power_limit_dbm.map(|limit| {
        (*crate::safety::TX_POWER_DBM.lock().unwrap()).min(limit)
      })
    });
    if let Some(power_dbm) = effective_power_dbm {
      *crate::safety::TX_POWER_DBM.lock().unwrap() = power_dbm;
    }
    if let Some(center_frequency_hz) = center_frequency_hz {
      *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap() =
        center_frequency_hz as f64;
    }
    if let Some(bandwidth_hz) = bandwidth_hz {
      *crate::safety::TX_BANDWIDTH_HZ.lock().unwrap() = bandwidth_hz;
    }
    if let Some(tx_ifft_size) = tx_ifft_size {
      *crate::safety::TX_IFFT_SIZE.lock().unwrap() = tx_ifft_size;
    }

    // Defer the transmitting flag until the hardware actions succeed: on a
    // failed start it stays off, and on a failed stop it stays on so the
    // downstream safety gates remain conservative.
    let transmit_capable = active_kind == "hackrf_one"
      || active_kind == "mock_tx"
      || is_mock_tx_device;
    let was_transmitting =
      crate::safety::TX_TRANSMITTING.load(Ordering::Relaxed);
    if !enabled && transmit_capable {
      crate::safety::TX_HOP_ENABLED.store(false, Ordering::Relaxed);
      self
        .shared_state
        .tx_hop_enabled
        .store(false, Ordering::Relaxed);
    }

    // Keep an established standby VFO when starting TX. If it is unset,
    // seed the monitor around the requested carrier.
    if is_mock_tx_device && enabled {
      let mut view_center =
        crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap();
      if *view_center <= 0.0 {
        if let Some(center_frequency_hz) = center_frequency_hz {
          *view_center = center_frequency_hz.min(u32::MAX as u64) as f64;
        }
      }
    }

    if crate::server::websocket_server::should_apply_transmit_settings_to_receiver(
            is_mock_tx_device,
            &active_kind,
        ) {
            if let Some(center_frequency_hz) = center_frequency_hz {
                let mut processor = self.processor.lock().await;
                processor.queue_center_frequency(center_frequency_hz.min(u32::MAX as u64) as u32);
            }
            self.shared_state.enqueue_pending_fast_settings(
                crate::server::types::SdrProcessorSettings {
                    sample_rate: sample_rate_hz.map(|value| value.min(u32::MAX as u64) as u32),
                    hackrf_lna_gain: lna_gain_db,
                    hackrf_vga_gain: vga_gain_db,
                    hackrf_amp_enable: amp_enabled,
                    tuner_agc,
                    rtl_agc,
                    ppm,
                    ..Default::default()
                },
            );
        }

    if active_kind == "hackrf_one" {
      let hardware_result: anyhow::Result<()> = async {
        let mut processor = self.processor.lock().await;
        if enabled {
        let center_hz = center_frequency_hz.unwrap_or(0) as f64;
        let sample_rate =
          sample_rate_hz.unwrap_or(2_000_000).min(u32::MAX as u64) as u32;
        if let Some(center_frequency_hz) = center_frequency_hz {
          processor.set_center_frequency(
            center_frequency_hz.min(u32::MAX as u64) as u32,
          )?;
        }
        if sample_rate_hz.is_some() {
          processor.set_sample_rate(sample_rate)?;
        }
        let metrics = crate::performance::pipeline_metrics();
        metrics.increment(crate::performance::CounterKind::FramesRequested, 1);
        let iq = {
          let _span = crate::performance::ProfilingSpan::start(
            metrics,
            crate::performance::Stage::TxSynthesis,
          );
          complex_baseband::synthesize_mock_tx_monitor_iq_shared_phase(
            tx_ifft_size.unwrap_or(262_144).clamp(256, 262_144),
            center_hz,
            sample_rate,
            center_hz,
            bandwidth_hz.unwrap_or(sample_rate as f64),
            tx_signal.as_deref().unwrap_or("wifi"),
            tx_ifft_size.unwrap_or(262_144),
            power_dbm.unwrap_or(-18.0),
            &complex_baseband::resolve_mock_tx_iq_power_model(),
            &self.shared_state.mock_tx_phase_accumulator,
          )
        };
        let iq = crate::tx::into_iq_aligned_arc(iq);
        metrics.increment(crate::performance::CounterKind::FramesProduced, 1);
        metrics.increment(
          crate::performance::CounterKind::Samples,
          (iq.len() / 2) as u64,
        );
        metrics
          .increment(crate::performance::CounterKind::Bytes, iq.len() as u64);
        // Publish the immutable source-owned payload before FFI consumes it.
        // Monitor and managed Tx subscribers therefore observe the exact
        // generated bytes that enter the transmitter.
        let payload_source = tx_source_id.clone().unwrap_or_else(|| {
          self
            .shared_state
            .paused_frame_request_owner()
            .unwrap_or_else(|| active_source_id.clone())
        });
        self.stream_manager.set_tx_payload_shared(
          StreamKey::new(payload_source, StreamMode::Tx),
          center_hz.min(u32::MAX as f64) as u64,
          sample_rate,
          iq.clone(),
        );
        {
          let _span = crate::performance::ProfilingSpan::start(
            metrics,
            crate::performance::Stage::TxDeviceWrite,
          );
          processor.transmit_iq_shared(Some(iq))?;
        }
        metrics.increment(crate::performance::CounterKind::FramesConsumed, 1);
      } else {
        processor.transmit_iq(None)?;
        self.stream_manager.clear_tx_payload(&StreamKey::new(
          active_source_id.clone(),
          StreamMode::Tx,
        ));
        if let Some(target_source_id) = tx_source_id.as_deref() {
          if target_source_id != active_source_id.as_str() {
            self.stream_manager.clear_tx_payload(&StreamKey::new(
              target_source_id,
              StreamMode::Tx,
            ));
          }
        }
        if let Some(request_owner) =
          self.shared_state.paused_frame_request_owner()
        {
          self
            .stream_manager
            .clear_tx_payload(&StreamKey::new(request_owner, StreamMode::Tx));
        }
      }
        Ok(())
      }
      .await;
      hardware_result?;
    }

    let guard_status_changed = if active_kind == "hackrf_one" {
      let processor = self.processor.lock().await;
      self
        .shared_state
        .set_tx_underrun_guard_status(processor.tx_underrun_guard_status())
    } else {
      false
    };
    let recovery_failure_cleared = active_kind == "hackrf_one"
      && self.shared_state.set_tx_stream_recovery_failure(None);

    if transmit_capable {
      crate::safety::TX_TRANSMITTING.store(enabled, Ordering::Relaxed);
    }

    let mut status_changed =
      transmit_capable && was_transmitting != enabled;
    if active_kind == "mock_tx" || is_mock_tx_device {
      let mock_tx_was_transmitting = self
        .shared_state
        .mock_tx_transmitting
        .swap(enabled, Ordering::Relaxed);
      status_changed |= mock_tx_was_transmitting != enabled;
    }
    if status_changed
      && should_broadcast_tx_status(&active_kind, is_mock_tx_device)
    {
      self.shared_state.set_device_state(
        if enabled { "transmitting" } else { "connected" },
        None,
      );
    }
    if status_changed {
      broadcast_device_status(&self.shared_state, &self.broadcast_tx);
    } else if guard_status_changed || recovery_failure_cleared {
      broadcast_device_status(&self.shared_state, &self.broadcast_tx);
    }

    // Stop Tx can race a subscriber's standby-preview request over the
    // separate managed-stream WebSocket. Keep that request armed while TX is
    // active, then fulfill it as soon as the stop is applied.
    let standby_preview =
      if !enabled
        && (self.shared_state.managed_tx_preview_request().is_some()
          || self.shared_state.paused_frame_request_owner().is_some())
      {
        self.try_publish_standby_preview()
      } else {
        StandbyPreviewOutcome::NoRequest
      };

    Ok(standby_preview)
  }
}

pub use crate::tx::ifft::synthesize_mock_tx_monitor_iq;

#[cfg(test)]
mod tests {
  use super::{StandbyPreviewOutcome, TxStatusRequest, TxWorker};
  use crate::sdr::processor::SdrProcessor;
  use crate::server::shared_state::SharedState;
  use crate::server::stream_manager::{
    SourceStreamCapabilities, StreamEvent, StreamKey, StreamMode,
    StreamOptions, StreamingSourceModeManager, TxStreamOptions,
  };
  use serial_test::serial;
  use std::sync::atomic::Ordering;
  use std::sync::Arc;
  use std::time::Duration;
  use tokio::sync::{broadcast, Mutex};

  #[tokio::test]
  #[serial]
  async fn standby_preview_stays_queued_until_stream_options_apply() {
    std::env::set_var("UNSAFE_LOCAL_USER_PASSWORD", "test-password");
    crate::safety::TX_TRANSMITTING.store(true, Ordering::Relaxed);

    let shared = SharedState::new(crate::infrastructure::redis::test_redis_url());
    *shared.device_profile.lock().unwrap() =
      crate::server::websocket_server::sources::build_device_profile(
        "mock_tx",
      );
    shared.mock_tx_transmitting.store(true, Ordering::Relaxed);
    let stream_manager = StreamingSourceModeManager::new(Duration::from_millis(20));
    let key = StreamKey::new("mock-tx", StreamMode::Tx);
    let tx_options = TxStreamOptions {
      center_frequency_hz: 137_100_000,
      sample_rate_hz: 2_400_000,
      bandwidth_hz: 2_400_000,
      view_center_hz: Some(137_100_000),
      view_sample_rate_hz: Some(3_200_000),
      signal: "wifi".to_string(),
      power_dbm: -18.0,
      ifft_size: 1024,
    };
    // Simulate shared settings drifting away from the managed preview window.
    *crate::safety::TX_MONITOR_VIEW_CENTER_HZ.lock().unwrap() = 100_000_000.0;
    crate::safety::TX_MONITOR_SAMPLE_RATE_HZ.store(6_400_000, Ordering::Relaxed);
    let options = StreamOptions::Tx(tx_options);
    let mut subscription = stream_manager
      .subscribe(key.clone(), options.clone())
      .expect("Mock Tx stream should subscribe");
    stream_manager
      .request_next_frame(&key, subscription.subscription_id())
      .expect("Mock Tx preview should be armed for its subscriber");
    stream_manager
      .update_options_pending(&key, options.clone())
      .expect("Mock Tx stream options should become pending");
    shared.mark_managed_tx_preview_requested("mock-tx");

    let (broadcast_tx, _) = broadcast::channel(8);
    let worker = TxWorker::new(
      Arc::new(Mutex::new(
        SdrProcessor::new_mock_apt().expect("mock processor"),
      )),
      shared.clone(),
      broadcast_tx,
      stream_manager.clone(),
    );

    assert_eq!(
      worker
        .apply_status(TxStatusRequest {
          enabled: false,
          device: "Mock Tx".to_string(),
          tx_source_id: Some("mock-tx".to_string()),
          tx_signal: None,
          center_frequency_hz: None,
          sample_rate_hz: None,
          bandwidth_hz: None,
          tx_ifft_size: None,
          power_dbm: None,
          lna_gain_db: None,
          vga_gain_db: None,
          amp_enabled: None,
          tuner_agc: None,
          rtl_agc: None,
          ppm: None,
        })
        .await
        .expect("Mock Tx should stop cleanly"),
      StandbyPreviewOutcome::NoRequest,
      "a preview is not published while the subscriber's stream options are pending"
    );
    assert_eq!(
      shared
        .managed_tx_preview_request()
        .as_ref()
        .map(|request| request.0.as_str()),
      Some("mock-tx"),
      "the request must remain armed so it can be retried after option acknowledgement"
    );

    // The active-source handoff resets the legacy acquisition request.
    shared.sync_active_source_pause_state("mock-tx");

    stream_manager
      .confirm_options_applied(&key, options)
      .expect("pending Mock Tx stream options should apply");
    assert_eq!(
      worker.try_publish_standby_preview(),
      StandbyPreviewOutcome::Published
    );

    loop {
      let event = tokio::time::timeout(Duration::from_millis(100), subscription.recv())
        .await
        .expect("the queued preview should arrive after options apply")
        .expect("Mock Tx stream should remain open");
      if let StreamEvent::Frame(frame) = event {
        assert!(frame.is_tx_preview);
        assert_eq!(frame.key, key);
        assert_eq!(frame.center_frequency_hz, Some(137_100_000));
        assert_eq!(frame.sample_rate_hz, 3_200_000);
        break;
      }
    }
    assert_eq!(
      worker.try_publish_standby_preview(),
      StandbyPreviewOutcome::NoRequest,
      "one request should publish only one preview"
    );
  }

  #[tokio::test]
  #[serial]
  async fn hardware_standby_preview_uses_managed_tx_geometry_not_rx_globals() {
    std::env::set_var("UNSAFE_LOCAL_USER_PASSWORD", "test-password");
    crate::safety::TX_TRANSMITTING.store(false, Ordering::Relaxed);
    *crate::safety::TX_CENTER_FREQUENCY_HZ.lock().unwrap() = 1_000_000.0;
    crate::safety::TX_MONITOR_SAMPLE_RATE_HZ.store(2_000_000, Ordering::Relaxed);

    let shared = SharedState::new(crate::infrastructure::redis::test_redis_url());
    let stream_manager = StreamingSourceModeManager::new(Duration::from_millis(20));
    let key = StreamKey::new("hackrf-one-00000001", StreamMode::Tx);
    stream_manager.register_source(
      key.source_id.clone(),
      SourceStreamCapabilities {
        can_receive: true,
        can_transmit: true,
        full_duplex: false,
      },
    );
    let options = StreamOptions::Tx(TxStreamOptions {
      center_frequency_hz: 137_100_000,
      sample_rate_hz: 4_372_000,
      bandwidth_hz: 4_372_000,
      view_center_hz: Some(137_350_000),
      view_sample_rate_hz: Some(4_372_000),
      signal: "wifi".to_string(),
      power_dbm: -18.0,
      ifft_size: 2048,
    });
    let mut subscription = stream_manager
      .subscribe(key.clone(), options)
      .expect("HackRF Tx stream should subscribe");
    shared.mark_managed_tx_preview_requested(&key.source_id);
    // Rx pause can complete on the control socket after the managed Tx
    // request arrived on the stream socket.
    shared.set_active_source_pause_state(&key.source_id, true);
    let (broadcast_tx, _) = broadcast::channel(8);
    let worker = TxWorker::new(
      Arc::new(Mutex::new(
        SdrProcessor::new_mock_apt().expect("mock processor"),
      )),
      shared,
      broadcast_tx,
      stream_manager,
    );

    assert_eq!(
      worker.try_publish_standby_preview(),
      StandbyPreviewOutcome::Published
    );
    let event = tokio::time::timeout(Duration::from_millis(100), subscription.recv())
      .await
      .expect("standby preview should arrive")
      .expect("standby preview stream should remain open");
    match event {
      StreamEvent::Frame(frame) => {
        assert_eq!(frame.key, key);
        assert_eq!(frame.center_frequency_hz, Some(137_350_000));
        assert_eq!(frame.sample_rate_hz, 4_372_000);
        assert!(!frame.iq_data.is_empty());
        assert!(frame.is_tx_preview);
      }
      other => panic!("unexpected standby event: {other:?}"),
    }
  }

  #[test]
  fn hardware_tx_monitor_generates_a_new_iq_block_for_each_tick() {
    std::env::set_var("UNSAFE_LOCAL_USER_PASSWORD", "test-password");
    let shared = SharedState::new(crate::infrastructure::redis::test_redis_url());
    let first = super::synthesize_next_hardware_tx_iq(
      &shared,
      4096,
      137_100_000,
      2_000_000,
    );
    let second = super::synthesize_next_hardware_tx_iq(
      &shared,
      4096,
      137_100_000,
      2_000_000,
    );

    assert_ne!(first, second);
  }
}
