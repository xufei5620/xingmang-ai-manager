//! Each private slot is a single atomic JSON document. Keep the compact
//! metadata first: capacity checks read a bounded prefix of every slot, never
//! 500 complete picture payloads. Only the selected slot is fully decoded.

use super::*;
use crate::profile_tx::{directory, standing_io::directory_id};
use crate::{MAX_BYTES, MAX_DIRECTORY_ENTRIES, StorageError, install, local, stage};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;

const STORE: &str = "XingmangRust-Canvas-v1";
const LOCK: &str = ".projects.lock";
const META_LIMIT: usize = 4096;
const PREFIX: &[u8] = b"{\"metadata\":";
const WORKFLOW: &[u8] = b",\"workflow\":";
const INVALID: ProjectError = ProjectError::InvalidRecord;

type Identity = (u64, u64);

#[derive(Serialize)]
struct Record<'a> {
    metadata: &'a Metadata,
    workflow: &'a RawValue,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Metadata {
    version: u8,
    realm: String,
    user_id: u64,
    slot: usize,
    revision: u64,
    project: Option<ProjectDetails>,
    workflow_bytes: usize,
    workflow_sha256: [u8; 32],
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Version {
    pub slot: usize,
    revision: u64,
    file: Identity,
    header_sha256: [u8; 32],
}

pub(super) struct Entry {
    pub version: Version,
    pub details: Option<ProjectDetails>,
}

pub(super) fn counts(entries: &[Entry]) -> ProjectCounts {
    let mut counts = ProjectCounts::default();
    for project in entries.iter().filter_map(|e| e.details.as_ref()) {
        if project.archived_at.is_some() {
            counts.archived += 1;
        } else {
            counts.active += 1;
        }
    }
    counts
}

fn realm(owner: AccountId) -> &'static str {
    match owner.realm() {
        Realm::Xingmang => "xm-account",
        Realm::Legacy => "api-account",
    }
}

fn filename(slot: usize) -> String {
    format!("project-{slot}.json")
}

pub(super) struct Locked<'a> {
    center: &'a ProjectCenter,
    directory: PathBuf,
    identity: Identity,
    lock: File,
}

impl<'a> Locked<'a> {
    pub fn acquire(center: &'a ProjectCenter, create: bool) -> Result<Option<Self>> {
        center.check()?;
        let root = center.base.join(STORE);
        let account = format!("{}-user-{}", realm(center.owner), center.owner.user_id());
        let folder = root.join(&account);
        for dir in [&root, &folder] {
            if !directory(dir, create).map_err(|_| ProjectError::Storage)? {
                return Ok(None);
            }
        }
        let identity = directory_id(&folder).map_err(|_| ProjectError::Storage)?;
        let path = folder.join(LOCK);
        let marker = format!("{STORE}\n{account}");
        if !local::exists(&path)? {
            if fs::read_dir(&folder)?.next().is_some() {
                return Err(INVALID);
            }
            if !create {
                return Ok(None);
            }
            center.check()?;
            match install(stage(&path, marker.as_bytes())?, &path, false) {
                Ok(_) | Err(StorageError::AlreadyExists) => {}
                Err(e) => return Err(e.into()),
            }
        }
        let lock = local::open(&path, false)?;
        lock.try_lock().map_err(|_| ProjectError::Busy)?;
        if local::contents(&lock, marker.len())? != marker.as_bytes() {
            return Err(INVALID);
        }
        let guard = Self {
            center,
            directory: folder,
            identity,
            lock,
        };
        guard.check()?;
        Ok(Some(guard))
    }

    fn check(&self) -> Result<()> {
        self.center.check()?;
        if directory_id(&self.directory).ok() != Some(self.identity)
            || local::identity(&self.lock)?
                != local::identity(&local::open(&self.directory.join(LOCK), false)?)?
        {
            return Err(ProjectError::Stale);
        }
        Ok(())
    }

    pub fn new_id(&self) -> Result<String> {
        // Same random source as recovery drafts. Project names are never paths.
        let temp = tempfile::Builder::new()
            .rand_bytes(32)
            .tempfile_in(&self.directory)?;
        let name = temp.path().file_name().ok_or(INVALID)?;
        let mut bytes = Sha256::digest(name.as_encoded_bytes());
        bytes[6] = bytes[6] & 0x0f | 0x40;
        bytes[8] = bytes[8] & 0x3f | 0x80;
        let value = u128::from_be_bytes(bytes[..16].try_into().map_err(|_| INVALID)?);
        let hex = format!("{value:032x}");
        Ok(format!(
            "{}-{}-{}-{}-{}",
            &hex[..8],
            &hex[8..12],
            &hex[12..16],
            &hex[16..20],
            &hex[20..32]
        ))
    }

    fn inspect(&self, slot: usize, file: &File, bytes: &[u8]) -> Result<(Entry, usize, [u8; 32])> {
        let prefix = &bytes[..bytes.len().min(META_LIMIT)];
        let mut decoder =
            serde_json::Deserializer::from_slice(prefix.strip_prefix(PREFIX).ok_or(INVALID)?)
                .into_iter::<Metadata>();
        let metadata = decoder.next().ok_or(INVALID)?.map_err(|_| INVALID)?;
        let offset = PREFIX.len() + decoder.byte_offset();
        let start = offset + WORKFLOW.len();
        if !prefix[offset..].starts_with(WORKFLOW)
            || metadata.version != 1
            || metadata.realm != realm(self.center.owner)
            || metadata.user_id != self.center.owner.user_id()
            || metadata.slot != slot
            || metadata.revision == 0
            || metadata.workflow_bytes == 0
            || metadata.workflow_bytes > MAX_BYTES
            || file.metadata()?.len() != (start + metadata.workflow_bytes + 1) as u64
        {
            return Err(INVALID);
        }
        if let Some(p) = &metadata.project {
            if !valid_id(&p.id)
                || title(&p.name).as_ref() != Ok(&p.name)
                || p.created_at == 0
                || p.updated_at < p.created_at
                || p.last_opened_at < p.created_at
                || p.archived_at
                    .is_some_and(|t| t < p.created_at || t > p.updated_at)
                || p.preview_asset
                    .as_ref()
                    .is_some_and(|asset| !valid_asset_id(asset.asset_id()))
            {
                return Err(INVALID);
            }
        } else if prefix.get(start..) != Some(b"null}") {
            return Err(INVALID);
        }
        let version = Version {
            slot,
            revision: metadata.revision,
            file: local::identity(file)?,
            header_sha256: Sha256::digest(&prefix[..start]).into(),
        };
        Ok((
            Entry {
                version,
                details: metadata.project,
            },
            start,
            metadata.workflow_sha256,
        ))
    }

    pub fn inventory(&self) -> Result<Vec<Entry>> {
        let mut entries = Vec::new();
        let mut ids = HashSet::new();
        let mut prefix = Vec::with_capacity(META_LIMIT);
        for (i, item) in fs::read_dir(&self.directory)?.enumerate() {
            // An incomplete scan must never authorize a create or restore.
            if i >= MAX_DIRECTORY_ENTRIES {
                return Err(INVALID);
            }
            let item = item?;
            let name = item.file_name();
            let Some(name) = name.to_str() else { continue };
            if !name.to_ascii_lowercase().starts_with("project-") {
                continue;
            }
            let slot = name
                .strip_prefix("project-")
                .and_then(|s| s.strip_suffix(".json"))
                .and_then(|s| s.parse::<usize>().ok())
                .ok_or(INVALID)?;
            if slot >= MAX_DIRECTORY_ENTRIES || filename(slot) != name {
                return Err(INVALID);
            }
            let file = local::open(&item.path(), false)?;
            prefix.clear();
            (&file).take(META_LIMIT as u64).read_to_end(&mut prefix)?;
            let (entry, ..) = self.inspect(slot, &file, &prefix)?;
            if let Some(p) = &entry.details
                && !ids.insert(p.id.clone())
            {
                return Err(INVALID);
            }
            entries.push(entry);
        }
        self.check()?;
        Ok(entries)
    }

    fn verified(&self, expected: &Version) -> Result<(Vec<u8>, usize)> {
        let file = local::open(&self.directory.join(filename(expected.slot)), false)?;
        let bytes = local::contents(&file, MAX_BYTES + META_LIMIT + 1)?;
        let (entry, start, hash) = self.inspect(expected.slot, &file, &bytes)?;
        if entry.version != *expected {
            return Err(ProjectError::Stale);
        }
        if bytes.last() != Some(&b'}') || Sha256::digest(&bytes[start..bytes.len() - 1])[..] != hash
        {
            return Err(INVALID);
        }
        Ok((bytes, start))
    }

    pub fn read(&self, expected: &Version) -> Result<(Box<RawValue>, Board)> {
        let (bytes, start) = self.verified(expected)?;
        let workflow = &bytes[start..bytes.len() - 1];
        // A valid checksum alone does not authorize overwriting a document
        // from a newer app. Keep the exact bytes for metadata-only changes.
        let board = Board::decode(workflow).map_err(|_| ProjectError::InvalidDocument)?;
        let raw = serde_json::from_slice(workflow).map_err(|_| INVALID)?;
        Ok((raw, board))
    }

    pub fn replace(
        &self,
        previous: &Version,
        project: Option<ProjectDetails>,
        workflow: &RawValue,
    ) -> Result<Entry> {
        self.commit(previous.slot, Some(previous), project, workflow, None)
    }

    pub fn commit(
        &self,
        slot: usize,
        previous: Option<&Version>,
        project: Option<ProjectDetails>,
        workflow: &RawValue,
        source: Option<&Version>,
    ) -> Result<Entry> {
        let metadata = Metadata {
            version: 1,
            realm: realm(self.center.owner).to_owned(),
            user_id: self.center.owner.user_id(),
            slot,
            revision: previous
                .map_or(0, |p| p.revision)
                .checked_add(1)
                .ok_or(INVALID)?,
            project,
            workflow_bytes: workflow.get().len(),
            workflow_sha256: Sha256::digest(workflow.get().as_bytes()).into(),
        };
        let bytes = serde_json::to_vec(&Record {
            metadata: &metadata,
            workflow,
        })
        .map_err(|_| INVALID)?;
        self.check()?;
        let path = self.directory.join(filename(slot));
        let staged = stage(&path, &bytes)?;
        let (entry, ..) = self.inspect(slot, staged.as_file(), &bytes)?;
        if let Some(old) = previous {
            self.verified(old)?;
        }
        if let Some(source) = source {
            // A non-cooperating editor may have replaced the source while the
            // inventory was read or the new graph was staged.
            self.check()?;
            if source.slot == slot {
                return Err(ProjectError::Stale);
            }
            self.verified(source)?;
        }
        self.check()?;
        install(staged, &path, previous.is_some())?;
        // Never report success to a session that changed during the rename.
        self.check().map_err(|_| ProjectError::OutcomeUnknown)?;
        Ok(entry)
    }
}
