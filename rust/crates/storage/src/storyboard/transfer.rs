//! Transfer files contain a portable, versioned document only. The caller
//! chooses the input and authenticates the destination. Legacy browser slots
//! are supplied as text; this module never searches a profile for them.
use super::*;
use serde::de::{Deserializer, SeqAccess, Visitor};
use serde_json::{Value, value::RawValue};
use std::borrow::Cow;
use std::collections::BTreeMap;

const MAX_DRAFTS: usize = 20;
const IMPORTED: &str = "（导入）";
const VERIFY: &str = "旧视频工程尚未全部核对成功，已保留现有工程，下次可以继续迁入。";

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TransferFile {
    pub key: String,
    pub content: String,
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImportReport {
    pub added: usize,
    /// Capacity exclusions only. Identical and unreadable files do not count.
    pub skipped: usize,
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct MigrationReport {
    pub added: usize,
    pub complete: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Portable<'a> {
    version: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    updated_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    canvas_project_id: Option<&'a str>,
    project: &'a Project,
}

impl Item {
    /// The live editor remembers an explicit per-shot duration even when
    /// the global duration happens to match it. Version 1 drops the redundant
    /// override on reopen. Canonicalize the file without editing live state.
    fn for_file(&self) -> Cow<'_, Project> {
        let default = self.project.settings.seconds_per_shot;
        let mut project = Cow::Borrowed(&self.project);
        for (index, shot) in self.project.shots.iter().enumerate() {
            if shot.seconds == Some(default) {
                project.to_mut().shots[index].seconds = None;
            }
            if shot.unconfirmed
                && shot.unrecorded
                && shot.status != crate::story::ShotStatus::Generating
            {
                project.to_mut().shots[index].unrecorded = false;
            }
        }
        project
    }

    pub fn transfer(&self) -> Result<TransferFile> {
        self.validate()?;
        let content = serde_json::to_string(&Portable {
            version: 1,
            name: self.name.as_deref().and_then(clean_name),
            updated_at: self.updated_at,
            canvas_project_id: self.canvas_project_id.as_deref(),
            project: self.for_file().as_ref(),
        })
        .map_err(|_| INVALID)?;
        if content.len() > MAX_FILE_BYTES {
            return Err(LARGE);
        }
        Ok(TransferFile {
            key: self.id.clone(),
            content,
        })
    }

    pub(super) fn restore(key: &str, content: &str) -> Option<Self> {
        if !valid_key(key) || content.len() > MAX_FILE_BYTES {
            return None;
        }
        let value: Value = serde_json::from_str(content).ok()?;
        if value.get("version")?.as_u64() != Some(1) {
            return None;
        }
        let mut item = Self::new(key, Project::restore(value.get("project")?)?);
        item.name = value
            .get("name")
            .and_then(Value::as_str)
            .and_then(clean_name);
        item.updated_at = value
            .get("updatedAt")
            .and_then(Value::as_u64)
            .filter(|t| *t < 1_u64 << 53)
            .unwrap_or_default();
        item.canvas_project_id = value
            .get("canvasProjectId")
            .and_then(Value::as_str)
            .filter(|id| valid_key(id))
            .map(str::to_owned);
        item.validate().ok()?;
        Some(item)
    }

    pub(super) fn fingerprint(&self) -> Result<[u8; 32]> {
        let content = serde_json::to_vec(self.for_file().as_ref()).map_err(|_| INVALID)?;
        Ok(Sha256::digest(content).into())
    }

    pub(super) fn matches_legacy(&self, other: &Item) -> bool {
        let clips = |project: &Project| {
            project
                .shots
                .iter()
                .filter(|shot| shot.clip.is_some())
                .count()
        };
        self.project.title == other.project.title
            && self.project.settings.idea == other.project.settings.idea
            && self.project.shots.len() == other.project.shots.len()
            && clips(&self.project) == clips(&other.project)
    }
}

pub(super) type Known = BTreeMap<String, Option<[u8; 32]>>;

// On case-insensitive volumes, two differently cased keys cannot both
// occupy the same filename. Resolve this before showing the confirmation.
pub(super) fn slot(key: &str) -> String {
    if cfg!(any(windows, target_os = "macos")) {
        key.to_ascii_lowercase()
    } else {
        key.to_owned()
    }
}

pub(super) fn fork(item: &mut Item, known: &Known, content: [u8; 32]) -> bool {
    let mut free = None;
    // Search beyond gaps: a user may have removed the first fork, while a
    // later one still contains exactly the storyboard being imported.
    for attempt in 1..=MAX_PROJECTS {
        let suffix = if attempt == 1 {
            "-imported".to_owned()
        } else {
            format!("-imported-{attempt}")
        };
        let key = format!(
            "{}{}",
            &item.id[..item.id.len().min(64 - suffix.len())],
            suffix
        );
        match known.get(&slot(&key)) {
            Some(Some(other)) if *other == content => return false,
            None if free.is_none() => free = Some(key),
            _ => (),
        }
    }
    let Some(key) = free else {
        return false;
    };
    let base = truncate(
        &item.display_name(),
        MAX_NAME - IMPORTED.encode_utf16().count(),
    );
    item.name = clean_name(&format!("{base}{IMPORTED}"));
    item.id = key;
    true
}

#[derive(Deserialize)]
struct DraftBox {
    version: u8,
    #[serde(deserialize_with = "read_drafts")]
    drafts: LegacySource,
}

#[derive(Default)]
pub(super) struct LegacySource {
    pub items: Vec<Item>,
    pub invalid: usize,
    pub omitted: usize,
    unreadable: bool,
}

// A slot can hold twenty full projects. Avoid materializing an unbounded
// array of tiny invalid JSON values when the legacy export is damaged.
fn read_drafts<'de, D: Deserializer<'de>>(de: D) -> std::result::Result<LegacySource, D::Error> {
    struct Rows;
    impl<'de> Visitor<'de> for Rows {
        type Value = LegacySource;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("视频草稿列表")
        }
        fn visit_seq<A: SeqAccess<'de>>(
            self,
            mut rows: A,
        ) -> std::result::Result<LegacySource, A::Error> {
            let mut result = LegacySource::default();
            let mut index = 0;
            while let Some(raw) = rows.next_element::<&RawValue>()? {
                index += 1;
                if result.items.len() >= MAX_DRAFTS {
                    result.omitted += 1;
                    continue;
                }
                if raw.get().len() > MAX_FILE_BYTES {
                    return Err(serde::de::Error::custom(LARGE));
                }
                let Ok(row) = serde_json::from_str::<Value>(raw.get()) else {
                    result.invalid += 1;
                    continue;
                };
                let Some(time) = row["savedAt"].as_u64().filter(|v| *v < 1_u64 << 53) else {
                    result.invalid += 1;
                    continue;
                };
                let Some(project) = Project::restore(&row["project"]).filter(|p| !p.is_empty())
                else {
                    result.invalid += 1;
                    continue;
                };
                let mut key = row["id"]
                    .as_str()
                    .filter(|id| valid_key(id))
                    .unwrap_or("")
                    .to_owned();
                if key.is_empty()
                    || key == LEGACY_CURRENT
                    || result.items.iter().any(|item| item.id == key)
                {
                    // Stable replacements make retries idempotent after a partial copy.
                    key = format!("legacy-draft-{index}");
                    while result.items.iter().any(|item| item.id == key) {
                        key.push('-');
                    }
                }
                let mut item = Item::new(key, project);
                item.updated_at = time;
                result.items.push(item);
            }
            Ok(result)
        }
    }
    de.deserialize_seq(Rows)
}

pub(super) fn legacy_items(
    current: Option<&str>,
    drafts: Option<&str>,
) -> Result<(Vec<Item>, bool)> {
    let source = legacy_source(current, drafts)?;
    Ok((source.items, !source.unreadable))
}

pub(super) fn legacy_source(current: Option<&str>, drafts: Option<&str>) -> Result<LegacySource> {
    let mut source = LegacySource::default();
    if let Some(raw) = current.filter(|s| !s.is_empty()) {
        if raw.len() > MAX_FILE_BYTES {
            return Err(LARGE);
        }
        match serde_json::from_str::<Value>(raw)
            .ok()
            .as_ref()
            .and_then(Project::restore)
        {
            Some(project) if !project.is_empty() => {
                let mut item = Item::new(LEGACY_CURRENT, project);
                item.updated_at = now(0)?;
                source.items.push(item);
            }
            Some(_) => (),
            None => {
                source.unreadable = true;
                source.invalid += 1;
            }
        }
    }
    if let Some(raw) = drafts.filter(|s| !s.is_empty()) {
        if raw.len() > MAX_DRAFTS * MAX_FILE_BYTES {
            return Err(LARGE);
        }
        match serde_json::from_str::<DraftBox>(raw) {
            Ok(parsed) if parsed.version == 1 => {
                source.items.extend(parsed.drafts.items);
                source.invalid += parsed.drafts.invalid;
                source.omitted += parsed.drafts.omitted;
            }
            _ => {
                source.unreadable = true;
                source.invalid += 1;
            }
        }
    }
    Ok(source)
}

impl StoryboardStore {
    pub fn export(&self) -> Result<Vec<TransferFile>> {
        let files = self
            .list()?
            .iter()
            .map(Item::transfer)
            .collect::<Result<Vec<_>>>()?;
        self.check()?;
        Ok(files)
    }

    pub fn import(&self, files: &[TransferFile]) -> Result<ImportReport> {
        self.commit_import(&self.preview_import(files)?)
    }

    pub fn migrate_legacy(
        &self,
        current: Option<&str>,
        drafts: Option<&str>,
    ) -> Result<MigrationReport> {
        if Locked::open(self, false)?.is_some_and(|lock| lock.migrated) {
            return Ok(MigrationReport {
                added: 0,
                complete: true,
            });
        }
        let (items, readable) = legacy_items(current, drafts)?;
        let mut report = MigrationReport {
            added: 0,
            complete: readable,
        };
        if items.is_empty() {
            return Ok(report);
        }
        let mut locked = Locked::open(self, true)?.ok_or(IO)?;
        if locked.migrated {
            return Ok(MigrationReport {
                added: 0,
                complete: true,
            });
        }
        for item in items {
            let source = item.fingerprint()?;
            let existed = locked.contains(&item.id);
            if !existed {
                locked.publish(item.clone(), Some(source))?;
                report.added += 1;
            }
            let copy = locked.load(&item.id)?.ok_or(VERIFY)?;
            // Edits made after an earlier successful copy keep its original
            // fingerprint. A conflicting unrelated project gets no such pass.
            let already_verified =
                existed && copy.observed.as_ref().and_then(|s| s.legacy) == Some(source);
            if !already_verified && (!copy.matches_legacy(&item) || copy.fingerprint()? != source) {
                return Err(VERIFY);
            }
        }
        if report.complete {
            locked.mark_migrated()?;
        }
        Ok(report)
    }
}
