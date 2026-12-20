//! Account-owned image library. The host supplies its application data root,
//! the login guard and trusted native file selections. Asset IDs, project IDs
//! and logical display names never grant access to user-selected directories.
mod model;
mod query;
mod references;
mod store;
#[cfg(test)]
mod tests;

use crate::project_center::{Cover, ProjectCenter};
pub use model::{Asset, Details, MediaType, Metadata, Source};
pub use query::{Page, Query, Sort, View};
pub use references::{References, Removal, Usage};
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use store::{Folder, shard_id};
use xingmang_account_core::{AccountId, Realm};
use xingmang_media::{MAX_IMAGE_BYTES, Picture};

pub type Result<T> = std::result::Result<T, &'static str>;
pub const MAX_ASSETS: usize = 20_000;
pub const MAX_BATCH: usize = 50;
pub const STOP_TAG: &str = "已停止，但已扣费";
const UNAVAILABLE: &str = "无法安全访问素材库，请检查保存位置和磁盘状态。";
const INVALID: &str = "素材或索引无效、版本不兼容或归属不符，已保留原文件。";
const MISSING: &str = "当前账号找不到可用的图片，请刷新素材库。";
const PROJECT: &str = "项目已归档、丢失或暂不可用，请重新选择项目。";
const CHANGED: &str = "账号、项目或素材已变化，请刷新后重试。";
const BUSY: &str = "素材库正在写入，请稍后重试。";
const FULL: &str = "素材库已达到容量上限，请整理后再试。";
const RATE: &str = "导入过于频繁，请稍后再试。";

#[derive(Default)]
pub struct Capacity {
    /// Includes project copies, archived sources and the recycle bin.
    pub entries: usize,
    pub trashed: usize,
    pub bytes: u64,
    latest: u64,
}

#[derive(Default)]
struct Budget {
    active: usize,
    recent: VecDeque<(Instant, usize)>,
}

impl Budget {
    fn reserve(&mut self, now: Instant, bytes: usize) -> Result<()> {
        while self
            .recent
            .front()
            .is_some_and(|(t, _)| now.duration_since(*t) >= Duration::from_secs(60))
        {
            self.recent.pop_front();
        }
        if self.active >= 2
            || self.recent.len() >= 20
            || self.recent.iter().map(|e| e.1).sum::<usize>() + bytes > 100 * 1024 * 1024
        {
            return Err(RATE);
        }
        self.active += 1;
        self.recent.push_back((now, bytes));
        Ok(())
    }
}

struct Permit(Arc<Mutex<Budget>>);
impl Drop for Permit {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.lock() {
            state.active -= 1;
        }
    }
}

/// Clone one instance across a window's workers. This also shares its import
/// limits and the observation tokens used by optimistic metadata updates.
#[derive(Clone)]
pub struct AssetLibrary {
    base: PathBuf,
    owner: AccountId,
    current: Arc<dyn Fn() -> bool + Send + Sync>,
    session: Arc<Mutex<Budget>>,
    projects: ProjectCenter,
}

/// Write-only capability issued before paying. A late response has no access
/// to another login's library or to existing metadata via its return value.
#[derive(Clone)]
pub struct PaidSave {
    source: AssetLibrary,
    identity: (u64, u64),
    project_id: Option<String>,
}

impl PaidSave {
    pub fn save_paid(&self, image: &Picture, mut metadata: Metadata) -> Result<String> {
        if metadata.source != Source::Generated
            || metadata
                .project_id
                .as_ref()
                .is_some_and(|p| Some(p) != self.project_id.as_ref())
        {
            return Err(INVALID);
        }
        let old = AssetLibrary::new(&self.source.base, self.source.owner, || true);
        let folder = old.folder(false)?.ok_or(CHANGED)?;
        if folder.identity != self.identity {
            return Err(CHANGED);
        }
        metadata.project_id = self.project_id.clone();
        if let Some(project) = &self.project_id
            && !old.active()?.contains(project)
        {
            // The original user must still receive an already-paid output.
            metadata.project_id = None;
        }
        metadata.after_stop |= !(self.source.current)();
        old.put(image, metadata.normalize()?, None, Some(self.identity))
            .map(|a| a.item.id)
    }
}

impl AssetLibrary {
    pub fn new(
        base: &Path,
        owner: AccountId,
        current: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Self {
        let current = Arc::new(current);
        let check = current.clone();
        Self {
            base: base.to_owned(),
            owner,
            current,
            session: Arc::default(),
            projects: ProjectCenter::new(base, owner, move || check()),
        }
    }

    pub fn account(&self) -> AccountId {
        self.owner
    }

    fn projects(&self) -> &ProjectCenter {
        &self.projects
    }

    fn check(&self) -> Result<()> {
        (self.current)().then_some(()).ok_or(CHANGED)
    }

    fn folder(&self, create: bool) -> Result<Option<Folder>> {
        self.check()?;
        let folder = Folder::resolve(&self.base, self.owner, create)?;
        self.check()?;
        Ok(folder)
    }

    fn active(&self) -> Result<HashSet<String>> {
        self.check()?;
        Ok(self
            .projects()
            .list()
            .map_err(|_| PROJECT)?
            .active
            .into_iter()
            .map(|p| p.id.clone())
            .collect())
    }

    fn require_project(&self, project: Option<&str>) -> Result<()> {
        self.check()?;
        if let Some(id) = project
            && (!model::valid_project(id) || !self.active()?.contains(id))
        {
            return Err(PROJECT);
        }
        Ok(())
    }

    fn observe(&self, item: Details) -> Asset {
        Asset {
            item,
            session: self.session.clone(),
        }
    }

    fn check_observation(&self, a: &Asset) -> Result<()> {
        self.check()?;
        if !Arc::ptr_eq(&a.session, &self.session) {
            return Err(CHANGED);
        }
        self.require_project(a.project_id.as_deref())
    }

    pub fn capacity(&self) -> Result<Capacity> {
        let Some(root) = self.folder(false)? else {
            return Ok(Capacity::default());
        };
        let result = root.capacity()?;
        self.check()?;
        Ok(result)
    }

    pub fn preflight(&self, project_id: Option<&str>) -> Result<()> {
        self.prepare_paid(project_id).map(drop)
    }

    pub fn prepare_paid(&self, project_id: Option<&str>) -> Result<PaidSave> {
        self.require_project(project_id)?;
        let root = self.folder(true)?.ok_or(UNAVAILABLE)?;
        root.preflight(project_id)?;
        self.require_project(project_id)?;
        Ok(PaidSave {
            source: self.clone(),
            identity: root.identity,
            project_id: project_id.map(str::to_owned),
        })
    }

    fn reserve(&self, n: usize) -> Result<Permit> {
        self.check()?;
        if n == 0 || n > MAX_IMAGE_BYTES {
            return Err(INVALID);
        }
        self.session
            .lock()
            .map_err(|_| BUSY)?
            .reserve(Instant::now(), n)?;
        Ok(Permit(self.session.clone()))
    }

    /// For bytes supplied by the native drawing editor, without a path.
    pub fn import_bytes(&self, bytes: Vec<u8>, mut metadata: Metadata) -> Result<Asset> {
        let _permit = self.reserve(bytes.len())?;
        metadata.source = Source::Imported;
        let image = Picture::decode(bytes).map_err(|_| INVALID)?;
        self.put(&image, metadata.normalize()?, None, None)
    }

    /// The path comes only from the native file dialog or the OS drop event.
    pub fn import_file(&self, path: &Path, mut metadata: Metadata) -> Result<Asset> {
        self.check()?;
        let file = crate::local::open(path, false).map_err(|_| UNAVAILABLE)?;
        let n = usize::try_from(file.metadata().map_err(|_| UNAVAILABLE)?.len())
            .map_err(|_| INVALID)?;
        let _permit = self.reserve(n)?;
        let bytes = crate::local::contents(&file, n).map_err(|_| INVALID)?;
        crate::tools::same_file(path, &file).map_err(|_| CHANGED)?;
        let image = Picture::decode(bytes).map_err(|_| INVALID)?;
        let ext = image.extension();
        if !path.extension().is_some_and(|s| {
            s.eq_ignore_ascii_case(ext) || (ext == "jpg" && s.eq_ignore_ascii_case("jpeg"))
        }) {
            return Err("文件扩展名与图片内容不符。");
        }
        if metadata.name.is_empty()
            && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
        {
            metadata.name = model::name(stem).unwrap_or_default();
        }
        metadata.source = Source::Imported;
        self.put(&image, metadata.normalize()?, None, None)
    }

    pub fn save(&self, image: &Picture, metadata: Metadata) -> Result<Asset> {
        let _permit = (metadata.source == Source::Imported)
            .then(|| self.reserve(image.original().len()))
            .transpose()?;
        self.put(image, metadata.normalize()?, None, None)
    }

    pub fn copy_to_project(&self, source: &Asset, project_id: &str) -> Result<Asset> {
        self.check_observation(source)?;
        if source.deleted_at.is_some() {
            return Err(MISSING);
        }
        self.require_project(Some(project_id))?;
        let image = self.picture(&source.id)?;
        let metadata = Metadata {
            name: source.name.clone(),
            source: source.source,
            project_id: Some(project_id.to_owned()),
            prompt: source.prompt.clone(),
            run_id: source.run_id.clone(),
            node_id: source.node_id.clone(),
            after_stop: source.after_stop,
        };
        self.put(&image, metadata, Some(source), None)
    }

    fn put(
        &self,
        image: &Picture,
        metadata: Metadata,
        source: Option<&Asset>,
        paid_root: Option<(u64, u64)>,
    ) -> Result<Asset> {
        self.require_project(metadata.project_id.as_deref())?;
        let root = self.folder(paid_root.is_none())?.ok_or(UNAVAILABLE)?;
        if paid_root.is_some_and(|id| id != root.identity) {
            return Err(CHANGED);
        }
        let lock = root.lock()?;
        let id = model::asset_id(&root.path, self.owner, image.original());
        let mut shard = root.read(shard_id(&id))?;
        if let Some(original) = source {
            self.check_observation(original)?;
            shard.observed(original)?;
        }
        let capacity = root.capacity()?;
        let time = model::now(capacity.latest)?;
        let mut item = if let Some(i) = shard.find(&id, metadata.project_id.as_deref()) {
            let row = &mut shard.data.rows[i];
            if !row.matches_image(image) {
                return Err(INVALID);
            }
            let before = row.clone();
            row.deleted_at = None;
            if metadata.source == Source::Generated && source.is_none() {
                row.source = Source::Generated;
                row.prompt = metadata.prompt.or_else(|| row.prompt.take());
                row.run_id = metadata.run_id.or_else(|| row.run_id.take());
                row.node_id = metadata.node_id.or_else(|| row.node_id.take());
                if metadata.after_stop {
                    row.flag_stop();
                }
            }
            if *row == before && root.picture(row).is_ok() {
                self.check()?;
                return Ok(self.observe(row.clone()));
            }
            row.updated_at = time;
            row.clone()
        } else {
            if capacity.entries >= MAX_ASSETS {
                return Err(FULL);
            }
            let mut row = Details::new(id, image, metadata, time);
            if let Some(a) = source {
                row.tags = a.tags.clone();
                row.favorite = a.favorite;
            }
            shard.data.rows.push(row.clone());
            row
        };
        self.require_project(item.project_id.as_deref())?;
        let i = shard.observed(&item)?;
        let pending = root.stage_image(&mut item, image)?;
        shard.data.rows[i].stamp = item.stamp;
        root.publish(self, &lock, shard, Some(pending))?;
        self.check()?;
        Ok(self.observe(item))
    }

    /// Resolve only a live account-owned ID. A missing or damaged copy may
    /// fall back to another active source with the exact same digest.
    pub fn picture(&self, id: &str) -> Result<Picture> {
        if !model::valid_id(id) {
            return Err(INVALID);
        }
        let root = self.folder(false)?.ok_or(MISSING)?;
        let shard = root.read(shard_id(id))?;
        let mut projects = None;
        for row in shard
            .data
            .rows
            .iter()
            .filter(|r| r.id == id && r.deleted_at.is_none())
        {
            if let Some(project) = &row.project_id
                && !projects
                    .get_or_insert_with(|| self.active().unwrap_or_default())
                    .contains(project)
            {
                continue;
            }
            if let Ok(p) = root.picture(row) {
                self.check()?;
                return Ok(p);
            }
        }
        self.check()?;
        Err(MISSING)
    }

    pub fn preview(&self, asset: &Asset) -> Result<Picture> {
        self.check_observation(asset)?;
        let root = self.folder(false)?.ok_or(MISSING)?;
        root.read(shard_id(&asset.id))?.observed(asset)?;
        let image = root.picture(asset)?;
        self.check()?;
        Ok(image)
    }

    fn edit(&self, a: &Asset, op: impl FnOnce(&mut Details, u64)) -> Result<Asset> {
        self.check_observation(a)?;
        let root = self.folder(false)?.ok_or(MISSING)?;
        let lock = root.lock()?;
        let mut shard = root.read(shard_id(&a.id))?;
        let i = shard.observed(a)?;
        let row = &mut shard.data.rows[i];
        let time = model::now(row.updated_at)?;
        op(row, time);
        if *row == a.item {
            return Ok(a.clone());
        }
        row.updated_at = time;
        let item = row.clone();
        root.picture(&item)?;
        self.check_observation(a)?;
        root.publish(self, &lock, shard, None)?;
        self.check()?;
        Ok(self.observe(item))
    }

    pub fn rename(&self, a: &Asset, name: &str) -> Result<Asset> {
        let name = model::name(name)?;
        self.edit(a, |row, _| row.name = name)
    }
    pub fn favorite(&self, a: &Asset, value: bool) -> Result<Asset> {
        self.edit(a, |row, _| row.favorite = value)
    }
    pub fn tags(&self, a: &Asset, values: &[String]) -> Result<Asset> {
        let values = model::tags(values)?;
        self.edit(a, |row, _| row.tags = values)
    }
    /// Call only after the host has successfully placed the image.
    pub fn mark_used(&self, a: &Asset) -> Result<Asset> {
        if a.deleted_at.is_some() {
            return Err(MISSING);
        }
        self.edit(a, |row, t| row.last_used_at = Some(t))
    }
    pub fn trash(&self, a: &Asset) -> Result<Asset> {
        self.edit(a, |row, t| {
            row.deleted_at.get_or_insert(t);
        })
    }
    pub fn restore(&self, a: &Asset) -> Result<Asset> {
        self.edit(a, |row, _| row.deleted_at = None)
    }
}
