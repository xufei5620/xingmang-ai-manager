//! Account-scoped, immutable videos. No asset identifier is ever a path.
//! An already-paid job retains only the right to publish into its original
//! directory. Browsing, seeking and exporting always require the active login.
mod file;
mod mp4;
#[cfg(test)]
mod tests;

use crate::profile_tx::{directory, standing_io::directory_id};
use crate::{StorageError, local, tools};
use file::{Clip, Pending};
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use xingmang_account_core::{AccountId, Realm};

pub type Result<T> = std::result::Result<T, &'static str>;
pub const MAX_VIDEO_BYTES: u64 = 512 * 1024 * 1024;
pub const MAX_CHUNK_BYTES: usize = 4 * 1024 * 1024;
const MIN_FREE: u64 = 200 * 1024 * 1024;
const STORE: &str = "XingmangRust-Videos-v1";
const CHANGED: &str = "账号、视频文件或保存位置已变化，请刷新后重试。";
const UNAVAILABLE: &str = "视频保存位置不可用，请检查磁盘空间和写入权限。";
const MISSING: &str = "当前账号找不到可用的视频，请刷新后重试。";
/// An invalid response may warrant trying a different download source.
pub const INVALID_VIDEO: &str = "视频内容不完整或格式不符，仅支持 MP4。";
const INVALID: &str = "视频文件损坏或内容已变化，请检查保存位置。";
const CLOSED: &str = "视频保存已结束。";
const TARGET: &str = "请为视频选择新的本地 .mp4 文件名。";
const FULL: &str = "视频保存位置的空间不足，请清理后再试。";
const CHUNK: &str = "每次读写的视频片段不能超过 4 MiB。";
const TOO_LARGE: &str = "视频超过 512 MiB 上限。";

fn io_error(e: std::io::Error) -> &'static str {
    match e.kind() {
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => FULL,
        _ => UNAVAILABLE,
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VideoAsset {
    pub id: String,
    pub bytes: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub duration_ms: Option<u64>,
}

#[derive(Clone)]
pub struct VideoLibrary {
    base: PathBuf,
    owner: AccountId,
    current: Arc<dyn Fn() -> bool + Send + Sync>,
}

#[derive(Clone)]
struct Folder {
    path: PathBuf,
    identity: (u64, u64),
}

impl Folder {
    fn open(path: &Path) -> Result<Self> {
        Ok(Self {
            path: path.to_owned(),
            identity: directory_id(path).map_err(|_| UNAVAILABLE)?,
        })
    }

    fn check(&self) -> Result<()> {
        if directory_id(&self.path).ok() != Some(self.identity) {
            return Err(CHANGED);
        }
        Ok(())
    }

    fn file(&self, id: &str) -> Result<PathBuf> {
        if id.len() != 43
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(MISSING);
        }
        Ok(self.path.join(format!("{id}.media")))
    }
}

/// A failed transfer may start a new writer without repeating the paid request.
#[derive(Clone)]
pub struct PaidSave(Folder);

impl PaidSave {
    pub fn begin(&self) -> Result<VideoWriter> {
        VideoWriter::new(self.0.clone(), None)
    }
}

impl VideoLibrary {
    pub fn new(
        base: &Path,
        owner: AccountId,
        current: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Self {
        Self {
            base: base.to_owned(),
            owner,
            current: Arc::new(current),
        }
    }

    pub fn account(&self) -> AccountId {
        self.owner
    }

    /// Narrow an existing login for a window-scoped export. The combined
    /// guard also runs while hashing and immediately before publication.
    pub(crate) fn guarded(&self, extra: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        let login = self.current.clone();
        Self::new(&self.base, self.owner, move || {
            extra() && login() && extra()
        })
    }

    fn check(&self) -> Result<()> {
        (self.current)().then_some(()).ok_or(CHANGED)
    }

    fn folder(&self, create: bool) -> Result<Option<Folder>> {
        self.check()?;
        match local::check_directory(&self.base) {
            Ok(()) => {}
            Err(StorageError::Io(e)) if e.kind() == ErrorKind::NotFound => {
                if !create {
                    return Ok(None);
                }
                directory(&self.base, true).map_err(|_| UNAVAILABLE)?;
            }
            Err(_) => return Err(UNAVAILABLE),
        }
        let prefix = match self.owner.realm() {
            Realm::Xingmang => "xm-account",
            Realm::Legacy => "api-account",
        };
        let root = self.base.join(STORE);
        let path = root.join(format!("{prefix}-user-{}", self.owner.user_id()));
        for dir in [&root, &path] {
            if !directory(dir, create).map_err(|_| UNAVAILABLE)? {
                return Ok(None);
            }
        }
        let folder = Folder::open(&path)?;
        self.check()?;
        Ok(Some(folder))
    }

    /// Probe the exact account directory before submitting a new paid job.
    pub fn prepare_paid(&self) -> Result<PaidSave> {
        let paid = self.resume_paid()?;
        let folder = &paid.0;
        if xingmang_volume::available(&folder.path).is_ok_and(|n| n < MIN_FREE) {
            return Err("视频保存位置的可用空间少于 200 MiB，请清理后再试。");
        }
        let mut probe = Pending::new(folder.clone())?;
        probe
            .file_mut()
            .write_all(b"XM-VIDEO-PROBE")
            .map_err(io_error)?;
        probe.close_probe()?;
        self.check()?;
        Ok(paid)
    }

    /// Already-paid jobs must not be blocked by the pre-payment space threshold.
    pub fn resume_paid(&self) -> Result<PaidSave> {
        Ok(PaidSave(self.folder(true)?.ok_or(UNAVAILABLE)?))
    }

    /// Native composition may patch an earlier header, but cannot outlive login.
    pub fn begin_write(&self) -> Result<VideoWriter> {
        VideoWriter::new(
            self.folder(true)?.ok_or(UNAVAILABLE)?,
            Some(self.current.clone()),
        )
    }

    fn open(&self, id: &str) -> Result<Clip> {
        let folder = self.folder(false)?.ok_or(MISSING)?;
        Clip::open(&folder, id)
    }

    pub fn metadata(&self, id: &str) -> Result<VideoAsset> {
        let mut clip = self.open(id)?;
        let asset = clip.metadata()?;
        self.check()?;
        Ok(asset)
    }

    /// Most recent first. Temporary files and malformed entries are not assets.
    pub fn list(&self) -> Result<Vec<VideoAsset>> {
        let Some(folder) = self.folder(false)? else {
            return Ok(vec![]);
        };
        let mut candidates = Vec::new();
        for (n, entry) in fs::read_dir(&folder.path)
            .map_err(|_| UNAVAILABLE)?
            .enumerate()
        {
            if n >= crate::asset_library::MAX_ASSETS {
                return Err("视频目录条目过多，请先整理保存位置。");
            }
            let entry = entry.map_err(|_| UNAVAILABLE)?;
            let name = entry.file_name();
            if let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".media"))
                && folder.file(id).is_ok()
                && let Ok(meta) = local::entry_metadata(&entry)
                && let Ok(time) = meta.modified()
            {
                candidates.push((time, id.to_owned()));
            }
        }
        candidates.sort_unstable_by(|a, b| b.cmp(a));
        let mut videos = Vec::new();
        for (_, id) in candidates.into_iter().take(40) {
            self.check()?;
            if let Ok(asset) = Clip::open(&folder, &id).and_then(|mut c| c.metadata()) {
                videos.push(asset);
            }
            if videos.len() == 20 {
                break;
            }
        }
        folder.check()?;
        self.check()?;
        Ok(videos)
    }

    /// Reads at most len bytes and stops at the end of the original MP4.
    pub fn read_range(&self, id: &str, offset: u64, len: usize) -> Result<Vec<u8>> {
        if len > MAX_CHUNK_BYTES {
            return Err(CHUNK);
        }
        let mut clip = self.open(id)?;
        let bytes = clip.range(offset, len)?;
        self.check()?;
        Ok(bytes)
    }

    pub fn export(&self, id: &str, target: &Path) -> Result<()> {
        self.export_checked(id, target, || true)
    }

    /// The host supplies a native, user-selected target. Never replace it,
    /// even if another process creates it between selection and publication.
    pub fn export_checked(
        &self,
        id: &str,
        target: &Path,
        current: impl FnOnce() -> bool,
    ) -> Result<()> {
        self.check()?;
        if !target
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("mp4"))
        {
            return Err(TARGET);
        }
        let folder = Folder::open(local::parent(target).map_err(|_| TARGET)?)?;
        if local::exists(target).map_err(|_| TARGET)? {
            return Err(TARGET);
        }
        let mut clip = self.open(id)?;
        clip.metadata()?;
        let mut output = Pending::new(folder)?;
        clip.copy(output.file_mut(), || self.check())?;
        output.sync()?;
        if !current() {
            return Err(CHANGED);
        }
        self.check()?;
        output.install(target).map_err(|e| match e {
            StorageError::AlreadyExists => TARGET,
            StorageError::Io(e) => io_error(e),
            _ => UNAVAILABLE,
        })?;
        Ok(())
    }
}

/// Only finish publishes. Dropping or aborting the writer discards its staging file.
pub struct VideoWriter {
    pending: Option<Pending>,
    current: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    bytes: u64,
}

impl VideoWriter {
    fn new(folder: Folder, current: Option<Arc<dyn Fn() -> bool + Send + Sync>>) -> Result<Self> {
        Ok(Self {
            pending: Some(Pending::new(folder)?),
            current,
            bytes: 0,
        })
    }

    fn check(&self) -> Result<()> {
        if self.current.as_ref().is_some_and(|guard| !guard()) {
            return Err(CHANGED);
        }
        Ok(())
    }

    pub fn write_chunk(&mut self, chunk: &[u8]) -> Result<()> {
        self.write_at(self.bytes, chunk)
    }

    /// Previously written bytes may be patched, but sparse holes are never allowed.
    pub fn write_at(&mut self, offset: u64, chunk: &[u8]) -> Result<()> {
        let mut pending = self.pending.take().ok_or(CLOSED)?;
        self.check()?;
        if chunk.is_empty() || chunk.len() > MAX_CHUNK_BYTES {
            return Err(CHUNK);
        }
        let end = offset
            .checked_add(chunk.len() as u64)
            .filter(|&n| n <= MAX_VIDEO_BYTES)
            .ok_or(TOO_LARGE)?;
        if offset > self.bytes {
            return Err(INVALID);
        }
        pending.write_at(offset, chunk)?;
        self.bytes = self.bytes.max(end);
        self.pending = Some(pending);
        Ok(())
    }

    pub fn abort(&mut self) {
        self.pending.take();
    }

    pub fn finish(self) -> Result<VideoAsset> {
        self.publish(None)
    }

    /// Verify the staged MP4 against the expected download before publishing.
    pub fn finish_checked(self, expected_sha256: [u8; 32]) -> Result<VideoAsset> {
        self.publish(Some(expected_sha256))
    }

    fn publish(mut self, expected: Option<[u8; 32]>) -> Result<VideoAsset> {
        let pending = self.pending.take().ok_or(CLOSED)?;
        self.check()?;
        if self.bytes < 16 {
            return Err(INVALID_VIDEO);
        }
        pending.commit(self.bytes, expected, || self.check())
    }
}
