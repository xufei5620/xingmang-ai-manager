//! Account-local storyboard projects. Only project metadata lives here.
//! Movies, images and music stay in their own libraries, including after
//! removing a project. No directory is read on behalf of an imported ID.
mod disk;
mod document;
#[cfg(test)]
mod limits;
mod preview;
#[cfg(test)]
mod tests;
mod transfer;

use crate::story::Project;
use disk::{Locked, Stamp};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use xingmang_account_core::{AccountId, Realm};

pub use preview::{ImportPreview, ImportRow};
pub use transfer::{ImportReport, MigrationReport, TransferFile};
pub type Result<T> = std::result::Result<T, &'static str>;
pub const MAX_PROJECTS: usize = 200;
pub const MAX_NAME: usize = 40;
pub const MAX_FILE_BYTES: usize = 1024 * 1024;
pub const MAX_TOTAL_BYTES: usize = 64 * MAX_FILE_BYTES;
pub const MAX_SCOPES: usize = 64;
pub const LEGACY_CURRENT: &str = "legacy-current";
const ROOT: &str = "XingmangRust-Storyboard-v1";
const INVALID: &str = "视频工程格式无效、版本不兼容或归属不符，已保留原文件。";
const CHANGED: &str = "账号或视频工程已变化，请重新打开后再试。";
const COMMITTED: &str = "操作已提交，账号或文件已变化，请重新打开核对。";
const IO: &str = "无法安全读写视频工程，请检查文件夹、权限和磁盘空间。";
const BUSY: &str = "视频工程正在保存，请稍后再试。";
const EMPTY: &str = "请先填写想法或添加镜头。";
const FULL: &str = "每个账号最多保存 200 个视频工程，请先整理已有工程。";
const LARGE: &str = "单个视频工程最多 1 MB，每个账号合计最多 64 MB。";
const MISSING: &str = "未找到这个视频工程，请重新打开列表。";

fn valid_key(key: &str) -> bool {
    (1..=64).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn truncate(text: &str, units: usize) -> String {
    let mut remaining = units;
    text.chars()
        .take_while(|c| {
            if c.len_utf16() > remaining {
                return false;
            }
            remaining -= c.len_utf16();
            true
        })
        .collect()
}

pub fn clean_name(name: &str) -> Option<String> {
    let mut single = String::new();
    let mut space = false;
    for c in name.chars() {
        if c.is_control() || c.is_whitespace() || c == '\u{feff}' {
            space = !single.is_empty();
            continue;
        }
        if space {
            single.push(' ');
            space = false;
        }
        single.push(c);
        if single.len() >= MAX_NAME * 3 {
            break;
        }
    }
    let name = truncate(&single, MAX_NAME).trim_end().to_owned();
    (!name.is_empty()).then_some(name)
}

fn now(previous: u64) -> Result<u64> {
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| IO)?
        .as_millis() as u64;
    Ok(time.max(previous.checked_add(1).ok_or(INVALID)?))
}

fn hex_prefix(bytes: &[u8]) -> String {
    let mut id = [0_u8; 16];
    id.copy_from_slice(&bytes[..16]);
    format!("{:032x}", u128::from_be_bytes(id))
}

fn uuid(mut digest: [u8; 32], version: u8) -> String {
    digest[6] = (digest[6] & 0x0f) | (version << 4);
    digest[8] = (digest[8] & 0x3f) | 0x80;
    let hex = hex_prefix(&digest);
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// The task ledger requires a UUID. Preserve existing UUIDs, including those
/// with pending receipts, while keeping legacy and fork keys stable on reopen.
pub fn video_project_id(id: &str) -> String {
    if id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_digit() || matches!(b, b'a'..=b'f')
            }
        })
    {
        return id.to_owned();
    }
    let hash = Sha256::new()
        .chain_update(b"xm-storyboard-video-v1\0")
        .chain_update(id.as_bytes())
        .finalize();
    uuid(hash.into(), 8)
}

#[derive(Clone, PartialEq)]
pub struct Item {
    pub id: String,
    pub name: Option<String>,
    pub updated_at: u64,
    pub project: Project,
    pub canvas_project_id: Option<String>,
    observed: Option<Stamp>,
}

impl fmt::Debug for Item {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Item")
            .field("saved", &self.is_saved())
            .finish_non_exhaustive()
    }
}

impl Item {
    pub fn new(id: impl Into<String>, project: Project) -> Self {
        Self {
            id: id.into(),
            name: None,
            updated_at: 0,
            project,
            canvas_project_id: None,
            observed: None,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.project.is_empty()
    }
    pub fn is_saved(&self) -> bool {
        self.observed.is_some()
    }

    pub fn display_name(&self) -> String {
        self.name
            .as_deref()
            .and_then(clean_name)
            .unwrap_or_else(|| {
                if self.is_empty() {
                    "新视频".to_owned()
                } else {
                    self.project.draft_name()
                }
            })
    }

    fn validate(&self) -> Result<()> {
        if !valid_key(&self.id)
            || self
                .canvas_project_id
                .as_deref()
                .is_some_and(|s| !valid_key(s))
        {
            return Err(INVALID);
        }
        if self.is_empty() {
            return Err(EMPTY);
        }
        self.project.validate().map_err(|_| INVALID)
    }
}

#[derive(Clone)]
pub struct StoryboardStore {
    base: PathBuf,
    owner: AccountId,
    current: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl StoryboardStore {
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

    fn check(&self) -> Result<()> {
        (self.current)().then_some(()).ok_or(CHANGED)
    }

    fn scope(&self) -> String {
        let realm = match self.owner.realm() {
            Realm::Xingmang => "xm-account",
            Realm::Legacy => "api-account",
        };
        let label = format!("{realm}:{}", self.owner.user_id());
        hex_prefix(&Sha256::digest(label.as_bytes()))
    }

    /// An empty editor needs a stable ID before it has a project file. Use
    /// the same source of random names as ProjectCenter, without allocating
    /// an account directory for a draft that may never be saved.
    pub fn new_id(&self) -> Result<String> {
        let root = disk::root(self, true)?.ok_or(IO)?;
        let tmp = tempfile::Builder::new()
            .rand_bytes(32)
            .tempfile_in(&root)
            .map_err(|_| IO)?;
        let digest = Sha256::digest(tmp.path().file_name().ok_or(IO)?.as_encoded_bytes());
        tmp.close().map_err(|_| IO)?;
        self.check()?;
        Ok(uuid(digest.into(), 4))
    }

    pub fn list(&self) -> Result<Vec<Item>> {
        let Some(locked) = Locked::open(self, false)? else {
            return Ok(vec![]);
        };
        let mut items = Vec::with_capacity(locked.count());
        for key in locked.keys() {
            if let Some(item) = locked.load(key)? {
                items.push(item);
            }
        }
        items.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        locked.check()?;
        Ok(items)
    }

    pub fn open(&self, id: &str) -> Result<Item> {
        if !valid_key(id) {
            return Err(INVALID);
        }
        let locked = Locked::open(self, false)?.ok_or(MISSING)?;
        if !locked.contains(id) {
            return Err(MISSING);
        }
        let item = locked.load(id)?.ok_or(INVALID)?;
        locked.check()?;
        Ok(item)
    }

    /// An unsaved item can only create a new key. Subsequent updates must
    /// use the returned observation, including from a different window.
    pub fn save(&self, item: &Item) -> Result<Item> {
        item.validate()?;
        let mut next = item.clone();
        next.name = item.name.as_deref().and_then(clean_name);
        let mut locked = Locked::open(self, !item.is_saved())?.ok_or(CHANGED)?;
        if let Some(stamp) = &item.observed {
            let current = locked.observed(item)?;
            next.updated_at = current.updated_at;
            if current.transfer()?.content == next.transfer()?.content {
                locked.check()?;
                return Ok(next);
            }
            next.updated_at = now(current.updated_at)?;
            locked.publish(next, stamp.legacy)
        } else {
            next.updated_at = now(0)?;
            locked.publish(next, None)
        }
    }

    pub fn rename(&self, item: &Item, name: &str) -> Result<Item> {
        if !item.is_saved() {
            return Err(MISSING);
        }
        let mut next = item.clone();
        next.name = clean_name(name);
        self.save(&next)
    }

    /// Call after the user confirms deletion and in-flight work has settled.
    pub fn remove(&self, item: &Item) -> Result<()> {
        if !item.is_saved() || item.is_empty() || !valid_key(&item.id) {
            return Err(MISSING);
        }
        let locked = Locked::open(self, false)?.ok_or(MISSING)?;
        locked.remove(item)
    }
}
