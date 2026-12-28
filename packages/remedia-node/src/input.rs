use napi::bindgen_prelude::{Buffer, Status};
use napi_derive::napi;
use remedia_core::InputSource;

use crate::native::NativeRemedia;
use crate::runtime::{lock, run_blocking};
use crate::util::napi_error;

const BYTE_STREAM_CAPACITY_BYTES: usize = 512 * 1024;

#[napi]
impl NativeRemedia {
    /// Create a bounded native byte input for one Node.js Readable producer.
    /// @param durationHintMs - Optional total playable milliseconds, used only if media duration is unknown.
    /// @returns The stream ID for writes and source selection.
    /// @throws If the engine is closed or the hint is not a positive safe integer.
    #[napi]
    pub fn create_byte_stream(&self, duration_hint_ms: Option<f64>) -> napi::Result<String> {
        self.inner.ensure_open()?;
        let duration = match duration_hint_ms {
            Some(ms) if ms.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&ms) => {
                Some(std::time::Duration::from_millis(ms as u64))
            }
            Some(_) => {
                return Err(napi_error(
                    Status::InvalidArg,
                    "durationHintMs must be a positive safe integer",
                ));
            }
            None => None,
        };
        let (source, writer) =
            InputSource::byte_stream_with_duration(BYTE_STREAM_CAPACITY_BYTES, duration)
                .map_err(|error| napi_error(Status::InvalidArg, error.to_string()))?;
        let id = self.inner.id();
        lock(&self.inner.byte_streams).insert(
            id.clone(),
            crate::runtime::ByteStreamEntry { source, writer },
        );
        Ok(id)
    }

    /// Copy one Node buffer into the native-owned bounded input, applying
    /// backpressure when the decoder has not consumed enough pending bytes.
    #[napi]
    pub async fn write_byte_stream(&self, stream_id: String, chunk: Buffer) -> napi::Result<()> {
        let _operation = self.inner.operations.read().await;
        self.inner.ensure_open()?;
        let writer = self.inner.byte_stream(&stream_id)?.writer;
        let bytes = Vec::<u8>::from(chunk);
        let result = run_blocking(move || writer.write_owned(bytes)).await?;
        result.map_err(|error| napi_error(Status::GenericFailure, error.to_string()))
    }

    /// Signal a clean producer EOF. The stream handle remains valid until it is
    /// cancelled so playback can resolve its source if EOF arrives quickly.
    #[napi]
    pub async fn finish_byte_stream(&self, stream_id: String) -> napi::Result<()> {
        self.inner.ensure_open()?;
        let writer = self.inner.byte_stream(&stream_id)?.writer;
        let result = run_blocking(move || writer.finish()).await?;
        result.map_err(|error| napi_error(Status::GenericFailure, error.to_string()))
    }

    /// Propagate a JavaScript Readable error through FFmpeg to playback state.
    #[napi]
    pub async fn fail_byte_stream(&self, stream_id: String, message: String) -> napi::Result<()> {
        self.inner.ensure_open()?;
        let writer = self.inner.byte_stream(&stream_id)?.writer;
        let result = run_blocking(move || writer.fail(message)).await?;
        result.map_err(|error| napi_error(Status::GenericFailure, error.to_string()))
    }

    /// Cancel an input and wake any native readers or writers blocked by its
    /// bounded queue. Repeated calls are harmless.
    #[napi]
    pub fn cancel_byte_stream(&self, stream_id: String) -> napi::Result<()> {
        if let Some(stream) = lock(&self.inner.byte_streams).remove(&stream_id) {
            stream.writer.cancel();
        }
        Ok(())
    }
}
