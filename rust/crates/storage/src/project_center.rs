//! Account-scoped native canvas projects. The host supplies an application data
//! root and a session/selection guard. Never pass the file picker's directory.
//! Existing Electron stores, exports, project folders and assets stay untouched.

mod limits;
mod records;
#[cfg(test)]
mod tests;

pub use limits::{MAX_ACTIVE_PROJECTS, MAX_TOTAL_PROJECTS, ProjectCounts};
use records::{Entry, Locked};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use xingmang_account_core::{AccountId, Realm};
use xingmang_canvas_core::Board;

pub type Result<T> = std::result::Result<T, ProjectError>;

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum ProjectError {
    InvalidId,
    InvalidTitle,
    InvalidDocument,
    InvalidRecord,
    NotFound,
    Archived,
    MustArchive,
    ActiveLimit,
    TotalLimit,
    Stale,
    Busy,
    Storage,
    OutcomeUnknown,
}

impl fmt::Display for ProjectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidId => "画布项目标识无效。",
            Self::InvalidTitle => "请填写不含控制字符、长度不超过 128 的项目名称。",
            Self::InvalidDocument => "画布内容无效或超过容量限制，无法保存。",
            Self::InvalidRecord => "画布项目记录不完整或版本不受支持，已保留原文件。",
            Self::NotFound => "未找到该画布项目。",
            Self::Archived => "项目已归档，请恢复后再编辑。",
            Self::MustArchive => "请先归档此项目，再进行删除。",
            Self::ActiveLimit => "未归档的画布项目最多 100 个，请先归档其他项目。",
            Self::TotalLimit => "画布项目含已归档最多 500 个，请先清理归档记录。",
            Self::Stale => "账号或画布项目已变化，请重新打开。",
            Self::Busy => "画布项目正在保存，请稍后再试。",
            Self::Storage => "无法安全读写画布项目，请检查文件夹和磁盘状态。",
            Self::OutcomeUnknown => "请求已提交，账号或项目已切换，请重新打开核对。",
        })
    }
}

impl std::error::Error for ProjectError {}

impl From<crate::StorageError> for ProjectError {
    fn from(_: crate::StorageError) -> Self {
        Self::Storage
    }
}

impl From<std::io::Error> for ProjectError {
    fn from(_: std::io::Error) -> Self {
        Self::Storage
    }
}

fn title(input: &str) -> Result<String> {
    let value = input.trim();
    if value.is_empty() || value.encode_utf16().count() > 128 || value.chars().any(char::is_control)
    {
        return Err(ProjectError::InvalidTitle);
    }
    Ok(value.to_owned())
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_digit() || matches!(b, b'a'..=b'f')
            }
        })
}

fn next_time(previous: u64) -> Result<u64> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| ProjectError::Storage)?
        .as_millis() as u64;
    Ok(now.max(previous.checked_add(1).ok_or(ProjectError::InvalidRecord)?))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CoverKind {
    Image,
    Video,
}

/// A cover is never a URL, file path, media payload or authorization to read it.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Cover {
    kind: CoverKind,
    asset_id: String,
}

impl Cover {
    pub fn new(kind: &str, asset_id: &str) -> Option<Self> {
        let kind = match kind {
            "image" => CoverKind::Image,
            "video" => CoverKind::Video,
            _ => return None,
        };
        valid_asset_id(asset_id).then(|| Self {
            kind,
            asset_id: asset_id.to_owned(),
        })
    }

    pub fn kind(&self) -> CoverKind {
        self.kind
    }
    pub fn asset_id(&self) -> &str {
        &self.asset_id
    }
}

fn valid_asset_id(id: &str) -> bool {
    id.len() == 43
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Capture on a worker after awaiting any pending writes. Only the native
/// encoder can supply the workflow. A title is stored separately from the graph.
pub struct Snapshot {
    workflow: Box<RawValue>,
    nodes: usize,
    assets: usize,
    cover: Option<Cover>,
}

impl Snapshot {
    pub fn capture(board: &Board, cover: Option<Cover>) -> Result<Self> {
        let bytes = board.encode().map_err(|_| ProjectError::InvalidDocument)?;
        let json = String::from_utf8(bytes).map_err(|_| ProjectError::InvalidDocument)?;
        let workflow = RawValue::from_string(json).map_err(|_| ProjectError::InvalidDocument)?;
        Ok(Self::from_workflow(board, workflow, cover))
    }

    fn from_workflow(board: &Board, workflow: Box<RawValue>, cover: Option<Cover>) -> Self {
        Self {
            workflow,
            nodes: board.visible_nodes().count(),
            assets: board
                .visible_nodes()
                .filter_map(|(_, node)| node.media_id.as_deref())
                .collect::<std::collections::HashSet<_>>()
                .len(),
            cover: cover.filter(|cover| valid_asset_id(cover.asset_id())),
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectDetails {
    pub id: String,
    pub name: String,
    /// Milliseconds since the Unix epoch.
    pub created_at: u64,
    pub updated_at: u64,
    pub last_opened_at: u64,
    pub archived_at: Option<u64>,
    pub node_count: usize,
    pub asset_count: usize,
    pub preview_asset: Option<Cover>,
}

impl ProjectDetails {
    fn set_content(&mut self, snapshot: &Snapshot) {
        self.node_count = snapshot.nodes;
        self.asset_count = snapshot.assets;
        self.preview_asset = snapshot.cover.clone();
    }
}

/// A read-only observation bound to this login and the exact record version.
#[derive(Clone)]
pub struct ProjectSummary {
    details: ProjectDetails,
    version: Arc<records::Version>,
    session: Arc<()>,
}

impl ProjectSummary {
    /// Compare two observations, including a sign-out and sign-in to the same account.
    pub fn same_version(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.session, &other.session) && self.version == other.version
    }
}

impl std::ops::Deref for ProjectSummary {
    type Target = ProjectDetails;
    fn deref(&self) -> &Self::Target {
        &self.details
    }
}

pub struct RecentProject {
    pub id: String,
    pub name: String,
    pub updated_at: u64,
    pub cover: Option<Cover>,
}

#[derive(Default)]
pub struct ProjectList {
    pub active: Vec<ProjectSummary>,
    pub archived: Vec<ProjectSummary>,
}

impl ProjectList {
    pub fn counts(&self) -> ProjectCounts {
        ProjectCounts {
            active: self.active.len(),
            archived: self.archived.len(),
        }
    }
}

pub enum OpenProject {
    Focus,
    Loaded {
        project: ProjectSummary,
        board: Box<Board>,
    },
}

/// The host can keep this while a native dialog is visible. No locks are held.
pub struct DeleteRequest(ProjectSummary);

impl DeleteRequest {
    pub fn name(&self) -> &str {
        &self.0.name
    }
}

#[derive(Clone)]
pub struct ProjectCenter {
    base: PathBuf,
    owner: AccountId,
    session: Arc<()>,
    current: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl ProjectCenter {
    /// Construct once per authenticated session. The guard also needs to reject
    /// abandoned editor operations, including a switch away and back.
    pub fn new(
        base: &Path,
        owner: AccountId,
        current: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Self {
        Self {
            base: base.to_owned(),
            owner,
            session: Arc::new(()),
            current: Arc::new(current),
        }
    }

    /// Bind a worker to an editor generation without issuing a new login.
    /// A different project, tab or document revision can invalidate that job.
    pub fn for_selection(&self, current: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        let session = self.current.clone();
        Self {
            current: Arc::new(move || session() && current()),
            ..self.clone()
        }
    }

    fn check(&self) -> Result<()> {
        (self.current)().then_some(()).ok_or(ProjectError::Stale)
    }

    fn check_session(&self, project: &ProjectSummary) -> Result<()> {
        self.check()?;
        Arc::ptr_eq(&self.session, &project.session)
            .then_some(())
            .ok_or(ProjectError::Stale)
    }

    fn observe(&self, entry: Entry) -> Result<ProjectSummary> {
        let details = entry.details.ok_or(ProjectError::NotFound)?;
        Ok(ProjectSummary {
            details,
            version: Arc::new(entry.version),
            session: self.session.clone(),
        })
    }

    fn lock(&self) -> Result<Locked<'_>> {
        Locked::acquire(self, false)?.ok_or(ProjectError::NotFound)
    }

    pub fn list(&self) -> Result<ProjectList> {
        let mut list = ProjectList::default();
        if let Some(lock) = Locked::acquire(self, false)? {
            for entry in lock.inventory()? {
                if let Some(details) = &entry.details {
                    if details.archived_at.is_some() {
                        list.archived.push(self.observe(entry)?);
                    } else {
                        list.active.push(self.observe(entry)?);
                    }
                }
            }
        }
        for projects in [&mut list.active, &mut list.archived] {
            projects.sort_by(|a, b| {
                b.last_opened_at
                    .cmp(&a.last_opened_at)
                    .then_with(|| b.updated_at.cmp(&a.updated_at))
                    .then_with(|| a.id.cmp(&b.id))
            });
        }
        self.check()?;
        Ok(list)
    }

    /// Visit one verified document at a time, including archived projects.
    /// Inspection must not reopen a project or change its recency or revision.
    pub(crate) fn visit_documents(
        &self,
        mut visit: impl FnMut(&ProjectDetails, &Board),
    ) -> Result<()> {
        if let Some(lock) = Locked::acquire(self, false)? {
            for entry in lock.inventory()? {
                if let Some(details) = entry.details {
                    self.check()?;
                    let (_, board) = lock.read(&entry.version)?;
                    visit(&details, &board);
                }
            }
        }
        self.check()
    }

    pub fn recent(&self) -> Result<Vec<RecentProject>> {
        let mut projects = self.list()?.active;
        projects.sort_by_key(|p| std::cmp::Reverse(p.updated_at));
        let recent = projects
            .into_iter()
            .take(MAX_ACTIVE_PROJECTS)
            .map(|p| RecentProject {
                id: p.details.id,
                name: p
                    .details
                    .name
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" "),
                updated_at: p.details.updated_at,
                cover: p.details.preview_asset,
            })
            .collect();
        self.check()?;
        Ok(recent)
    }

    pub fn create(&self, name: &str, document: Snapshot) -> Result<ProjectSummary> {
        let name = title(name)?;
        let lock = Locked::acquire(self, true)?.ok_or(ProjectError::Storage)?;
        self.insert(&lock, name, document, None)
    }

    /// Keep the source unchanged, including its last-opened time. A pending
    /// snapshot may replace the copied content, never the ownership check.
    pub fn duplicate(
        &self,
        project: &ProjectSummary,
        name: &str,
        latest: Option<Snapshot>,
    ) -> Result<ProjectSummary> {
        self.check_session(project)?;
        if project.archived_at.is_some() {
            return Err(ProjectError::Archived);
        }
        let name = title(name)?;
        let lock = self.lock()?;
        let document = {
            let (workflow, board) = lock.read(&project.version)?;
            latest.unwrap_or_else(|| {
                Snapshot::from_workflow(&board, workflow, project.preview_asset.clone())
            })
        };
        self.insert(&lock, name, document, Some(&project.version))
    }

    fn insert(
        &self,
        lock: &Locked<'_>,
        name: String,
        document: Snapshot,
        source: Option<&records::Version>,
    ) -> Result<ProjectSummary> {
        let inventory = lock.inventory()?;
        records::counts(&inventory).check_create()?;
        let previous = inventory.iter().find(|e| e.details.is_none());
        let latest = inventory
            .iter()
            .filter_map(|e| e.details.as_ref())
            .map(|p| p.updated_at.max(p.last_opened_at))
            .max()
            .unwrap_or(0);
        let now = next_time(latest)?;
        let mut details = ProjectDetails {
            id: lock.new_id()?,
            name,
            created_at: now,
            updated_at: now,
            last_opened_at: now,
            archived_at: None,
            node_count: 0,
            asset_count: 0,
            preview_asset: None,
        };
        details.set_content(&document);
        let slot = match previous {
            Some(entry) => entry.version.slot,
            None => inventory
                .iter()
                .map(|e| e.version.slot)
                .max()
                .map_or(0, |slot| slot + 1),
        };
        self.observe(lock.commit(
            slot,
            previous.map(|e| &e.version),
            Some(details),
            &document.workflow,
            source,
        )?)
    }

    pub fn open(&self, id: &str, showing: Option<&ProjectSummary>) -> Result<OpenProject> {
        if !valid_id(id) {
            return Err(ProjectError::InvalidId);
        }
        let lock = self.lock()?;
        let inventory = lock.inventory()?;
        let entry = inventory
            .iter()
            .find(|entry| entry.details.as_ref().is_some_and(|p| p.id == id))
            .ok_or(ProjectError::NotFound)?;
        let mut details = entry.details.clone().ok_or(ProjectError::NotFound)?;
        if details.archived_at.is_some() {
            return Err(ProjectError::Archived);
        }
        if let Some(current) = showing.filter(|p| p.id == id) {
            self.check_session(current)?;
            if *current.version != entry.version {
                return Err(ProjectError::Stale);
            }
            return Ok(OpenProject::Focus);
        }
        let (content, board) = lock.read(&entry.version)?;
        let latest = inventory
            .iter()
            .filter_map(|e| e.details.as_ref())
            .map(|p| p.last_opened_at)
            .max()
            .unwrap_or(0);
        details.last_opened_at = next_time(latest)?;
        let project = self.observe(lock.replace(&entry.version, Some(details), &content)?)?;
        Ok(OpenProject::Loaded {
            project,
            board: Box::new(board),
        })
    }

    pub fn save(&self, project: &ProjectSummary, latest: Snapshot) -> Result<ProjectSummary> {
        self.edit(project, None, Some(latest))
    }

    /// Supplying the latest pending edits commits them with the new name in
    /// one atomic replace. A failed or stale save cannot publish a new title.
    pub fn rename(
        &self,
        project: &ProjectSummary,
        name: &str,
        latest: Option<Snapshot>,
    ) -> Result<ProjectSummary> {
        self.edit(project, Some(title(name)?), latest)
    }

    fn edit(
        &self,
        project: &ProjectSummary,
        name: Option<String>,
        latest: Option<Snapshot>,
    ) -> Result<ProjectSummary> {
        self.check_session(project)?;
        if project.archived_at.is_some() {
            return Err(ProjectError::Archived);
        }
        let lock = self.lock()?;
        let (original, _) = lock.read(&project.version)?;
        let mut details = project.details.clone();
        if let Some(name) = name {
            details.name = name;
        }
        details.updated_at = next_time(details.updated_at)?;
        let content = match &latest {
            Some(snapshot) => {
                details.set_content(snapshot);
                &snapshot.workflow
            }
            None => &original,
        };
        self.observe(lock.replace(&project.version, Some(details), content)?)
    }

    pub fn archive(&self, project: &ProjectSummary) -> Result<ProjectSummary> {
        self.set_archived(project, true)
    }

    pub fn restore(&self, project: &ProjectSummary) -> Result<ProjectSummary> {
        self.set_archived(project, false)
    }

    fn set_archived(&self, project: &ProjectSummary, archive: bool) -> Result<ProjectSummary> {
        self.check_session(project)?;
        let lock = self.lock()?;
        let (content, _) = lock.read(&project.version)?;
        if project.archived_at.is_some() == archive {
            self.check()?;
            return Ok(project.clone());
        }
        if !archive {
            records::counts(&lock.inventory()?).check_restore()?;
        }
        let mut details = project.details.clone();
        details.updated_at = next_time(details.updated_at)?;
        details.archived_at = archive.then_some(details.updated_at);
        self.observe(lock.replace(&project.version, Some(details), &content)?)
    }

    pub fn prepare_delete(&self, project: &ProjectSummary) -> Result<DeleteRequest> {
        self.check_session(project)?;
        if project.archived_at.is_none() {
            return Err(ProjectError::MustArchive);
        }
        self.lock()?.read(&project.version)?;
        self.check()?;
        Ok(DeleteRequest(project.clone()))
    }

    pub fn finish_delete(&self, request: DeleteRequest, confirmed: bool) -> Result<bool> {
        if !confirmed {
            return Ok(false);
        }
        self.check_session(&request.0)?;
        let lock = self.lock()?;
        lock.read(&request.0.version)?;
        // A vacant private slot can be reused. No unlink, trash or workspace API.
        lock.replace(&request.0.version, None, RawValue::NULL)?;
        Ok(true)
    }
}
