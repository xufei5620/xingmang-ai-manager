//! A private directory per account and a short interprocess lock around
//! each read/modify/write. No lock is held during a network operation.
use super::*;
use crate::profile_tx::{directory, standing_io::directory_id};
use crate::tools::{self, Lock};
use crate::{StorageError, backup::Backup, install, local, stage};
use std::io::ErrorKind;
use std::time::Duration;

pub(super) const ROOT: &str = "XingmangRust-VideoTasks-v1";
pub(super) const FILE: &str = "video-tasks.json";
const BUSY: &str = "视频任务记录正在使用中，请稍后再试。";
const RETRY: [u64; 2] = [100, 400];

type Snapshot = Option<(Identity, Vec<u8>)>;

fn read_file(path: &Path) -> crate::Result<Snapshot> {
    let file = match local::open(path, false) {
        Ok(file) => file,
        Err(StorageError::Io(e)) if e.kind() == ErrorKind::NotFound => {
            if local::exists(&crate::backup_path(path))? {
                return Err(StorageError::Conflict);
            }
            return Ok(None);
        }
        Err(e) => return Err(e),
    };
    let bytes = local::contents(&file, MAX_FILE_BYTES)?;
    let identity = local::identity(&file)?;
    tools::same_file(path, &file).map_err(|_| StorageError::Conflict)?;
    Ok(Some((identity, bytes)))
}

fn transient(e: &std::io::Error) -> bool {
    if matches!(
        e.kind(),
        ErrorKind::PermissionDenied
            | ErrorKind::ResourceBusy
            | ErrorKind::WouldBlock
            | ErrorKind::Interrupted
    ) {
        return true;
    }
    #[cfg(unix)]
    return matches!(e.raw_os_error(), Some(libc::ENFILE | libc::EMFILE));
    #[cfg(windows)]
    return matches!(e.raw_os_error(), Some(4 | 32 | 33));
}

fn snapshot(path: &Path) -> Result<Snapshot> {
    let mut delays = RETRY.into_iter();
    loop {
        match read_file(path) {
            Ok(raw) => return Ok(raw),
            Err(StorageError::Io(e)) if transient(&e) => {
                let wait = delays.next().ok_or(UNAVAILABLE)?;
                std::thread::sleep(Duration::from_millis(wait));
            }
            Err(StorageError::Io(_)) => return Err(UNAVAILABLE),
            Err(_) => return Err(INVALID),
        }
    }
}

pub(super) struct Locked {
    folder: PathBuf,
    lock: Lock,
    before: Snapshot,
    pub origin: Origin,
    pub data: Ledger,
}

impl Locked {
    pub fn open(
        store: &VideoTaskStore,
        create: bool,
        original: Option<Origin>,
    ) -> Result<Option<Self>> {
        if !store.owner.realm().supports_video() {
            return Err(UNSUPPORTED);
        }
        if original.is_none() {
            store.check()?;
        } else if original.is_some_and(|o| o.owner != store.owner) {
            return Err(CHANGED);
        }
        match local::check_directory(&store.base) {
            Ok(()) => (),
            Err(StorageError::Io(e)) if e.kind() == ErrorKind::NotFound => {
                if !create {
                    return Ok(None);
                }
                directory(&store.base, true).map_err(|_| UNAVAILABLE)?;
            }
            Err(_) => return Err(UNAVAILABLE),
        }
        let root = store.base.join(ROOT);
        let name = format!("xm-account-user-{}", store.owner.user_id());
        let folder = root.join(&name);
        for dir in [&root, &folder] {
            if !directory(dir, create).map_err(|_| UNAVAILABLE)? {
                return Ok(None);
            }
        }
        let origin = Origin {
            owner: store.owner,
            identity: directory_id(&folder).map_err(|_| UNAVAILABLE)?,
        };
        if original.is_some_and(|o| o != origin) {
            return Err(CHANGED);
        }
        let mut delays = RETRY.into_iter();
        let lock = loop {
            match Lock::acquire(&folder) {
                Ok(lock) => break lock,
                Err(_) => std::thread::sleep(Duration::from_millis(delays.next().ok_or(BUSY)?)),
            }
        };
        let before = snapshot(&folder.join(FILE))?;
        let data = match &before {
            Some((_, bytes)) => Ledger::decode(bytes, &name)?,
            None if original.is_some() => return Err(CHANGED),
            None => Ledger::empty(name),
        };
        let locked = Self {
            folder,
            origin,
            lock,
            before,
            data,
        };
        locked.verify()?;
        if original.is_none() {
            store.check()?;
        }
        Ok(Some(locked))
    }

    pub fn reopen(store: &VideoTaskStore, origin: Origin) -> Result<Self> {
        Self::open(store, false, Some(origin))?.ok_or(CHANGED)
    }

    fn verify(&self) -> Result<()> {
        if directory_id(&self.folder).ok() != Some(self.origin.identity) {
            return Err(CHANGED);
        }
        self.lock.check(&self.folder).map_err(|_| CHANGED)
    }

    pub fn commit(self, check: impl Fn() -> Result<()>) -> Result<()> {
        let bytes = serde_json::to_vec(&self.data).map_err(|_| INVALID)?;
        // Reserve the space for a maximum-length server task ID as well as
        // the slot, so a successful dispatch cannot exhaust the ledger.
        if bytes.len() + self.data.unconfirmed.len() * 290 > MAX_FILE_BYTES {
            return Err(FULL);
        }
        let path = self.folder.join(FILE);
        let verify = || {
            self.verify()?;
            if snapshot(&path)? != self.before {
                return Err(CHANGED);
            }
            check()
        };
        verify()?;
        let next = stage(&path, &bytes).map_err(|_| UNAVAILABLE)?;
        if let Some((_, raw)) = &self.before {
            verify()?;
            let mut backup = Backup::lock(&path).map_err(|_| CHANGED)?;
            backup.rotate(raw).map_err(|_| CHANGED)?;
        }
        verify()?;
        install(next, &path, self.before.is_some()).map_err(|_| UNAVAILABLE)?;
        Ok(())
    }
}
