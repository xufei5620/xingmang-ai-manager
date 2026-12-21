//! Stage a desktop package for native inspection. The host chooses the policy,
//! never a URL, ticket, file name or hash. No package is executed here.
mod bucket;
#[cfg(test)]
mod fixtures;
mod stream;
use super::{BAD_SOURCE, NO_TRUST, OFFLINE, SAVE, get_range, run, same_hex};
use crate::desktop_sources::{
    Failure, Identity, PACKAGE_IDLE_TIMEOUT_SECS, Request, Resource, Source, Target,
};
use crate::{Result, running};
pub use bucket::DesktopBucket;
use sha2::{Digest, Sha256, Sha512};
use std::{
    fs::{File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
    time::Duration,
};
use tempfile::{Builder, TempDir};
use tokio::time::timeout;
use xingmang_storage::tools;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DesktopBucketError {
    pub failure: Failure,
    pub message: &'static str,
}
type Checked<T> = std::result::Result<T, DesktopBucketError>;
impl DesktopBucketError {
    fn new(failure: Failure, message: &'static str) -> Self {
        Self { failure, message }
    }
    fn local(message: &'static str) -> Self {
        Self::new(Failure::PermissionDenied, message)
    }
}
impl From<&'static str> for DesktopBucketError {
    fn from(message: &'static str) -> Self {
        let failure = match message {
            crate::CANCELLED => Failure::Cancelled,
            INVALID => Failure::InvalidSignature,
            NO_SPACE => Failure::DiskFull,
            SAVE => Failure::PermissionDenied,
            _ => Failure::Unavailable,
        };
        Self::new(failure, message)
    }
}

pub struct DesktopArchive {
    work: TempDir,
    target: Target,
    source: Source,
    sha512: Option<String>,
    package: PathBuf,
    pub version: Option<String>,
    pub bytes: u64,
    pub sha256: [u8; 32],
}
impl DesktopArchive {
    pub fn target(&self) -> Target {
        self.target
    }
    pub fn source(&self) -> Source {
        self.source
    }
    pub fn sha512(&self) -> Option<&str> {
        self.sha512.as_deref()
    }
    pub fn path(&self) -> &Path {
        &self.package
    }
    pub fn directory(&self) -> &Path {
        self.work.path()
    }
    pub fn close(self) -> Result<()> {
        self.work
            .close()
            .map_err(|_| "临时目录清理失败，文件可能正在被占用。")
    }
}

pub(super) async fn response(req: &mut Request) -> Result<reqwest::Response> {
    stream::official(&stream::Network, req, None).await
}

const INVALID: &str = "桌面安装包与下载清单不一致。";
const NO_SPACE: &str = "安装盘空间不足，请腾出空间后再试。";
fn write_error(error: std::io::Error) -> &'static str {
    if error.kind() == std::io::ErrorKind::StorageFull {
        NO_SPACE
    } else {
        SAVE
    }
}
struct Sink {
    file: File,
    bytes: u64,
    expected: u64,
    sha: Sha256,
    large: Option<Sha512>,
}
impl Sink {
    fn push(&mut self, chunk: &[u8]) -> Result<()> {
        let next = self
            .bytes
            .checked_add(chunk.len() as u64)
            .filter(|n| *n <= self.expected)
            .ok_or(INVALID)?;
        self.file.write_all(chunk).map_err(write_error)?;
        self.sha.update(chunk);
        if let Some(hash) = self.large.as_mut() {
            hash.update(chunk);
        }
        self.bytes = next;
        Ok(())
    }
    fn finish(self, hash: Option<&str>, large: Option<&str>) -> Result<[u8; 32]> {
        let digest: [u8; 32] = self.sha.finalize().into();
        if self.bytes != self.expected
            || hash.is_some_and(|expected| !same_hex(&digest, expected))
            || !match (self.large, large) {
                (None, None) => true,
                (Some(hash), Some(expected)) => same_hex(&hash.finalize(), expected),
                _ => false,
            }
        {
            return Err(INVALID);
        }
        Ok(digest)
    }
}

/// Only the checked internally-constructed object or manufacturer request
/// outlives an attempt. A signed URL must never become an archive field.
enum Endpoint<'a> {
    Official(Request),
    Bucket {
        client: &'a DesktopBucket<'a>,
        object: &'a crate::buckets::Artifact,
        source: Source,
    },
}
struct Package<'a> {
    target: Target,
    endpoint: Endpoint<'a>,
    version: Option<String>,
    sha256: Option<String>,
    sha512: Option<String>,
}

fn destination(target: Target, source: Source) -> (&'static str, &'static str, u64) {
    match target.identity() {
        Identity::GoogleNsis { .. } => ("xm-desktop-", "setup.exe", 0),
        Identity::CodexMsix { .. } | Identity::ClaudeMsix { .. } => {
            ("xm-desktop-", "package.msix", 0)
        }
        Identity::MacBundle {
            bucket_installer_signer,
            ..
        } => {
            let name = if source != Source::Official && bucket_installer_signer.is_some() {
                "package.pkg"
            } else {
                "package.zip"
            };
            ("xm-mac-", name, 6_u64 * 1024 * 1024 * 1024)
        }
    }
}

impl Package<'_> {
    fn stage(
        mut self,
        network: &impl stream::Http,
        staging: &Path,
        cancel: &AtomicBool,
        tick: &mut dyn FnMut(u64, u64),
    ) -> Checked<DesktopArchive> {
        running(cancel)?;
        tools::check_directory(staging).map_err(DesktopBucketError::local)?;
        let (source, limit) = match &self.endpoint {
            Endpoint::Official(request) => (Source::Official, request.max_bytes),
            Endpoint::Bucket { source, object, .. } => (*source, object.bytes),
        };
        let (prefix, name, extra) = destination(self.target, source);
        crate::space::preflight_archive(staging, limit.saturating_add(extra))
            .map_err(|s| DesktopBucketError::new(Failure::DiskFull, s))?;
        let mut builder = Builder::new();
        builder.prefix(prefix);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let work = builder.tempdir_in(staging).map_err(write_error)?;
        tools::check_directory(work.path()).map_err(DesktopBucketError::local)?;
        let path = work.path().join(name);
        let (bytes, digest) = self.transfer(network, &path, cancel, tick)?;
        running(cancel)?;
        Ok(DesktopArchive {
            work,
            target: self.target,
            source,
            sha512: self.sha512,
            package: path,
            version: self.version,
            bytes,
            sha256: digest,
        })
    }
}

pub fn download_desktop(
    target: Target,
    macos: Option<&str>,
    request_id: Option<&str>,
    staging: &Path,
    cancel: &AtomicBool,
    tick: impl FnMut(u64, u64),
) -> Result<DesktopArchive> {
    download_desktop_checked(target, macos, request_id, staging, cancel, tick)
        .map_err(|error| error.message)
}

/// Same official-only path as download_desktop, retaining the stop/fallback
/// distinction for the caller's desktop_sources::Plan.
pub fn download_desktop_checked(
    target: Target,
    macos: Option<&str>,
    request_id: Option<&str>,
    staging: &Path,
    cancel: &AtomicBool,
    mut tick: impl FnMut(u64, u64),
) -> Checked<DesktopArchive> {
    running(cancel)?;
    tools::check_directory(staging).map_err(DesktopBucketError::local)?;
    let request = target.official(macos, request_id)?;
    let (request, version, sha256, sha512) = match request.kind {
        Resource::Manifest => {
            let release = super::desktop_release(target, macos, request_id, cancel)?;
            (
                release.package,
                Some(release.version),
                release.sha256,
                release.sha512,
            )
        }
        Resource::Package => (request, None, None, None),
    };
    Package {
        target,
        endpoint: Endpoint::Official(request),
        version,
        sha256,
        sha512,
    }
    .stage(&stream::Network, staging, cancel, &mut tick)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sink() -> Sink {
        Sink {
            file: tempfile::tempfile().unwrap(),
            bytes: 0,
            expected: 3,
            sha: Sha256::new(),
            large: Some(Sha512::new()),
        }
    }
    #[test]
    fn reject_truncated_extended_or_wrong_release_before_inspection() {
        let mut truncated = sink();
        truncated.push(b"ab").unwrap();
        assert_eq!(truncated.finish(None, None), Err(INVALID));
        let mut extra = sink();
        assert_eq!(extra.push(b"abcd"), Err(INVALID));
        assert_eq!(extra.file.metadata().unwrap().len(), 0);
        let mut wrong = sink();
        wrong.push(b"abc").unwrap();
        assert_eq!(wrong.finish(None, Some("zero")), Err(INVALID));
        let mut mismatch = sink();
        mismatch.push(b"abc").unwrap();
        assert_eq!(mismatch.finish(None, None), Err(INVALID));
    }
    #[test]
    fn complete_release_matches_both_digests() {
        let mut valid = sink();
        valid.push(b"ab").unwrap();
        valid.push(b"c").unwrap();
        let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
        let small = Sha256::digest(b"abc");
        let big = Sha512::digest(b"abc");
        let result = valid.finish(Some(&hex(&small)), Some(&hex(&big))).unwrap();
        assert_eq!(&result[..], &small[..]);
    }
    #[test]
    fn cancellation_before_start_leaves_staging_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let t = Target::new(crate::Tool::CodexDesktop, "windows", "x64").unwrap();
        let stopped = AtomicBool::new(true);
        assert!(matches!(
            download_desktop(t, None, None, dir.path(), &stopped, |_, _| panic!()),
            Err(crate::CANCELLED)
        ));
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);
    }
}
