//! The original is immutable. A single index rename publishes all metadata.
//! A stopped write can leave an unindexed original, never a partial listing.
//! Retry may reuse that file only after byte-for-byte verification.
use super::*;
use crate::profile_tx::{directory, standing_io::directory_id};
use crate::tools::{self, Lock};
use crate::{StorageError, backup::Backup, install, local, stage};
use serde::{Deserialize, Serialize};
use std::io::ErrorKind;

pub(super) const SHARDS: u8 = 16;
const MAX_SHARD: usize = 16 * 1024 * 1024;
const MIN_FREE: u64 = 200 * 1024 * 1024;
const STORE: &str = "XingmangRust-Assets-v1";
type Identity = (u64, u64);

/// A listing cache hint only. Opening an image always verifies the digest.
pub(super) type Stamp = (Identity, std::time::SystemTime);

fn stamp(file: &std::fs::File) -> Option<Stamp> {
    Some((
        local::identity(file).ok()?,
        file.metadata().ok()?.modified().ok()?,
    ))
}

pub(super) struct Pending<'a> {
    path: PathBuf,
    directory: Identity,
    file: Option<tempfile::NamedTempFile>,
    bytes: &'a [u8],
}

impl Pending<'_> {
    fn commit(self) -> Result<()> {
        let parent = local::parent(&self.path).map_err(|_| CHANGED)?;
        if directory_id(parent).ok() != Some(self.directory) {
            return Err(CHANGED);
        }
        if let Some(file) = self.file {
            install(file, &self.path, false).map_err(|_| CHANGED)?;
        }
        let file = local::open(&self.path, false).map_err(|_| UNAVAILABLE)?;
        if local::contents(&file, self.bytes.len()).map_err(|_| INVALID)? != self.bytes {
            return Err(INVALID);
        }
        tools::same_file(&self.path, &file).map_err(|_| CHANGED)
    }
}

pub(super) fn shard_id(id: &str) -> u8 {
    // The ID is a validated, uniformly distributed base64url digest.
    id.as_bytes()[0] % SHARDS
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Catalog {
    version: u8,
    owner: String,
    shard: u8,
    revision: u64,
    pub rows: Vec<Details>,
}

pub(super) struct Shard {
    pub data: Catalog,
    before: Option<(Identity, Vec<u8>)>,
}

impl Shard {
    pub fn find(&self, id: &str, project: Option<&str>) -> Option<usize> {
        self.data
            .rows
            .iter()
            .position(|a| a.id == id && a.project_id.as_deref() == project)
    }

    pub fn observed(&self, item: &Details) -> Result<usize> {
        self.find(&item.id, item.project_id.as_deref())
            .filter(|i| &self.data.rows[*i] == item)
            .ok_or(CHANGED)
    }

    fn encode(&mut self) -> Result<Vec<u8>> {
        self.data.revision = self.data.revision.checked_add(1).ok_or(INVALID)?;
        let bytes = serde_json::to_vec(&self.data).map_err(|_| INVALID)?;
        if bytes.len() > MAX_SHARD {
            return Err(FULL);
        }
        Ok(bytes)
    }
}

pub(super) struct Folder {
    pub path: PathBuf,
    pub identity: Identity,
    name: String,
    account: AccountId,
}

impl Folder {
    pub fn resolve(base: &Path, account: AccountId, create: bool) -> Result<Option<Self>> {
        match local::check_directory(base) {
            Ok(()) => {}
            Err(StorageError::Io(e)) if e.kind() == ErrorKind::NotFound => {
                if !create {
                    return Ok(None);
                }
                directory(base, true).map_err(|_| UNAVAILABLE)?;
            }
            Err(_) => return Err(UNAVAILABLE),
        }
        let realm = match account.realm() {
            Realm::Xingmang => "xm-account",
            Realm::Legacy => "api-account",
        };
        let name = format!("{realm}-user-{}", account.user_id());
        let root = base.join(STORE);
        let path = root.join(&name);
        for dir in [&root, &path] {
            if !directory(dir, create).map_err(|_| UNAVAILABLE)? {
                return Ok(None);
            }
        }
        let identity = directory_id(&path).map_err(|_| UNAVAILABLE)?;
        Ok(Some(Self {
            path,
            identity,
            name,
            account,
        }))
    }

    pub fn check(&self) -> Result<()> {
        if directory_id(&self.path).ok() != Some(self.identity) {
            return Err(CHANGED);
        }
        Ok(())
    }

    pub fn lock(&self) -> Result<Lock> {
        self.check()?;
        let lock = Lock::acquire(&self.path).map_err(|_| BUSY)?;
        self.check()?;
        Ok(lock)
    }

    fn index(&self, shard: u8) -> PathBuf {
        self.path.join(format!("index-{shard:x}.json"))
    }

    pub fn scope(&self, project: Option<&str>) -> PathBuf {
        self.path.join(project.unwrap_or("global"))
    }

    pub fn blob(&self, item: &Details) -> PathBuf {
        self.scope(item.project_id.as_deref())
            .join(format!("{}.media", item.id))
    }

    fn current(&self, n: u8) -> Result<Option<(Identity, Vec<u8>)>> {
        self.check()?;
        let path = self.index(n);
        let file = match local::open(&path, false) {
            Ok(file) => file,
            Err(StorageError::Io(e)) if e.kind() == ErrorKind::NotFound => {
                // A missing primary beside a managed backup requires recovery.
                if local::exists(&crate::backup_path(&path)).map_err(|_| INVALID)? {
                    return Err(INVALID);
                }
                return Ok(None);
            }
            Err(_) => return Err(UNAVAILABLE),
        };
        let bytes = local::contents(&file, MAX_SHARD).map_err(|_| INVALID)?;
        let identity = local::identity(&file).map_err(|_| CHANGED)?;
        tools::same_file(&path, &file).map_err(|_| CHANGED)?;
        self.check()?;
        Ok(Some((identity, bytes)))
    }

    pub fn read(&self, n: u8) -> Result<Shard> {
        let before = self.current(n)?;
        let data = if let Some((_, raw)) = &before {
            let data: Catalog = serde_json::from_slice(raw).map_err(|_| INVALID)?;
            if data.owner != self.name
                || data.version != 1
                || data.shard != n
                || data.revision == 0
                || data.rows.len() > MAX_ASSETS
            {
                return Err(INVALID);
            }
            let mut seen = HashSet::new();
            for row in &data.rows {
                if !row.valid()
                    || shard_id(&row.id) != n
                    || !seen.insert((&row.id, &row.project_id))
                {
                    return Err(INVALID);
                }
            }
            data
        } else {
            Catalog {
                version: 1,
                owner: self.name.clone(),
                shard: n,
                revision: 0,
                rows: vec![],
            }
        };
        Ok(Shard { data, before })
    }

    pub fn capacity(&self) -> Result<Capacity> {
        let mut capacity = Capacity::default();
        for n in 0..SHARDS {
            let shard = self.read(n)?;
            for row in &shard.data.rows {
                capacity.entries += 1;
                capacity.bytes += row.bytes as u64;
                capacity.trashed += usize::from(row.deleted_at.is_some());
                capacity.latest = capacity.latest.max(row.updated_at);
            }
            if capacity.entries > MAX_ASSETS {
                return Err(INVALID);
            }
        }
        Ok(capacity)
    }

    pub fn preflight(&self, project: Option<&str>) -> Result<()> {
        let lock = self.lock()?;
        if self.capacity()?.entries >= MAX_ASSETS {
            return Err(FULL);
        }
        let scope = self.scope(project);
        directory(&scope, true).map_err(|_| UNAVAILABLE)?;
        tools::check_directory(&scope).map_err(|_| UNAVAILABLE)?;
        // As in the paid generation gate, an unavailable disk reading does
        // not replace a real, exclusive create/write/sync probe.
        if xingmang_volume::available(&scope).is_ok_and(|n| n < MIN_FREE) {
            return Err("图片保存位置的可用空间少于 200 MB，请清理后再试。");
        }
        let probe = stage(&scope.join("probe"), b"XM-ASSET-PROBE").map_err(|_| UNAVAILABLE)?;
        tools::same_file(probe.path(), probe.as_file()).map_err(|_| CHANGED)?;
        probe.close().map_err(|_| UNAVAILABLE)?;
        lock.check(&self.path).map_err(|_| CHANGED)?;
        self.check()
    }

    pub fn available(&self, item: &Details) -> bool {
        let Ok(file) = local::open(&self.blob(item), false) else {
            return false;
        };
        if file.metadata().map(|m| m.len()).ok() != Some(item.bytes as u64) {
            return false;
        }
        // Never decode a whole library to get one page. Verify small images
        // and changed file identities directly, including equal-size swaps.
        if item.bytes > 4096 && item.stamp.is_some() && stamp(&file) == item.stamp {
            return true;
        }
        local::contents(&file, item.bytes)
            .is_ok_and(|bytes| model::asset_id(&self.path, self.account, &bytes) == item.id)
    }

    pub fn picture(&self, item: &Details) -> Result<Picture> {
        self.check()?;
        let path = self.blob(item);
        let file = local::open(&path, false).map_err(|_| MISSING)?;
        let bytes = local::contents(&file, item.bytes).map_err(|_| INVALID)?;
        tools::same_file(&path, &file).map_err(|_| CHANGED)?;
        let p = Picture::decode(bytes).map_err(|_| INVALID)?;
        if !item.matches_image(&p)
            || model::asset_id(&self.path, self.account, p.original()) != item.id
        {
            return Err(INVALID);
        }
        self.check()?;
        Ok(p)
    }

    pub fn stage_image<'a>(&self, item: &mut Details, p: &'a Picture) -> Result<Pending<'a>> {
        self.check()?;
        let scope = self.scope(item.project_id.as_deref());
        directory(&scope, true).map_err(|_| UNAVAILABLE)?;
        let origin = directory_id(&scope).map_err(|_| UNAVAILABLE)?;
        let path = self.blob(item);
        let file = if !local::exists(&path).map_err(|_| UNAVAILABLE)? {
            let file = stage(&path, p.original()).map_err(|_| UNAVAILABLE)?;
            item.stamp = stamp(file.as_file());
            Some(file)
        } else {
            let file = local::open(&path, false).map_err(|_| UNAVAILABLE)?;
            if local::contents(&file, item.bytes).map_err(|_| INVALID)? != p.original() {
                return Err(INVALID);
            }
            item.stamp = stamp(&file);
            None
        };
        Ok(Pending {
            path,
            directory: origin,
            file,
            bytes: p.original(),
        })
    }

    pub fn publish(
        &self,
        lib: &AssetLibrary,
        lock: &Lock,
        mut shard: Shard,
        original: Option<Pending<'_>>,
    ) -> Result<()> {
        let n = shard.data.shard;
        let path = self.index(n);
        let verify = || -> Result<()> {
            lib.check()?;
            self.check()?;
            lock.check(&self.path).map_err(|_| CHANGED)
        };
        verify()?;
        let next = stage(&path, &shard.encode()?).map_err(|_| UNAVAILABLE)?;
        if self.current(n)? != shard.before {
            return Err(CHANGED);
        }
        if let Some((_, bytes)) = &shard.before {
            verify()?;
            let mut backup = Backup::lock(&path).map_err(|_| CHANGED)?;
            backup.rotate(bytes).map_err(|_| CHANGED)?;
        }
        if let Some(pending) = original {
            verify()?;
            pending.commit()?;
        }
        if self.current(n)? != shard.before {
            return Err(CHANGED);
        }
        verify()?;
        install(next, &path, shard.before.is_some()).map_err(|_| CHANGED)?;
        Ok(())
    }
}
