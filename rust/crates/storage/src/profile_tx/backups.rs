//! Read-only previews and immutable manual copies of isolated CLI profiles.
//! The ordinary transaction remains responsible for the pre-restore snapshot.

use super::*;
use standing_io::directory_id;
use std::time::{SystemTime, UNIX_EPOCH};

mod archive;
use archive::{Key, MAX_MANUAL, manual_keys};

const PENDING: &str = "试用配置有未完成的写入，请先检查配置和备份。";
const UNSUPPORTED: &str = "这项工具不支持管理试用配置备份。";
const UNCHANGED: &str = "这份备份与当前试用配置相同，无需恢复。";
const FULL: &str = "试用配置的手动备份已达上限，已保留所有备份。";
const READBACK: &str = "手动备份已写入，但回读未通过，请刷新并检查备份。";

/// Opaque, short-lived selection. In particular, selecting "previous" must
/// never silently select a newer generation after a concurrent save.
#[derive(Clone, Copy, Eq, PartialEq, Hash)]
pub struct BackupId {
    key: Key,
    stamp: [u8; 32],
}

impl std::fmt::Debug for BackupId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("BackupId(..)")
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BackupReason {
    Manual,
    Previous,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct BackupSummary {
    pub id: BackupId,
    pub reason: BackupReason,
    pub created_at_ms: Option<u64>,
    pub file_count: usize,
    pub existing_file_count: usize,
    pub total_size: usize,
    pub valid: bool,
    pub error: Option<&'static str>,
    pub can_restore: bool,
    /// A valid copy may match the current profile or have read-only targets.
    pub restore_blocked: Option<&'static str>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BackupFile {
    Main,
    Auth,
    OriginalMain,
    OriginalAuth,
    SourceMarker,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BackupAction {
    Keep,
    Create,
    Replace,
    Remove,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct BackupChange {
    pub file: BackupFile,
    pub action: BackupAction,
    /// An empty file has size Some(0). None means the file did not exist.
    pub current_size: Option<usize>,
    pub backup_size: Option<usize>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BackupPreview {
    pub summary: BackupSummary,
    pub changes: Vec<BackupChange>,
}

/// A confirmation pins both generations without retaining any configuration
/// bytes. It is consumed once, and cannot be redirected to another store.
pub struct BackupRestore {
    preview: BackupPreview,
    expected: SnapshotPin,
}

fn millis(time: SystemTime) -> Option<u64> {
    time.duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

fn eligible(snapshot: &Snapshot, target: Contents<'_>) -> Result<()> {
    let current = snapshot.group(MAIN);
    if current == target {
        return Err(UNCHANGED);
    }
    // A new recovery set has to be writable too. Never probe by creating a
    // file. Actual directory permissions are checked again when staging.
    let marker = manifest(snapshot.owner.kind, current);
    let desired = current
        .into_iter()
        .chain([Some(marker.as_bytes())])
        .chain(target);
    for (index, (path, next)) in snapshot.owner.paths().into_iter().zip(desired).enumerate() {
        if let Some(path) = path
            && snapshot.content(index).is_some()
            && snapshot.content(index) != next
        {
            writable(&path)?;
        }
    }
    Ok(())
}

fn preview(summary: BackupSummary, snapshot: &Snapshot, target: Contents<'_>) -> BackupPreview {
    use BackupFile::*;
    let mut changes = Vec::new();
    for (slot, file) in [Main, Auth, OriginalMain, OriginalAuth, SourceMarker]
        .into_iter()
        .enumerate()
    {
        let current = snapshot.content(MAIN + slot);
        let backup = target[slot];
        if slot == OLD_AUTH && snapshot.owner.kind != Profile::Codex
            || slot >= OLD_METADATA && current.is_none() && backup.is_none()
        {
            continue;
        }
        let action = match (current, backup) {
            (None, Some(_)) => BackupAction::Create,
            (Some(_), None) => BackupAction::Remove,
            (Some(a), Some(b)) if a != b => BackupAction::Replace,
            _ => BackupAction::Keep,
        };
        changes.push(BackupChange {
            file,
            action,
            current_size: current.map(<[u8]>::len),
            backup_size: backup.map(<[u8]>::len),
        });
    }
    BackupPreview { summary, changes }
}

fn previous_exists(store: &ConfigStore) -> Result<bool> {
    for path in store.paths()[..MAIN].iter().flatten() {
        match fs::symlink_metadata(path) {
            Ok(_) => return Ok(true),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(storage(e.into())),
        }
    }
    Ok(false)
}

fn directories(store: &ConfigStore) -> Result<[Identity; 4]> {
    Ok([
        directory_id(&store.base)?,
        directory_id(&store.parent_dir())?,
        directory_id(&store.folder())?,
        directory_id(&store.folder().join(HISTORY))?,
    ])
}

struct View<'a> {
    store: &'a ConfigStore,
    root: PathBuf,
    directories: [Identity; 4],
    guard: Guard,
}

impl<'a> View<'a> {
    fn open(store: &'a ConfigStore, create: bool) -> Result<Option<Self>> {
        if store.terminal || !store.kind.tracks_source() {
            return Err(UNSUPPORTED);
        }
        let root = store.folder().join(HISTORY);
        if !store.prepare_folders(create)? || !directory(&root, create)? {
            return Ok(None);
        }
        let directories = directories(store)?;
        if recovery::pending(store)? {
            return Err(PENDING);
        }
        let lock = root.join(LOCK);
        let guard = match Guard::acquire(lock.clone(), false)? {
            Some(guard) => guard,
            None => {
                // An absent lock next to existing files must never be recreated
                // to make an orphaned or transplanted backup appear trustworthy.
                if previous_exists(store)? || !manual_keys(&root)?.is_empty() {
                    return Err(BAD_BACKUP);
                }
                if !create {
                    return Ok(None);
                }
                Guard::acquire(lock, true)?.ok_or(BUSY)?
            }
        };
        let view = Self {
            store,
            root,
            directories,
            guard,
        };
        view.check()?;
        Ok(Some(view))
    }

    fn check_lock(&self) -> Result<()> {
        self.guard.check()?;
        if directories(self.store)? != self.directories {
            return Err(CONFLICT);
        }
        Ok(())
    }

    fn check(&self) -> Result<()> {
        self.check_lock()?;
        if recovery::pending(self.store)? {
            return Err(PENDING);
        }
        Ok(())
    }

    fn summary(
        &self,
        key: Key,
        archive: Option<&Version>,
        snapshot: Result<&Snapshot>,
    ) -> Result<BackupSummary> {
        let previous;
        let (target, id, created_at_ms) = match key {
            Key::Previous => {
                // A malformed live file prevents a safe pre-restore snapshot.
                // It does not mean that the previous generation is damaged.
                let state = match snapshot {
                    Ok(state) => state,
                    Err(_) => {
                        previous = self.store.read_snapshot(SnapshotMode::Previous)?;
                        &previous
                    }
                };
                if !state.has_backup() {
                    return Err(BAD_BACKUP);
                }
                let file = local::open(&self.root.join("manifest"), false).map_err(storage)?;
                let marker = state.files[MANIFEST].as_ref().ok_or(BAD_BACKUP)?;
                if local::identity(&file).map_err(storage)? != marker.id {
                    return Err(CONFLICT);
                }
                let time = file
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(millis);
                (state.group(OLD_MAIN), self.previous_id(state)?, time)
            }
            Key::Manual { millis, .. } => {
                let version = archive.ok_or(BAD_BACKUP)?;
                let (files, id) = self.decode(key, version)?;
                (files, id, Some(millis))
            }
        };
        let blocked = snapshot.and_then(|state| eligible(state, target)).err();
        Ok(BackupSummary {
            id,
            reason: key.reason(),
            created_at_ms,
            file_count: 1
                + usize::from(self.store.kind == Profile::Codex)
                + target[OLD_METADATA..].iter().flatten().count(),
            existing_file_count: target.iter().flatten().count(),
            total_size: target.iter().flatten().map(|bytes| bytes.len()).sum(),
            valid: true,
            error: None,
            can_restore: blocked.is_none(),
            restore_blocked: blocked,
        })
    }

    fn selected<T>(
        &self,
        state: &Snapshot,
        id: BackupId,
        visit: impl FnOnce(&Snapshot, Contents<'_>, BackupPreview, Option<&Version>) -> Result<T>,
    ) -> Result<T> {
        let archive = self.read_archive(id.key)?;
        let row = self.summary(id.key, archive.as_ref(), Ok(state))?;
        if id != row.id {
            return Err(CONFLICT);
        }
        let target = match &archive {
            Some(version) => self.decode(id.key, version)?.0,
            None => state.group(OLD_MAIN),
        };
        let preview = preview(row, state, target);
        self.check()?;
        visit(state, target, preview, archive.as_ref())
    }
}

impl ConfigStore {
    /// Strictly read-only. Each archive is bounded and verified separately,
    /// so one broken entry never hides the other copies in this profile.
    pub fn list_backups(&self) -> Result<Vec<BackupSummary>> {
        self.list_backups_if(|| true)
    }

    pub fn list_backups_if(&self, current: impl Fn() -> bool) -> Result<Vec<BackupSummary>> {
        if !current() {
            return Err(CONFLICT);
        }
        let Some(view) = View::open(self, false)? else {
            return Ok(Vec::new());
        };
        let mut keys = manual_keys(&view.root)?;
        if previous_exists(self)? {
            keys.push(Key::Previous);
        }
        if keys.is_empty() {
            view.check()?;
            return Ok(Vec::new());
        }
        let state = self.read_snapshot(SnapshotMode::Both);
        let mut rows = Vec::with_capacity(keys.len());
        for key in keys {
            if !current() {
                return Err(CONFLICT);
            }
            let row = view
                .read_archive(key)
                .and_then(|version| {
                    view.summary(key, version.as_ref(), state.as_ref().map_err(|e| *e))
                })
                .unwrap_or_else(|error| key.broken(error));
            rows.push(row);
        }
        view.check()?;
        if !current() {
            return Err(CONFLICT);
        }
        rows.sort_by_key(|r| std::cmp::Reverse((r.created_at_ms, r.id.key)));
        Ok(rows)
    }

    pub fn inspect_backup(&self, id: BackupId) -> Result<BackupPreview> {
        let view = View::open(self, false)?.ok_or(CONFLICT)?;
        match self.read_snapshot(SnapshotMode::Both) {
            Ok(state) => view.selected(&state, id, |_, _, preview, _| Ok(preview)),
            Err(error) => {
                // Never infer "absent" from unreadable destinations. The copy
                // itself can still be inspected, with no proposed file changes.
                let version = view.read_archive(id.key)?;
                let summary = view.summary(id.key, version.as_ref(), Err(error))?;
                if id != summary.id {
                    return Err(CONFLICT);
                }
                view.check()?;
                Ok(BackupPreview {
                    summary,
                    changes: Vec::new(),
                })
            }
        }
    }

    pub fn create_backup(&self) -> Result<BackupSummary> {
        self.create_backup_if(|| true)
    }

    pub fn create_backup_if(&self, current: impl Fn() -> bool) -> Result<BackupSummary> {
        if !current() {
            return Err(CONFLICT);
        }
        let view = View::open(self, true)?.ok_or(BUSY)?;
        let state = self.read_snapshot(SnapshotMode::Both)?;
        let keys = manual_keys(&view.root)?;
        if keys.len() >= MAX_MANUAL {
            return Err(FULL);
        }
        let millis = millis(SystemTime::now()).ok_or(IO)?;
        let key = (0..=MAX_MANUAL as u16)
            .map(|sequence| Key::Manual { millis, sequence })
            .find(|key| !keys.contains(key))
            .ok_or(FULL)?;
        let bytes = view.encode(key, state.group(MAIN))?;
        let path = view.root.join(key.name().ok_or(INVALID)?);
        let file = stage(&path, &bytes).map_err(storage)?;
        if !current() || self.read_snapshot(SnapshotMode::Both)? != state {
            return Err(CONFLICT);
        }
        let staged = read_version(file.path(), bytes.len())?.ok_or(CONFLICT)?;
        if staged.id != local::identity(file.as_file()).map_err(storage)? || staged.data != bytes {
            return Err(CONFLICT);
        }
        drop(staged);
        view.check()?;
        if !current() {
            return Err(CONFLICT);
        }
        let installed = install(file, &path, false).map_err(storage)?;
        let version = view
            .read_archive(key)
            .map_err(|_| READBACK)?
            .ok_or(READBACK)?;
        if version.id != local::identity(&installed).map_err(|_| READBACK)?
            || version.data != bytes
            || view.check().is_err()
        {
            return Err(READBACK);
        }
        view.summary(key, Some(&version), Ok(&state))
            .map_err(|_| READBACK)
    }

    pub fn prepare_backup_restore(&self, id: BackupId) -> Result<BackupRestore> {
        let view = View::open(self, false)?.ok_or(CONFLICT)?;
        let state = self.read_snapshot(SnapshotMode::Both)?;
        view.selected(&state, id, |state, _, preview, _| {
            if let Some(reason) = preview.summary.restore_blocked {
                return Err(reason);
            }
            Ok(BackupRestore {
                preview,
                expected: state.pin(),
            })
        })
    }
}

impl BackupRestore {
    /// A host may change its isolated root while confirmation is open.
    pub fn belongs_to(&self, store: &ConfigStore) -> bool {
        &self.expected.owner == store
    }

    pub fn preview(&self) -> &BackupPreview {
        &self.preview
    }

    pub fn apply(self) -> Result<()> {
        self.apply_if(|| true)
    }

    /// The caller can revoke an outstanding confirmation (e.g. a changed
    /// login). Even revocation after the last write goes through rollback.
    pub fn apply_if(self, current: impl Fn() -> bool) -> Result<()> {
        if !current() {
            return Err(CONFLICT);
        }
        let store = &self.expected.owner;
        let view = View::open(store, false)?.ok_or(CONFLICT)?;
        let id = self.preview.summary.id;
        let state = store.read_snapshot(SnapshotMode::Both)?;
        view.selected(&state, id, |state, target, preview, archive| {
            if state.pin() != self.expected || !preview.summary.can_restore {
                return Err(CONFLICT);
            }
            let check = || {
                if !current() {
                    return Err(CONFLICT);
                }
                view.check_lock()?;
                if let Some(archive) = archive
                    && view.read_archive(id.key)?.as_ref() != Some(archive)
                {
                    return Err(CONFLICT);
                }
                Ok(())
            };
            check()?;
            store.transact_locked(&view.guard, state, target, |_| check(), check)
        })
    }
}

#[cfg(test)]
mod tests;
