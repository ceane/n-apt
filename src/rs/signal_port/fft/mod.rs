pub mod anti_aliasing;
pub mod processor;
pub mod types;
pub mod types_rust;

pub use anti_aliasing::*;
pub use processor::*;
pub use types::*;
pub use types_rust::SAMPLE_RATE;

/// Get current timestamp in milliseconds since Unix epoch
/// This function works on both WASM and native builds
pub fn now_millis() -> i64 {
  #[cfg(target_arch = "wasm32")]
  {
    js_sys::Date::now() as i64
  }
  #[cfg(not(target_arch = "wasm32"))]
  {
    jiff::Timestamp::now().as_millisecond()
  }
}
