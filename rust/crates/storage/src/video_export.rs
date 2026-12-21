//! Native, window-owned composition streams. A worker sees only opaque handles,
//! account asset IDs and bounded bytes. The muxer supplies the original MP4
//! bytes, including any header patches. The library alone validates and commits.
pub use crate::video_library::{MAX_CHUNK_BYTES, MAX_VIDEO_BYTES, Result};
use crate::video_library::{VideoAsset, VideoLibrary, VideoWriter};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

#[cfg(test)]
mod tests;

pub const MAX_ACTIVE: usize = 2;
const BUSY: &str = "每个窗口最多同时导出两个视频，请等待完成后再试。";
const CLOSED: &str = "本次视频合成已结束，请重新合成。";
const ACCOUNT: &str = "账号已切换，请重新打开视频工作台。";
const RANGE: &str = "视频读取范围无效，每次最多读取 4 MiB。";

/// Keep exactly one owner in a native window. Giving workers a handle never
/// extends this owner's lifetime. Destruction closes even in-flight sessions.
pub struct ExportWindow {
    handle: ExportHandle,
}

impl Default for ExportWindow {
    fn default() -> Self {
        Self {
            handle: ExportHandle {
                registry: Arc::default(),
            },
        }
    }
}

impl ExportWindow {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn handle(&self) -> ExportHandle {
        self.handle.clone()
    }

    /// Also used when a panel is reloaded. Already-paid downloads are managed
    /// separately and never share these local export slots.
    pub fn account_changed(&mut self) {
        if !self.handle.state().closed {
            // A worker scheduled under the old login must not begin a new
            // export after the reset, even if the same account logs in again.
            *self = Self::new();
        }
    }

    pub fn close(&self) {
        self.handle.clear();
    }
}

impl std::ops::Deref for ExportWindow {
    type Target = ExportHandle;

    fn deref(&self) -> &Self::Target {
        &self.handle
    }
}

impl Drop for ExportWindow {
    fn drop(&mut self) {
        self.close();
    }
}

#[derive(Default)]
struct Registry {
    closed: bool,
    slots: Vec<Arc<Slot>>,
}

struct Slot {
    live: Arc<AtomicBool>,
    library: VideoLibrary,
    output: Mutex<Option<Output>>,
}

struct Output {
    writer: VideoWriter,
    bytes: u64,
}

/// A unique, non-serializable token. Dropping it after cancellation, an encoder
/// error or a worker unwind releases the slot without requiring a UI callback.
#[must_use = "dropping an unfinished export cancels it"]
pub struct ExportId {
    owner: Weak<Mutex<Registry>>,
    live: Arc<AtomicBool>,
}

impl Drop for ExportId {
    fn drop(&mut self) {
        if let Some(registry) = self.owner.upgrade() {
            ExportHandle { registry }.abort(self);
        }
    }
}

#[derive(Clone)]
pub struct ExportHandle {
    registry: Arc<Mutex<Registry>>,
}

impl ExportHandle {
    fn state(&self) -> MutexGuard<'_, Registry> {
        self.registry.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn clear(&self) {
        // Never hold the registry lock over a login callback, file cleanup,
        // chunk operation or a potentially long movie verification.
        let slots = {
            let mut state = self.state();
            state.closed = true;
            for slot in &state.slots {
                slot.live.store(false, Ordering::Release);
            }
            std::mem::take(&mut state.slots)
        };
        drop(slots);
    }

    pub fn active(&self) -> usize {
        self.state().slots.len()
    }

    pub fn begin(&self, library: &VideoLibrary) -> Result<ExportId> {
        let live = Arc::new(AtomicBool::new(true));
        let guard = live.clone();
        let slot = Arc::new(Slot {
            live: live.clone(),
            library: library.guarded(move || guard.load(Ordering::Acquire)),
            output: Mutex::new(None),
        });
        {
            let mut state = self.state();
            if state.closed {
                return Err(CLOSED);
            }
            if state
                .slots
                .iter()
                .any(|s| s.library.account() != library.account())
            {
                return Err(ACCOUNT);
            }
            if state.slots.len() >= MAX_ACTIVE {
                return Err(BUSY);
            }
            // Reserve before opening the stage. Concurrent starts cannot each
            // see spare capacity and then oversubscribe the same window.
            state.slots.push(slot.clone());
        }
        let id = ExportId {
            owner: Arc::downgrade(&self.registry),
            live,
        };
        let writer = slot.library.begin_write()?;
        *slot.output.lock().map_err(|_| CLOSED)? = Some(Output { writer, bytes: 0 });
        if !id.live.load(Ordering::Acquire) {
            return Err(CLOSED);
        }
        Ok(id)
    }

    fn owned(&self, id: &ExportId) -> Result<Arc<Slot>> {
        self.state()
            .slots
            .iter()
            .find(|slot| Arc::ptr_eq(&slot.live, &id.live))
            .cloned()
            .ok_or(CLOSED)
    }

    pub fn abort(&self, id: &ExportId) -> bool {
        let removed = {
            let mut state = self.state();
            let Some(index) = state
                .slots
                .iter()
                .position(|slot| Arc::ptr_eq(&slot.live, &id.live))
            else {
                return false;
            };
            id.live.store(false, Ordering::Release);
            state.slots.swap_remove(index)
        };
        drop(removed);
        true
    }

    fn transfer<T>(
        &self,
        id: &ExportId,
        operation: impl FnOnce(&VideoLibrary, &mut Output) -> Result<T>,
    ) -> Result<T> {
        let slot = self.owned(id)?;
        // Per-session backpressure. A second window or another export in this
        // window does not wait for this one to read a source or write a chunk.
        let mut guard = slot.output.lock().map_err(|_| CLOSED)?;
        let output = guard.as_mut().ok_or(CLOSED)?;
        let result = operation(&slot.library, output);
        if result.is_err() {
            self.abort(id);
            return result;
        }
        if !slot.live.load(Ordering::Acquire) {
            return Err(CLOSED);
        }
        result
    }

    pub fn source(&self, id: &ExportId, asset_id: &str) -> Result<VideoAsset> {
        self.transfer(id, |lib, _| lib.metadata(asset_id))
    }

    /// Exact half-open byte range. Short reads must stop the encoder instead
    /// of silently shifting sample offsets in the resulting movie.
    pub fn read(&self, id: &ExportId, asset_id: &str, start: u64, end: u64) -> Result<Vec<u8>> {
        self.transfer(id, |lib, _| {
            let len = end
                .checked_sub(start)
                .filter(|&n| (1..=MAX_CHUNK_BYTES as u64).contains(&n))
                .ok_or(RANGE)? as usize;
            let bytes = lib.read_range(asset_id, start, len)?;
            if bytes.len() != len {
                return Err(RANGE);
            }
            Ok(bytes)
        })
    }

    /// Returns the logical MP4 length, including after a header patch.
    pub fn write(&self, id: &ExportId, offset: u64, chunk: &[u8]) -> Result<u64> {
        self.transfer(id, |_, output| {
            output.writer.write_at(offset, chunk)?;
            output.bytes = output.bytes.max(offset + chunk.len() as u64);
            Ok(output.bytes)
        })
    }

    pub fn finish(&self, id: &ExportId) -> Result<VideoAsset> {
        let slot = self.owned(id)?;
        let output = slot
            .output
            .lock()
            .map_err(|_| CLOSED)?
            .take()
            .ok_or(CLOSED)?;
        // Keep the reservation and live guard until validation and the atomic
        // rename are complete. A close during the hash pass cancels publication.
        let result = output.writer.finish();
        if !self.abort(id) {
            return Err(CLOSED);
        }
        result
    }

    /// Preferred worker entry point. Only a successful encoder return may
    /// request publication, even when the bytes so far form a valid MP4.
    pub fn run(
        &self,
        library: &VideoLibrary,
        encode: impl FnOnce(&ExportId) -> Result<()>,
    ) -> Result<VideoAsset> {
        let id = self.begin(library)?;
        encode(&id)?;
        self.finish(&id)
    }
}
