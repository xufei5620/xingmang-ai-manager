//! A preview owns the exact incoming projects. Confirmation never reopens
//! an external file or silently recomputes conflicts against a changed library.
use super::disk::Inventory;
use super::transfer::{Known, fork, legacy_source, slot};
use super::*;
use crate::story::ShotStatus;

const STALE: &str = "视频工程或登录状态已变化，请重新预览后再导入。";
const PARTIAL: &str = "部分视频工程已保存，请重新预览后继续导入。";

#[derive(Clone, PartialEq, Eq)]
pub struct ImportRow {
    pub name: String,
    pub detail: String,
    pub action: &'static str,
    pub conflict: bool,
}

impl ImportRow {
    fn new(item: &Item, action: &'static str, conflict: bool) -> Self {
        Self {
            name: item.display_name(),
            detail: item.project.draft_progress(),
            action,
            conflict,
        }
    }
}

impl fmt::Debug for ImportRow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ImportRow")
            .field("action", &self.action)
            .field("conflict", &self.conflict)
            .finish_non_exhaustive()
    }
}

struct Plan {
    store: StoryboardStore,
    prior: Inventory,
    legacy: bool,
    items: Vec<Item>,
    skipped: usize,
}

/// Counts and labels are for display only. The write set and the original
/// session are kept private and shared across clones of this preview.
#[derive(Clone)]
pub struct ImportPreview {
    pub added: usize,
    pub skipped: usize,
    pub forked: usize,
    pub duplicates: usize,
    pub invalid: usize,
    /// Number of external shot receipts removed from projects being added.
    pub detached: usize,
    pub rows: Vec<ImportRow>,
    plan: Arc<Plan>,
}

impl fmt::Debug for ImportPreview {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ImportPreview")
            .field("added", &self.added)
            .field("skipped", &self.skipped)
            .field("forked", &self.forked)
            .field("duplicates", &self.duplicates)
            .field("invalid", &self.invalid)
            .field("detached", &self.detached)
            .finish_non_exhaustive()
    }
}

impl ImportPreview {
    pub fn is_legacy(&self) -> bool {
        self.plan.legacy
    }
}

/// The wire decoder already discards runtime fields. Remove the durable
/// lookup capability as well, preserving completed clips and their trims.
fn detach(item: &mut Item) -> usize {
    let mut count = 0;
    for shot in &mut item.project.shots {
        if shot.request_id.take().is_some() {
            count += 1;
            shot.unconfirmed = false;
            shot.unrecorded = false;
            shot.error = None;
            shot.status = if shot.clip.is_some() {
                ShotStatus::Done
            } else {
                ShotStatus::Idle
            };
        }
    }
    count
}

impl StoryboardStore {
    /// In-memory merges may include multiple versions of a single project.
    /// The file reader imposes stricter envelope rules on transfer packages.
    pub fn preview_import(&self, files: &[TransferFile]) -> Result<ImportPreview> {
        self.check()?;
        if files.len() > MAX_PROJECTS
            || files.iter().any(|f| f.content.len() > MAX_FILE_BYTES)
            || files.iter().map(|f| f.content.len()).sum::<usize>() > MAX_TOTAL_BYTES
        {
            return Err(LARGE);
        }
        self.plan_import(
            files
                .iter()
                .map(|file| Item::restore(&file.key, &file.content)),
            false,
            0,
            0,
        )
    }

    /// Unlike automatic migration of trusted profile slots, importing an
    /// explicitly selected draft is repeatable and cannot set a global marker.
    pub fn preview_legacy(
        &self,
        current: Option<&str>,
        drafts: Option<&str>,
    ) -> Result<ImportPreview> {
        self.check()?;
        let source = legacy_source(current, drafts)?;
        self.plan_import(
            source.items.into_iter().map(Some),
            true,
            source.invalid,
            source.omitted,
        )
    }

    fn plan_import(
        &self,
        incoming: impl Iterator<Item = Option<Item>>,
        legacy: bool,
        mut invalid: usize,
        mut skipped: usize,
    ) -> Result<ImportPreview> {
        let prior = Locked::preview(self)?;
        let mut known: Known = prior
            .known
            .iter()
            .map(|(key, hash)| (slot(key), *hash))
            .collect();
        let mut total = prior.total;
        let mut items = Vec::new();
        let mut rows = Vec::new();
        let mut forked = 0;
        let mut duplicates = 0;
        let mut detached = 0;
        let scope = self.scope();
        for candidate in incoming {
            self.check()?;
            let Some(mut item) = candidate else {
                invalid += 1;
                rows.push(ImportRow {
                    name: "无法读取的工程".into(),
                    detail: "内容损坏、为空或版本不兼容".into(),
                    action: "跳过",
                    conflict: false,
                });
                continue;
            };
            let original = item.fingerprint()?;
            let removed = detach(&mut item);
            let content = if removed == 0 {
                original
            } else {
                item.fingerprint()?
            };
            let mut conflict = false;
            if let Some(local) = known.get(&slot(&item.id)) {
                if *local == Some(original)
                    || *local == Some(content)
                    || !fork(&mut item, &known, content)
                {
                    duplicates += 1;
                    rows.push(ImportRow::new(&item, "已有相同内容", false));
                    continue;
                }
                conflict = true;
            }
            let size = match disk::import_size(&scope, &item) {
                Ok(size) => size,
                Err(LARGE) => MAX_FILE_BYTES + 1,
                Err(error) => return Err(error),
            };
            if prior.known.len() + items.len() >= MAX_PROJECTS
                || size > MAX_FILE_BYTES
                || total + size > MAX_TOTAL_BYTES
            {
                skipped += 1;
                rows.push(ImportRow::new(&item, "超出容量，跳过", conflict));
                continue;
            }
            total += size;
            known.insert(slot(&item.id), Some(content));
            detached += removed;
            forked += usize::from(conflict);
            rows.push(ImportRow::new(
                &item,
                if conflict { "另存副本" } else { "新增" },
                conflict,
            ));
            items.push(item);
        }
        self.check()?;
        Ok(ImportPreview {
            added: items.len(),
            skipped,
            forked,
            duplicates,
            invalid,
            detached,
            rows,
            plan: Arc::new(Plan {
                store: self.clone(),
                prior,
                legacy,
                items,
                skipped,
            }),
        })
    }

    pub fn commit_import(&self, preview: &ImportPreview) -> Result<ImportReport> {
        let plan = &preview.plan;
        self.check()?;
        if self.owner != plan.store.owner
            || self.base != plan.store.base
            || !Arc::ptr_eq(&self.current, &plan.store.current)
            || preview.added != plan.items.len()
            || preview.skipped != plan.skipped
        {
            return Err(STALE);
        }
        let report = ImportReport {
            added: plan.items.len(),
            skipped: plan.skipped,
        };
        if plan.items.is_empty() {
            if Locked::preview(self)? != plan.prior {
                return Err(STALE);
            }
            self.check()?;
            return Ok(report);
        }
        if plan.prior.missing() && !Locked::preview(self)?.missing() {
            return Err(STALE);
        }
        let mut locked = Locked::open(self, plan.prior.missing())?.ok_or(STALE)?;
        if !locked.matches(&plan.prior)? {
            return Err(STALE);
        }
        for (index, item) in plan.items.iter().enumerate() {
            // Never replace a file. A failed batch leaves individually
            // verified copies, which the next preview recognizes as duplicates.
            let saved = locked
                .publish(item.clone(), None)
                .map_err(|err| if index == 0 { err } else { PARTIAL })?;
            let copy = locked.observed(&saved).map_err(|_| COMMITTED)?;
            if !copy.matches_legacy(item) || copy.fingerprint()? != item.fingerprint()? {
                return Err(COMMITTED);
            }
        }
        locked.check().map_err(|_| COMMITTED)?;
        Ok(report)
    }
}
