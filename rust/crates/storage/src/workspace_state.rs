//! Fixed local workspace slots. The host captures the authenticated account
//! when queuing a conversation write and checks the session again before it
//! displays a response. No paths or account aliases come from serialized data.

use crate::profile_tx::{directory, standing_io::directory_id};
use crate::tools::{self, Lock};
use crate::{StorageError, install, local, stage};
use sha2::{Digest, Sha256};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;
use xingmang_account_core::{AccountId, Realm};

#[cfg(test)]
mod tests;

type Result<T> = std::result::Result<T, &'static str>;
type Identity = (u64, u64);
const ROOT: &str = "XingmangRust-Workspace-v1";
const MAIN: &str = "current";
const PREVIOUS: &str = "previous";
const HASH_SIZE: usize = 32;
const INVALID: &str = "工作台记录损坏、版本不受支持或归属不匹配，已保留原文件。";
const UNAVAILABLE: &str = "无法安全读写本地工作台，请检查文件夹、权限和磁盘状态。";
const TOO_LARGE: &str = "工作台记录超过此项允许的大小。";
const CHANGED: &str = "工作台记录已变化，请重新读取后再保存。";
const BUSY: &str = "工作台记录已被占用或无法安全锁定，请稍后再试。";

#[derive(Clone, Copy, Eq, PartialEq)]
pub enum Slot {
    Appearance,
    Detection,
    Tutorial,
    Network,
    Conversation(AccountId),
    KeyReplacement(AccountId),
    Announcements(AccountId),
}

impl Slot {
    fn name(self) -> String {
        match self {
            Self::Appearance => "appearance".into(),
            Self::Detection => "detection".into(),
            Self::Tutorial => "tutorial".into(),
            Self::Network => "network".into(),
            Self::Announcements(account) => {
                let realm = match account.realm() {
                    Realm::Xingmang => "xm-account",
                    Realm::Legacy => "api-account",
                };
                format!("announcements-{realm}-{}", account.user_id())
            }
            Self::KeyReplacement(account) => {
                let realm = match account.realm() {
                    Realm::Xingmang => "xm-account",
                    Realm::Legacy => "api-account",
                };
                format!("key-replacement-{realm}-{}", account.user_id())
            }
            Self::Conversation(account) => {
                let realm = match account.realm() {
                    Realm::Xingmang => "xm-account",
                    Realm::Legacy => "api-account",
                };
                format!("conversation-{realm}-{}", account.user_id())
            }
        }
    }

    fn limit(self) -> usize {
        match self {
            Self::Appearance => 4 * 1024,
            Self::Detection => 512 * 1024,
            Self::Tutorial => 16 * 1024,
            Self::Network => 128,
            Self::KeyReplacement(_) => 4096,
            Self::Announcements(_) => 64 * 1024,
            Self::Conversation(_) => 32 * 1024 * 1024,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Version {
    identity: Identity,
    digest: [u8; HASH_SIZE],
}

struct Record {
    encoded: Vec<u8>,
    payload_len: usize,
    version: Version,
}

impl Record {
    fn payload(&self) -> &[u8] {
        &self.encoded[..self.payload_len]
    }

    fn into_payload(mut self) -> Vec<u8> {
        self.encoded.truncate(self.payload_len);
        self.encoded
    }
}

struct Folder {
    path: PathBuf,
    identity: Identity,
    tag: Vec<u8>,
    limit: usize,
}

impl Folder {
    fn resolve(base: &Path, slot: Slot, create: bool) -> Result<Option<Self>> {
        match local::check_directory(base) {
            Ok(()) => {}
            Err(StorageError::Io(e)) if e.kind() == ErrorKind::NotFound => {
                if !create {
                    return Ok(None);
                }
                // directory() validates the existing parent and creates only this leaf.
                directory(base, true).map_err(|_| UNAVAILABLE)?;
            }
            Err(_) => return Err(UNAVAILABLE),
        }
        let root = base.join(ROOT);
        let name = slot.name();
        let path = root.join(&name);
        for dir in [&root, &path] {
            if !directory(dir, create).map_err(|_| UNAVAILABLE)? {
                return Ok(None);
            }
        }
        Ok(Some(Self {
            identity: directory_id(&path).map_err(|_| UNAVAILABLE)?,
            path,
            tag: format!("XM-WORKSPACE-1\n{name}\n").into_bytes(),
            limit: slot.limit(),
        }))
    }

    fn check(&self) -> Result<()> {
        if directory_id(&self.path).ok() != Some(self.identity) {
            return Err(CHANGED);
        }
        Ok(())
    }

    // Bind both generations to the exact slot even if their files were copied.
    // This checksum detects corruption, not deliberate edits by the same user.
    fn digest(&self, payload: &[u8]) -> [u8; HASH_SIZE] {
        Sha256::new()
            .chain_update(&self.tag)
            .chain_update(payload)
            .finalize()
            .into()
    }

    fn read(&self, name: &str) -> Result<Option<Record>> {
        self.check()?;
        let path = self.path.join(name);
        let file = match local::open(&path, false) {
            Ok(file) => file,
            Err(StorageError::Io(e)) if e.kind() == ErrorKind::NotFound => {
                self.check()?;
                return Ok(None);
            }
            Err(_) => return Err(UNAVAILABLE),
        };
        let length_bound = self.limit + HASH_SIZE + self.tag.len();
        let encoded = local::contents(&file, length_bound).map_err(|error| match error {
            StorageError::TooLarge(_) => TOO_LARGE,
            StorageError::Empty => INVALID,
            _ => UNAVAILABLE,
        })?;
        let signed = encoded.strip_suffix(self.tag.as_slice()).ok_or(INVALID)?;
        let payload_len = signed.len().checked_sub(HASH_SIZE).ok_or(INVALID)?;
        let (payload, checksum) = signed.split_at(payload_len);
        let digest = self.digest(payload);
        if checksum != digest {
            return Err(INVALID);
        }
        let identity = local::identity(&file).map_err(|_| UNAVAILABLE)?;
        tools::same_file(&path, &file).map_err(|_| CHANGED)?;
        self.check()?;
        Ok(Some(Record {
            encoded,
            payload_len,
            version: Version { identity, digest },
        }))
    }

    fn stage_current(&self, bytes: &[u8]) -> Result<NamedTempFile> {
        self.check()?;
        let mut encoded = Vec::with_capacity(bytes.len() + HASH_SIZE + self.tag.len());
        encoded.extend_from_slice(bytes);
        encoded.extend_from_slice(&self.digest(bytes));
        encoded.extend_from_slice(&self.tag);
        stage(&self.path.join(MAIN), &encoded).map_err(|_| UNAVAILABLE)
    }

    fn verify(&self, name: &str, expected: Option<Version>) -> Result<()> {
        if self.read(name)?.map(|record| record.version) != expected {
            return Err(CHANGED);
        }
        Ok(())
    }

    fn publish(
        &self,
        lock: &Lock,
        name: &str,
        expected: Option<Version>,
        next: NamedTempFile,
    ) -> Result<()> {
        self.verify(name, expected)?;
        lock.check(&self.path).map_err(|_| CHANGED)?;
        install(next, &self.path.join(name), expected.is_some()).map_err(|e| match e {
            StorageError::AlreadyExists | StorageError::Conflict => CHANGED,
            _ => UNAVAILABLE,
        })?;
        Ok(())
    }
}

fn read_slot(base: &Path, slot: Slot, name: &str) -> Result<Option<Vec<u8>>> {
    let Some(folder) = Folder::resolve(base, slot, false)? else {
        return Ok(None);
    };
    Ok(folder.read(name)?.map(Record::into_payload))
}

/// Read exactly one file without creating the directory or taking a writer lock.
pub fn load(base: &Path, slot: Slot) -> Result<Option<Vec<u8>>> {
    read_slot(base, slot, MAIN)
}

/// Recovery is explicit. A damaged primary never silently becomes an older chat.
pub fn read_previous(base: &Path, slot: Slot) -> Result<Option<Vec<u8>>> {
    if !matches!(slot, Slot::Conversation(_)) {
        return Ok(None);
    }
    read_slot(base, slot, PREVIOUS)
}

/// Pass None only to create. Updates require the bytes actually read from this
/// slot. A stale or duplicate update never rotates a good backup. All writers for
/// one slot share a lock, including background workers from another process.
pub fn replace(base: &Path, slot: Slot, bytes: &[u8], expected: Option<&[u8]>) -> Result<()> {
    if bytes.len() > slot.limit() || expected.is_some_and(|old| old.len() > slot.limit()) {
        return Err(TOO_LARGE);
    }
    let folder = Folder::resolve(base, slot, expected.is_none())?.ok_or(CHANGED)?;
    let lock = Lock::acquire(&folder.path).map_err(|_| BUSY)?;
    let current = folder.read(MAIN)?;
    if current.as_ref().map(Record::payload) != expected {
        return Err(CHANGED);
    }
    if expected == Some(bytes) {
        return Ok(());
    }
    let source = current.as_ref().map(|record| record.version);
    let next = folder.stage_current(bytes)?;
    if matches!(slot, Slot::Conversation(_))
        && let Some(previous) = current
    {
        let backup = folder.read(PREVIOUS)?.map(|record| record.version);
        let copy =
            stage(&folder.path.join(PREVIOUS), &previous.encoded).map_err(|_| UNAVAILABLE)?;
        drop(previous);
        folder.verify(MAIN, source)?;
        // Publish a recoverable copy first. An interrupted replace leaves the
        // last complete conversation in at least one independently readable file.
        folder.publish(&lock, PREVIOUS, backup, copy)?;
    }
    folder.publish(&lock, MAIN, source, next)
}
