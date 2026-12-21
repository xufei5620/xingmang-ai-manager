//! Keep each project independently recoverable. The migration marker has
//! no authority over the list of projects. A checked, rotating backup holds
//! the last replaced document without leaving one backup per removed key.
use super::transfer::Known;
use super::*;
use crate::profile_tx::{directory, standing_io::directory_id};
use crate::tools::{self, Lock};
use crate::{StorageError, backup::Backup, install, local, stage};
use serde_json::value::RawValue;
use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::time::Duration;

const MAX_ENTRIES: usize = 1024;
const INDEX: &str = "index.json";
const SCOPE_FULL: &str = "保存视频工程的账号已达 64 个，无法新建账号目录。";
const MARKER: &[u8] = br#"{"version":1,"migrated":true}"#;
type Identity = (u64, u64);
type Digest32 = [u8; 32];

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Stamp {
    directory: Identity,
    file: Identity,
    digest: Digest32,
    pub legacy: Option<Digest32>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record<'a> {
    version: u8,
    scope: &'a str,
    key: &'a str,
    legacy: Option<Digest32>,
    digest: Digest32,
    #[serde(borrow)]
    content: &'a RawValue,
}

pub(super) fn root(store: &StoryboardStore, create: bool) -> Result<Option<PathBuf>> {
    store.check()?;
    match local::check_directory(&store.base) {
        Ok(()) => (),
        Err(StorageError::Io(e)) if e.kind() == ErrorKind::NotFound => {
            if !create {
                return Ok(None);
            }
            directory(&store.base, true).map_err(|_| IO)?;
        }
        Err(_) => return Err(IO),
    }
    let root = store.base.join(ROOT);
    if !directory(&root, create).map_err(|_| IO)? {
        return Ok(None);
    }
    store.check()?;
    Ok(Some(root))
}

fn lock(folder: &Path) -> Result<Lock> {
    // Old-window saves and background receipts are short but may overlap.
    for ms in [10, 30, 100, 300] {
        if let Ok(guard) = Lock::acquire(folder) {
            return Ok(guard);
        }
        std::thread::sleep(Duration::from_millis(ms));
    }
    Lock::acquire(folder).map_err(|_| BUSY)
}

fn make_scope(store: &StoryboardStore, root: &Path, folder: &Path) -> Result<()> {
    let guard = lock(root)?;
    if directory(folder, false).map_err(|_| IO)? {
        return Ok(());
    }
    let mut count = 0;
    for (i, entry) in fs::read_dir(root).map_err(|_| IO)?.enumerate() {
        if i >= MAX_ENTRIES {
            return Err(SCOPE_FULL);
        }
        let entry = entry.map_err(|_| IO)?;
        if entry.file_type().map_err(|_| IO)?.is_dir() {
            count += 1;
            if count >= MAX_SCOPES {
                return Err(SCOPE_FULL);
            }
        }
    }
    guard.check(root).map_err(|_| CHANGED)?;
    store.check()?;
    directory(folder, true).map_err(|_| IO)?;
    guard.check(root).map_err(|_| CHANGED)
}

fn snapshot(path: &Path) -> Result<(Identity, Vec<u8>)> {
    let file = local::open(path, false).map_err(|_| IO)?;
    let bytes = match local::contents(&file, MAX_FILE_BYTES) {
        Ok(b) => b,
        Err(StorageError::Empty) => vec![],
        Err(StorageError::TooLarge(_)) => return Err(LARGE),
        Err(_) => return Err(IO),
    };
    let identity = local::identity(&file).map_err(|_| CHANGED)?;
    tools::same_file(path, &file).map_err(|_| CHANGED)?;
    Ok((identity, bytes))
}

/// The contents of invalid files also matter. A repair, a rename or a
/// same-size rewrite after preview must invalidate the confirmation.
#[derive(Default, PartialEq, Eq)]
pub(super) struct Inventory {
    directory: Option<Identity>,
    index: Option<(Identity, Digest32)>,
    files: BTreeMap<String, (Identity, Digest32)>,
    pub known: Known,
    pub total: usize,
}

impl Inventory {
    pub fn missing(&self) -> bool {
        self.directory.is_none()
    }
}

fn encode(scope: &str, key: &str, payload: &str, legacy: Option<Digest32>) -> Result<Vec<u8>> {
    serde_json::to_vec(&Record {
        version: 1,
        scope,
        key,
        legacy,
        digest: Sha256::digest(payload.as_bytes()).into(),
        content: serde_json::from_str(payload).map_err(|_| INVALID)?,
    })
    .map_err(|_| INVALID)
}

pub(super) fn import_size(scope: &str, item: &Item) -> Result<usize> {
    Ok(encode(scope, &item.id, &item.transfer()?.content, None)?.len())
}

pub(super) struct Locked<'a> {
    store: &'a StoryboardStore,
    path: PathBuf,
    scope: String,
    identity: Identity,
    lock: Option<Lock>,
    index: Option<(Identity, Digest32)>,
    sizes: BTreeMap<String, usize>,
    total: usize,
    pub migrated: bool,
}

impl<'a> Locked<'a> {
    pub fn open(store: &'a StoryboardStore, create: bool) -> Result<Option<Self>> {
        Self::scan(store, create, true)
    }

    /// A preview must not even create a lock file. Never return a writable
    /// handle from this path. Confirmation takes the normal account lock.
    pub fn preview(store: &'a StoryboardStore) -> Result<Inventory> {
        match Self::scan(store, false, false)? {
            Some(view) => view.inventory(),
            None => Ok(Inventory::default()),
        }
    }

    fn scan(store: &'a StoryboardStore, create: bool, acquire: bool) -> Result<Option<Self>> {
        let Some(root) = root(store, create)? else {
            return Ok(None);
        };
        let scope = store.scope();
        let path = root.join(&scope);
        if !directory(&path, false).map_err(|_| IO)? {
            if !create {
                return Ok(None);
            }
            make_scope(store, &root, &path)?;
        }
        let identity = directory_id(&path).map_err(|_| IO)?;
        let mut locked = Self {
            lock: acquire.then(|| lock(&path)).transpose()?,
            index: None,
            store,
            scope,
            path,
            identity,
            sizes: BTreeMap::new(),
            total: 0,
            migrated: false,
        };
        locked.check()?;
        for (i, entry) in fs::read_dir(&locked.path).map_err(|_| IO)?.enumerate() {
            if i >= MAX_ENTRIES {
                return Err(INVALID);
            }
            let entry = entry.map_err(|_| IO)?;
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            if name == INDEX {
                let (id, bytes) = snapshot(&entry.path())?;
                locked.index = Some((id, Sha256::digest(&bytes).into()));
                // A damaged migration marker must not hide independently
                // valid films. It is never replaced without verification.
                locked.migrated = bytes == MARKER;
                locked.total += bytes.len();
            } else if let Some(key) = name
                .strip_prefix("p-")
                .and_then(|s| s.strip_suffix(".json"))
                .filter(|id| valid_key(id))
            {
                let length = local::entry_metadata(&entry).map_err(|_| IO)?.len();
                if length > MAX_FILE_BYTES as u64 {
                    return Err(LARGE);
                }
                if locked.sizes.insert(key.into(), length as usize).is_some()
                    || locked.sizes.len() > MAX_PROJECTS
                {
                    return Err(INVALID);
                }
                locked.total += length as usize;
            }
            if locked.total > MAX_TOTAL_BYTES {
                return Err(LARGE);
            }
        }
        locked.check()?;
        Ok(Some(locked))
    }

    pub fn keys(&self) -> impl Iterator<Item = &str> {
        self.sizes.keys().map(String::as_str)
    }
    pub fn count(&self) -> usize {
        self.sizes.len()
    }
    pub fn contains(&self, key: &str) -> bool {
        self.sizes.contains_key(key)
    }

    pub fn check(&self) -> Result<()> {
        self.store.check()?;
        if directory_id(&self.path).ok() != Some(self.identity) {
            return Err(CHANGED);
        }
        if let Some(lock) = &self.lock {
            lock.check(&self.path).map_err(|_| CHANGED)?;
        }
        Ok(())
    }

    fn file(&self, key: &str) -> Result<PathBuf> {
        if !valid_key(key) {
            return Err(INVALID);
        }
        Ok(self.path.join(format!("p-{key}.json")))
    }

    fn decode(&self, key: &str, identity: Identity, bytes: &[u8]) -> Option<Item> {
        let record: Record<'_> = serde_json::from_slice(bytes).ok()?;
        if record.version != 1
            || record.scope != self.scope
            || record.key != key
            || Sha256::digest(record.content.get().as_bytes())[..] != record.digest
        {
            return None;
        }
        let mut item = Item::restore(key, record.content.get())?;
        item.observed = Some(Stamp {
            directory: self.identity,
            file: identity,
            digest: Sha256::digest(bytes).into(),
            legacy: record.legacy,
        });
        Some(item)
    }

    fn read(&self, key: &str) -> Result<(Identity, Vec<u8>)> {
        self.check()?;
        let (id, bytes) = snapshot(&self.file(key)?)?;
        if self.sizes.get(key) != Some(&bytes.len()) {
            return Err(CHANGED);
        }
        Ok((id, bytes))
    }

    pub fn load(&self, key: &str) -> Result<Option<Item>> {
        let (id, bytes) = self.read(key)?;
        Ok(self.decode(key, id, &bytes))
    }

    pub fn inventory(&self) -> Result<Inventory> {
        let mut view = Inventory {
            directory: Some(self.identity),
            index: self.index,
            total: self.total,
            ..Default::default()
        };
        for key in self.keys() {
            let (id, bytes) = self.read(key)?;
            let fingerprint = self
                .decode(key, id, &bytes)
                .map(|item| item.fingerprint())
                .transpose()?;
            view.known.insert(key.to_owned(), fingerprint);
            view.files
                .insert(key.to_owned(), (id, Sha256::digest(&bytes).into()));
        }
        self.check()?;
        Ok(view)
    }

    pub fn matches(&self, preview: &Inventory) -> Result<bool> {
        if preview.missing() {
            // The caller checked absence before allocating this directory.
            return Ok(self.index.is_none() && self.sizes.is_empty());
        }
        Ok(self.inventory()? == *preview)
    }

    pub fn observed(&self, item: &Item) -> Result<Item> {
        if !self.contains(&item.id) || item.observed.is_none() {
            return Err(CHANGED);
        }
        let current = self.load(&item.id)?.ok_or(INVALID)?;
        if current.observed != item.observed {
            return Err(CHANGED);
        }
        Ok(current)
    }

    fn verify(&self, path: &Path, stamp: Option<&Stamp>) -> Result<Option<Vec<u8>>> {
        self.check()?;
        if let Some(stamp) = stamp {
            let (id, bytes) = snapshot(path)?;
            if self.identity != stamp.directory
                || id != stamp.file
                || Sha256::digest(&bytes)[..] != stamp.digest
            {
                return Err(CHANGED);
            }
            Ok(Some(bytes))
        } else if local::exists(path).map_err(|_| IO)? {
            Err(CHANGED)
        } else {
            Ok(None)
        }
    }

    fn prepare(&self, path: &Path, stamp: Option<&Stamp>) -> Result<()> {
        self.lock.as_ref().ok_or(CHANGED)?;
        if let Some(previous) = self.verify(path, stamp)? {
            let mut backup = Backup::lock(&self.path.join("previous")).map_err(|_| CHANGED)?;
            backup.rotate(&previous).map_err(|_| IO)?;
            self.verify(path, stamp)?;
        }
        self.check()
    }

    pub fn publish(&mut self, mut item: Item, legacy: Option<Digest32>) -> Result<Item> {
        item.validate()?;
        let path = self.file(&item.id)?;
        if item.is_saved() != self.contains(&item.id) {
            return Err(CHANGED);
        }
        if !item.is_saved() && self.count() >= MAX_PROJECTS {
            return Err(FULL);
        }
        let payload = item.transfer()?.content;
        let bytes = encode(&self.scope, &item.id, &payload, legacy)?;
        let total =
            self.total - self.sizes.get(&item.id).copied().unwrap_or_default() + bytes.len();
        if bytes.len() > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES {
            return Err(LARGE);
        }
        self.check()?;
        let next = stage(&path, &bytes).map_err(|_| IO)?;
        let (file, staged) = snapshot(next.path())?;
        if file != local::identity(next.as_file()).map_err(|_| IO)? || staged != bytes {
            return Err(CHANGED);
        }
        let read_back = self.decode(&item.id, file, &staged).ok_or(INVALID)?;
        if read_back.transfer()?.content != payload {
            return Err(INVALID);
        }
        self.prepare(&path, item.observed.as_ref())?;
        let installed = install(next, &path, item.is_saved()).map_err(|_| IO)?;
        tools::same_file(&path, &installed).map_err(|_| COMMITTED)?;
        self.sizes.insert(item.id.clone(), bytes.len());
        self.total = total;
        item.observed = read_back.observed;
        self.check().map_err(|_| COMMITTED)?;
        Ok(item)
    }

    pub fn remove(&self, item: &Item) -> Result<()> {
        self.observed(item)?;
        let path = self.file(&item.id)?;
        self.prepare(&path, item.observed.as_ref())?;
        fs::remove_file(path).map_err(|_| IO)?;
        self.check().map_err(|_| COMMITTED)
    }

    pub fn mark_migrated(&self) -> Result<()> {
        if self.total + MARKER.len() > MAX_TOTAL_BYTES {
            return Err(LARGE);
        }
        let path = self.path.join(INDEX);
        self.check()?;
        let marker = stage(&path, MARKER).map_err(|_| IO)?;
        self.prepare(&path, None)?;
        install(marker, &path, false).map_err(|_| IO)?;
        self.check().map_err(|_| COMMITTED)
    }
}
