use axum_test::TestServer;
use axum_test::WsMessage;
use n_apt_backend::authentication::CredentialStore;
use n_apt_backend::crypto;
use n_apt_backend::server::main::AppState;
use n_apt_backend::server::shared_state::SharedState;
use n_apt_backend::server::source_runtime::SourceRuntimeManager;
use n_apt_backend::server::stream_manager::StreamingSourceModeManager;
use n_apt_backend::server::types::SpectrumData;
use n_apt_backend::server::websocket_server::WebSocketServer;
use n_apt_backend::session::SessionStore;
use serial_test::serial;
use std::collections::HashMap;
use std::net::TcpListener;
use std::process::{Child, Command};
use std::sync::Arc;
use tokio::sync::broadcast;
use url::Url;
use webauthn_rs::prelude::*;

/// Guard that kills the child redis-server when dropped.
struct RedisGuard {
  child: Child,
}

impl Drop for RedisGuard {
  fn drop(&mut self) {
    let _ = self.child.kill();
    let _ = self.child.wait();
  }
}

/// Isolates credential files for the duration of each endpoint test and
/// restores the process environment when the Redis/server guard is dropped.
struct TestHome {
  _directory: tempfile::TempDir,
  previous: Option<std::ffi::OsString>,
}

impl TestHome {
  fn new() -> Self {
    let directory = tempfile::tempdir().unwrap();
    let previous = std::env::var_os("HOME");
    unsafe {
      std::env::set_var("HOME", directory.path());
    }
    Self {
      _directory: directory,
      previous,
    }
  }
}

impl Drop for TestHome {
  fn drop(&mut self) {
    unsafe {
      match &self.previous {
        Some(home) => std::env::set_var("HOME", home),
        None => std::env::remove_var("HOME"),
      }
    }
  }
}

struct TestServerGuard {
  _redis: RedisGuard,
  _home: TestHome,
}

/// Spawn a redis-server on a free port. Returns the (url, guard).
fn spawn_test_redis() -> (String, RedisGuard) {
  // Bind to port 0 to let the OS pick a free port, then release it.
  let listener = TcpListener::bind("127.0.0.1:0").unwrap();
  let port = listener.local_addr().unwrap().port();
  drop(listener);
  let password = uuid::Uuid::new_v4().simple().to_string();

  let child = Command::new("redis-server")
    .args([
      "--port",
      &port.to_string(),
      "--requirepass",
      &password,
      "--save",
      "",
      "--appendonly",
      "no",
      "--loglevel",
      "warning",
    ])
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::null())
    .spawn()
    .expect(
      "redis-server must be installed to run endpoint_auth_tests \
       (brew install redis)",
    );

  let url = format!("redis://:{password}@127.0.0.1:{port}");

  // Wait for Redis to accept connections (up to 2 s).
  for _ in 0..200 {
    if TcpListener::bind(("127.0.0.1", port)).is_err() {
      // Port is now taken by redis-server → it's ready.
      return (url, RedisGuard { child });
    }
    std::thread::sleep(std::time::Duration::from_millis(10));
  }

  (url, RedisGuard { child })
}

fn ensure_test_password() {
  if std::env::var("UNSAFE_LOCAL_USER_PASSWORD").is_err() {
    unsafe {
      std::env::set_var("UNSAFE_LOCAL_USER_PASSWORD", "n-apt-dev-key");
    }
  }
}

async fn setup_test_server(
) -> (TestServerGuard, TestServer, Arc<AppState>, String) {
  ensure_test_password();
  let (redis_url, guard) = spawn_test_redis();

  let (broadcast_tx, _) = broadcast::channel(100);
  let (spectrum_tx, _) = broadcast::channel(100);
  let (cmd_tx, _) = std::sync::mpsc::channel();

  let home = TestHome::new();

  let shared = SharedState::new(&redis_url);
  let credential_store =
    CredentialStore::new().expect("Failed to create credential store");
  let session_store = SessionStore::new(&redis_url).unwrap();

  let rp_id = "localhost";
  let rp_origin = Url::parse("http://localhost:5173").unwrap();
  let webauthn = WebauthnBuilder::new(rp_id, &rp_origin)
    .unwrap()
    .build()
    .unwrap();

  let sdr_processor = Arc::new(tokio::sync::Mutex::new(
    n_apt_backend::sdr::processor::SdrProcessor::new_mock_apt().unwrap(),
  ));

  let state = Arc::new(AppState {
    shared,
    credential_store,
    pending_passkey_registrations: std::sync::Mutex::new(HashMap::new()),
    pending_passkey_authentications: std::sync::Mutex::new(HashMap::new()),
    session_store,
    webauthn,
    broadcast_tx,
    spectrum_tx,
    stream_manager: StreamingSourceModeManager::new(
      std::time::Duration::from_millis(250),
    ),
    source_runtime_manager: SourceRuntimeManager::new(),
    cmd_tx,
    sdr_processor,
  });

  let app = WebSocketServer::create_app(state.clone());
  (
    TestServerGuard {
      _redis: guard,
      _home: home,
    },
    TestServer::builder().http_transport().build(app),
    state,
    redis_url,
  )
}

#[tokio::test]
#[serial]
async fn test_protected_endpoints_deny_unauthorized() {
  let (_guard, server, _, _url) = setup_test_server().await;

  // List of endpoints to check
  let endpoints = vec![
    ("/api/debug/stitch-diagnostic", "POST"),
    ("/api/debug/pipeline-performance", "GET"),
    ("/api/towers/bounds", "GET"),
    ("/api/capture/download", "GET"),
    ("/api/classifier/captures/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/iq?filename=capture.iq", "POST"),
    ("/api/webmcp/execute", "POST"),
    ("/ws/streams?token=invalid-token", "GET"),
  ];

  for (path, method) in endpoints {
    let response = if method == "POST" {
      server.post(path).await
    } else if path.starts_with("/ws/") {
      server.get_websocket(path).await
    } else {
      server.get(path).await
    };

    response.assert_status_unauthorized();
  }
}

#[tokio::test]
#[serial]
async fn test_protected_endpoints_allow_authorized() {
  let (_guard, server, state, _url) = setup_test_server().await;

  // Create a valid session
  let token = state
    .session_store
    .create_session([0u8; 32])
    .await
    .expect("test Redis must be available");

  // Test /api/towers/bounds (GET)
  let response = server
    .get("/api/towers/bounds")
    .add_header(
      axum::http::header::AUTHORIZATION,
      axum::http::HeaderValue::from_str(&format!("Bearer {}", token)).unwrap(),
    )
    .await;

  // Should not be 401. It might be 400 if params are missing, but not 401.
  assert_ne!(response.status_code(), axum::http::StatusCode::UNAUTHORIZED);
}

#[tokio::test]
#[serial]
async fn test_invalid_token_denied() {
  let (_guard, server, _, _url) = setup_test_server().await;

  let response = server
    .get("/api/towers/bounds")
    .add_header(
      axum::http::header::AUTHORIZATION,
      axum::http::HeaderValue::from_static("Bearer invalid-token"),
    )
    .await;

  response.assert_status_unauthorized();
}

#[tokio::test]
#[serial]
async fn test_vault_key_matches_shared_password_key() {
  let (_guard, server, state, _url) = setup_test_server().await;

  let token = state
    .session_store
    .create_session([0u8; 32])
    .await
    .expect("test Redis must be available");

  let response = server.get(&format!("/auth/vault-key?token={token}")).await;
  response.assert_status_ok();

  let json = response.json::<serde_json::Value>();
  let vault_key = json["vault_key"].as_str().unwrap();

  assert_eq!(
    vault_key,
    crypto::to_base64(&state.shared.encryption_key),
    "vault key endpoint must return the password-derived key used for capture encryption"
  );
}

#[tokio::test]
#[serial]
async fn test_live_iq_frames_are_encrypted_with_vault_key() {
  let (_guard, server, state, _url) = setup_test_server().await;

  let session_key = [7u8; 32];
  assert_ne!(session_key, state.shared.encryption_key);
  let token = state
    .session_store
    .create_session(session_key)
    .await
    .expect("test Redis must be available");

  let ws_path = format!("/ws/source/mock-apt/iq?token={token}");
  let mut websocket =
    server.get_websocket(&ws_path).await.into_websocket().await;

  let original_iq = vec![0x11, 0x22, 0x33, 0x44];
  // Wait up to 500ms for the websocket handler to subscribe to the broadcast channel
  let mut send_success = false;
  for _ in 0..50 {
    if state
      .spectrum_tx
      .send(Arc::new(SpectrumData {
        message_type: "spectrum".to_string(),
        waveform: vec![],
        is_mock_apt: true,
        source_id: "mock-apt".to_string(),
        stream_epoch: 1,
        sequence: 1,
        center_frequency_hz: Some(137_500_000),
        waveform_span_hz: None,
        timestamp: 123,
        data_type: Some("iq_raw".to_string()),
        sample_rate: Some(2_400_000),
        power_scale: None,
        is_tx_monitor: false,
        iq_data: original_iq.clone(),
        demod_iq_data: vec![],
        iq_sample_encoding: None,
        is_tx_preview: None,
      }))
      .is_ok()
    {
      send_success = true;
      break;
    }
    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
  }
  assert!(send_success, "spectrum frame should broadcast to websocket");

  let frame_bytes =
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
      loop {
        match websocket.receive_message().await {
          WsMessage::Binary(bytes) => return bytes,
          WsMessage::Text(_) => continue,
          other => panic!("unexpected websocket message: {other:?}"),
        }
      }
    })
    .await
    .expect("timed out waiting for encrypted live frame");

  // The source-scoped v2 envelope starts with a fixed 56-byte header,
  // followed by the UTF-8 source ID and the encrypted I/Q payload.
  assert_eq!(&frame_bytes[0..4], b"NAPT");
  assert_eq!(frame_bytes[4], 2, "live I/Q frame uses envelope version 2");
  let header_len = u16::from_le_bytes(frame_bytes[6..8].try_into().unwrap()) as usize;
  let source_len = u16::from_le_bytes(frame_bytes[8..10].try_into().unwrap()) as usize;
  assert_eq!(header_len, 56 + source_len);
  assert_eq!(frame_bytes[10], 0, "active receive frame status");
  assert_eq!(&frame_bytes[16..24], &1u64.to_le_bytes(), "stream epoch");
  assert_eq!(&frame_bytes[24..32], &1u64.to_le_bytes(), "sequence");
  assert_eq!(&frame_bytes[32..40], &123u64.to_le_bytes(), "timestamp");
  assert_eq!(&frame_bytes[40..48], &137_500_000u64.to_le_bytes(), "center frequency");
  assert_eq!(&frame_bytes[48..52], &1u32.to_le_bytes(), "raw I/Q data type");
  assert_eq!(&frame_bytes[52..56], &2_400_000u32.to_le_bytes(), "sample rate");
  assert_eq!(&frame_bytes[56..header_len], b"mock-apt", "source ID");

  // The session token authorizes this socket. The frame payload itself
  // uses the shared vault key so it remains compatible with vault-encrypted
  // capture data; the per-session key is not the stream payload key.
  let encrypted_iq = &frame_bytes[header_len..];
  let decrypted_iq =
    crypto::decrypt_payload_binary(&state.shared.encryption_key, encrypted_iq)
      .expect("live I/Q frame must decrypt with the shared vault key");
  assert_eq!(decrypted_iq, original_iq);
  assert!(
    crypto::decrypt_payload_binary(&session_key, encrypted_iq).is_err(),
    "per-session key must not decrypt the live I/Q payload"
  );
}

/// Full password auth flow: challenge → HMAC proof with the password-derived
/// key → verify → usable session. This pins the contract that the server's
/// HMAC verification proves password knowledge without the password ever
/// crossing the wire.
#[tokio::test]
#[serial]
async fn test_password_auth_flow_issues_working_session() {
  let (_guard, server, state, _url) = setup_test_server().await;

  // Step 1: challenge
  let challenge_res = server.post("/auth/challenge").await;
  challenge_res.assert_status_ok();
  let challenge = challenge_res.json::<serde_json::Value>();
  let challenge_id = challenge["challenge_id"].as_str().unwrap().to_string();
  let nonce_b64 = challenge["nonce"].as_str().unwrap().to_string();

  // Step 2: client-side HMAC over the nonce with PBKDF2(password)
  let nonce_bytes = crypto::from_base64(&nonce_b64).expect("base64 nonce");
  let mut key_material = [0u8; 32];
  key_material.copy_from_slice(&nonce_bytes);
  let _ = key_material; // nonce is exactly the HMAC input
  let derived = crypto::derive_auth_key(
    &std::env::var("UNSAFE_LOCAL_USER_PASSWORD").unwrap(),
  );
  let _hmac = crypto::to_base64(&crypto::compute_hmac(&derived, &nonce_bytes));

  // Step 3: verify — wrong-password proof must be rejected first
  let other_key = crypto::derive_auth_key("definitely-not-the-password");
  let bad_hmac =
    crypto::to_base64(&crypto::compute_hmac(&other_key, &nonce_bytes));
  server
    .post("/auth/verify")
    .json(&serde_json::json!({ "challenge_id": challenge_id, "hmac": bad_hmac }))
    .await
    .assert_status_unauthorized();

  // The failed attempt consumed the challenge; request a fresh one.
  let challenge_res = server.post("/auth/challenge").await;
  challenge_res.assert_status_ok();
  let challenge = challenge_res.json::<serde_json::Value>();
  let challenge_id = challenge["challenge_id"].as_str().unwrap().to_string();
  let nonce_bytes =
    crypto::from_base64(challenge["nonce"].as_str().unwrap()).unwrap();
  let hmac = crypto::to_base64(&crypto::compute_hmac(&derived, &nonce_bytes));

  // Step 4: correct proof issues a session token that authenticates requests.
  let verify_res = server
    .post("/auth/verify")
    .json(&serde_json::json!({ "challenge_id": challenge_id, "hmac": hmac }))
    .await;
  verify_res.assert_status_ok();
  let token = verify_res.json::<serde_json::Value>()["token"]
    .as_str()
    .unwrap()
    .to_string();

  let response = server
    .get("/api/towers/bounds")
    .add_header(
      axum::http::header::AUTHORIZATION,
      axum::http::HeaderValue::from_str(&format!("Bearer {}", token)).unwrap(),
    )
    .await;
  assert_ne!(response.status_code(), axum::http::StatusCode::UNAUTHORIZED);

  // Sanity: the session store really issued this token against live Redis.
  assert!(state.session_store.validate(&token).await.is_some());
}

/// Session lifecycle (#4): validate returns the exact per-session AES key
/// material stored at create time, revoke invalidates it, and revocation is
/// idempotent for well-formed tokens.
#[tokio::test]
#[serial]
async fn test_session_lifecycle_roundtrip_and_revoke() {
  let (_guard, _server, state, _url) = setup_test_server().await;

  let session_key = [9u8; 32];
  let token = state
    .session_store
    .create_session(session_key)
    .await
    .expect("test Redis must be available");

  let session = state
    .session_store.validate(&token)
    .await
    .expect("fresh session must validate");
  assert_eq!(
    session.encryption_key,
    session_key.to_vec(),
    "validate must return the same per-session AES key material"
  );

  state.session_store.revoke(&token).await.expect("revoke ok");
  assert!(
    state.session_store.validate(&token).await.is_none(),
    "revoked session must no longer validate"
  );
  state
    .session_store.revoke(&token)
    .await
    .expect("re-revoking a well-formed deleted token stays Ok (idempotent DEL)");
}

#[tokio::test]
#[serial]
async fn security_registration_requires_session_even_on_first_run() {
  let (_guard, server, _state, _) = setup_test_server().await;
  for endpoint in ["/auth/passkey/register/start", "/auth/passkey/register/finish"] {
    server.post(endpoint).json(&serde_json::json!({})).await.assert_status_unauthorized();
  }
}

#[tokio::test]
#[serial]
async fn security_registration_challenge_is_bound_to_authorizing_session() {
  let (_guard, server, state, _) = setup_test_server().await;
  let owner = state.session_store.create_session(crypto::generate_key()).await.unwrap();
  let other = state.session_store.create_session(crypto::generate_key()).await.unwrap();
  let response = server
    .post("/auth/passkey/register/start")
    .add_header(
      axum::http::header::AUTHORIZATION,
      axum::http::HeaderValue::from_str(&format!("Bearer {owner}")).unwrap(),
    )
    .json(&serde_json::json!({}))
    .await;
  response.assert_status_ok();
  let challenge = response.json::<serde_json::Value>()["challenge_id"].as_str().unwrap().to_owned();
  server.post("/auth/passkey/register/finish").add_header(
    axum::http::header::AUTHORIZATION,
    axum::http::HeaderValue::from_str(&format!("Bearer {other}")).unwrap(),
  ).json(&serde_json::json!({"challenge_id":challenge,"credential":{
    "id":"AA","rawId":"AA","type":"public-key",
    "response":{"attestationObject":"AA","clientDataJSON":"AA"},"extensions":{}
  }})).await.assert_status_unauthorized();
  assert!(state.pending_passkey_registrations.lock().unwrap().contains_key(&challenge), "wrong session must not consume the owner's ceremony");
  state.session_store.revoke(&owner).await.unwrap();
  server.post("/auth/passkey/register/start").add_header(
    axum::http::header::AUTHORIZATION,
    axum::http::HeaderValue::from_str(&format!("Bearer {owner}")).unwrap(),
  ).await.assert_status_unauthorized();
}

#[tokio::test]
#[serial]
async fn security_exported_vault_key_cannot_authenticate() {
  let (_guard, server, state, _) = setup_test_server().await;
  let token = state.session_store.create_session(crypto::generate_key()).await.unwrap();
  let vault = server.get("/auth/vault-key").add_header(
    axum::http::header::AUTHORIZATION,
    axum::http::HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
  ).await.json::<serde_json::Value>();
  let challenge = server.post("/auth/challenge").await.json::<serde_json::Value>();
  let key: [u8; 32] = crypto::from_base64(vault["vault_key"].as_str().unwrap()).unwrap().try_into().unwrap();
  assert_eq!(key, state.shared.encryption_key);
  let nonce = crypto::from_base64(challenge["nonce"].as_str().unwrap()).unwrap();
  server.post("/auth/verify").json(&serde_json::json!({
    "challenge_id": challenge["challenge_id"],
    "hmac": crypto::to_base64(&crypto::compute_hmac(&key, &nonce)),
  })).await.assert_status_unauthorized();
}

#[tokio::test]
#[serial]
async fn security_revocation_closes_every_socket_transport() {
  let (_guard, server, state, _) = setup_test_server().await;
  for route in ["/ws", "/ws/source/mock-apt/iq", "/ws/streams", "/ws/streams/unused-stream"] {
    let token = state.session_store.create_session(crypto::generate_key()).await.unwrap();
    let mut socket = server.get_websocket(&format!("{route}?token={token}")).await.into_websocket().await;
    server
      .post("/auth/logout")
      .add_header(
        axum::http::header::AUTHORIZATION,
        format!("Bearer {token}"),
      )
      .await
      .assert_status(axum::http::StatusCode::NO_CONTENT);
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
      loop {
        if matches!(socket.receive_message().await, WsMessage::Close(_)) { break; }
      }
    }).await.expect("revoked transport must close without a client command");
  }
}

#[tokio::test]
#[serial]
async fn security_redis_expiry_closes_an_idle_socket() {
  let (_guard, server, state, redis_url) = setup_test_server().await;
  let token = state.session_store.create_session(crypto::generate_key()).await.unwrap();
  let mut socket = server.get_websocket(&format!("/ws/streams?token={token}")).await.into_websocket().await;
  let client = redis::Client::open(redis_url).unwrap();
  let mut conn = client.get_multiplexed_async_connection().await.unwrap();
  redis::cmd("SELECT").arg(1).query_async::<()>(&mut conn).await.unwrap();
  redis::cmd("EXPIRE").arg(format!("session:{token}")).arg(1).query_async::<i64>(&mut conn).await.unwrap();
  let close = tokio::time::timeout(std::time::Duration::from_secs(4), socket.receive_message()).await.expect("expired session must close idle stream");
  assert!(matches!(close, WsMessage::Close(_)));
}

/// Pins the current at-rest representation (#4): sessions are stored as
/// plaintext JSON containing the `encryption_key` field. If this ever moves
/// to encrypted-at-rest or memory-only keys, this test fails on purpose so
/// the trade-off is chosen consciously.
#[tokio::test]
#[serial]
async fn test_session_key_material_stored_in_redis_json() {
  let (_guard, _server, state, redis_url) = setup_test_server().await;

  let session_key = [42u8; 32];
  let token = state
    .session_store
    .create_session(session_key)
    .await
    .expect("test Redis must be available");

  let client = redis::Client::open(redis_url.as_str()).unwrap();
  let mut conn = client
    .get_multiplexed_async_connection()
    .await
    .unwrap();
  redis::cmd("SELECT").arg(1).query_async::<()>(&mut conn).await.unwrap();

  let raw: Option<String> = redis::cmd("GET")
    .arg(format!("session:{}", token))
    .query_async(&mut conn)
    .await
    .unwrap();
  let raw = raw.expect("session blob must exist in Redis DB 1");

  let parsed: serde_json::Value = serde_json::from_str(&raw).expect("blob is JSON");
  let stored_key = parsed["encryption_key"]
    .as_array()
    .expect("encryption_key serialized as byte array")
    .iter()
    .map(|v| v.as_u64().unwrap() as u8)
    .collect::<Vec<u8>>();
  assert_eq!(stored_key, session_key.to_vec());
}

/// Vault-key accepts the preferred Authorization header form (#5).
#[tokio::test]
#[serial]
async fn test_vault_key_accepts_bearer_header() {
  let (_guard, server, state, _url) = setup_test_server().await;

  let token = state
    .session_store
    .create_session([0u8; 32])
    .await
    .expect("test Redis must be available");

  let response = server
    .get("/auth/vault-key")
    .add_header(
      axum::http::header::AUTHORIZATION,
      axum::http::HeaderValue::from_str(&format!("Bearer {}", token)).unwrap(),
    )
    .await;
  response.assert_status_ok();

  let json = response.json::<serde_json::Value>();
  assert_eq!(
    json["vault_key"].as_str().unwrap(),
    crypto::to_base64(&state.shared.encryption_key),
    "header-based vault-key must return the same password-derived key"
  );
}

/// Vault-key without any token must be rejected.
#[tokio::test]
#[serial]
async fn test_vault_key_without_token_denied() {
  let (_guard, server, _, _url) = setup_test_server().await;
  server.get("/auth/vault-key").await.assert_status_unauthorized();
}

/// Protected endpoints still accept the legacy query-token form (#5) — the
/// documented fallback used by direct-download links and older clients.
#[tokio::test]
#[serial]
async fn test_protected_endpoint_accepts_query_token() {
  let (_guard, server, state, _url) = setup_test_server().await;

  let token = state
    .session_store
    .create_session([0u8; 32])
    .await
    .expect("test Redis must be available");

  let response = server
    .get(&format!("/api/towers/bounds?token={}", token))
    .await;
  assert_ne!(response.status_code(), axum::http::StatusCode::UNAUTHORIZED);
}

/// A real recovery envelope using the same PBKDF2/AES-GCM contract as WebCrypto.
fn fido_recovery_wrapper(
  key: &[u8; 32],
) -> n_apt_backend::authentication::VaultKeyWrapper {
  use aes_gcm::aead::{Aead, KeyInit, Payload};
  use aes_gcm::{Aes256Gcm, Nonce};
  let password = std::env::var("UNSAFE_LOCAL_USER_PASSWORD").unwrap();
  let salt = [31u8; 32];
  let nonce = [19u8; 12];
  let mut wrapping_key = [0u8; 32];
  pbkdf2::pbkdf2_hmac::<sha2::Sha256>(
    password.trim().as_bytes(),
    &salt,
    600_000,
    &mut wrapping_key,
  );
  let format = "n-apt-vault-key-wrapper-v1";
  let ciphertext = Aes256Gcm::new_from_slice(&wrapping_key)
    .unwrap()
    .encrypt(
      &Nonce::from(nonce),
      Payload {
        msg: key,
        aad: format.as_bytes(),
      },
    )
    .unwrap();
  n_apt_backend::authentication::VaultKeyWrapper {
    format: format.into(),
    salt: crypto::to_base64(&salt),
    nonce: crypto::to_base64(&nonce),
    ciphertext: crypto::to_base64(&ciphertext),
  }
}

#[tokio::test]
#[serial]
async fn fido_unlock_rejects_wrong_key_and_isolates_sessions() {
  let (_guard, server, state, _) = setup_test_server().await;
  let key = [41u8; 32];
  let wrapper = fido_recovery_wrapper(&key);
  let mut credentials =
    n_apt_backend::authentication::CredentialFile::default();
  credentials.fido_vault =
    Some(n_apt_backend::authentication::FidoVaultWrappers {
      fido: wrapper.clone(),
      recovery: wrapper,
    });
  state.credential_store.save(&credentials).await.unwrap();
  let a = state.session_store.create_session([1; 32]).await.unwrap();
  let b = state.session_store.create_session([2; 32]).await.unwrap();
  let auth = |token: &str| {
    axum::http::HeaderValue::from_str(&format!("Bearer {token}")).unwrap()
  };

  server
    .post("/auth/fido-vault/unlock")
    .add_header(axum::http::header::AUTHORIZATION, auth(&a))
    .json(&serde_json::json!({"vault_key":crypto::to_base64(&[99;32])}))
    .await
    .assert_status_bad_request();
  assert_eq!(state.shared.fido_vault_keys.lock().unwrap().key(&a), None);

  server
    .post("/auth/fido-vault/unlock")
    .add_header(axum::http::header::AUTHORIZATION, auth(&a))
    .json(&serde_json::json!({"vault_key":crypto::to_base64(&key)}))
    .await
    .assert_status(axum::http::StatusCode::NO_CONTENT);
  assert_eq!(
    state.shared.fido_vault_keys.lock().unwrap().key(&a),
    Some(key)
  );
  server
    .get("/auth/fido-vault/status")
    .add_header(axum::http::header::AUTHORIZATION, auth(&b))
    .await
    .assert_json(&serde_json::json!({"unlocked":false}));

  // An unrelated session's logout cannot lock the session holding the key.
  server
    .post("/auth/logout")
    .add_header(axum::http::header::AUTHORIZATION, auth(&b))
    .await
    .assert_status(axum::http::StatusCode::NO_CONTENT);
  assert_eq!(
    state.shared.fido_vault_keys.lock().unwrap().key(&a),
    Some(key)
  );

  // Revocation outside the logout handler also clears the in-memory lease.
  state.session_store.revoke(&a).await.unwrap();
  tokio::time::timeout(std::time::Duration::from_secs(4), async {
    loop {
      if state
        .shared
        .fido_vault_keys
        .lock()
        .unwrap()
        .key(&a)
        .is_none()
      {
        break;
      }
      tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
  })
  .await
  .expect("revocation must erase the backend vault lease");
  // The stable key still opens pre-existing files after the session ends.
  let encrypted =
    crypto::encrypt_payload_binary(&key, b"existing capture").unwrap();
  assert_eq!(
    crypto::decrypt_payload_binary(&key, &encrypted).unwrap(),
    b"existing capture"
  );
}
