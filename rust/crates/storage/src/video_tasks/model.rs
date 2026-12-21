use super::*;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::value::RawValue;
use std::collections::HashSet;
use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VideoRequest {
    pub project_id: Option<String>,
    pub request_id: String,
    pub group: String,
    pub model: String,
    pub prompt: Option<String>,
}

// A request may be embedded in an error or a worker's debug output.
impl fmt::Debug for VideoRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VideoRequest").finish_non_exhaustive()
    }
}

/// A canvas run is recorded as a unit, never a partial set of identifiers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VideoCorrelation {
    pub run_id: String,
    pub node_id: String,
    pub attempt_id: String,
    pub graph_revision: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FinishedVideo {
    pub task_id: String,
    pub asset_id: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub duration_seconds: Option<f64>,
}

/// The private fields are attached by the store, never deserialized from a
/// service response. Even reused request and task IDs need the same attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoTask {
    pub request: VideoRequest,
    pub task_id: String,
    pub correlation: Option<VideoCorrelation>,
    pub(super) origin: Origin,
    pub(super) attempt: u64,
}

impl VideoTask {
    pub fn account(&self) -> AccountId {
        self.origin.owner
    }

    pub fn created_at_ms(&self) -> u64 {
        self.attempt
    }

    pub(super) fn pending(&self) -> Pending {
        Pending {
            submission: Submission {
                request: self.request.clone(),
                correlation: self.correlation.clone(),
                attempt: self.attempt,
            },
            task_id: self.task_id.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum VideoState {
    Missing,
    Unconfirmed,
    Pending(VideoTask),
    Finished(FinishedVideo),
}

fn sensitive(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    [
        "://",
        "apikey",
        "api_key",
        "api-key",
        "accesstoken",
        "access_token",
        "refresh_token",
        "refreshtoken",
        "authorization",
        "bearer ",
        "cookie=",
        "token=",
        "signature=",
        "x-amz-",
    ]
    .iter()
    .any(|part| lower.contains(part))
        || lower
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '-')
            .any(|word| word.starts_with("sk-"))
}

fn short(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max * 3
        && value.trim() == value
        && value.encode_utf16().count() <= max
        && !value.chars().any(char::is_control)
        && !sensitive(value)
}

pub(super) fn valid_key(project: Option<&str>, request: &str) -> bool {
    short(request, 160)
        && project.is_none_or(|id| {
            id.len() == 36
                && id.bytes().enumerate().all(|(i, b)| {
                    if matches!(i, 8 | 13 | 18 | 23) {
                        b == b'-'
                    } else {
                        b.is_ascii_digit() || matches!(b, b'a'..=b'f')
                    }
                })
        })
}

pub(super) fn valid_task(id: &str) -> bool {
    id.len() <= 256
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
        && !sensitive(id)
}

impl VideoRequest {
    /// The original prompt goes to generation. Only its optional local label
    /// is omitted if it looks like a credential, remote address or bad text.
    #[must_use]
    pub fn without_unsafe_prompt(mut self) -> Self {
        self.prompt = self.prompt.filter(|s| Self::valid_prompt(s));
        self
    }

    fn valid_prompt(s: &str) -> bool {
        !s.is_empty()
            && s.len() <= 6_000
            && s.trim() == s
            && s.encode_utf16().count() <= 2_000
            && !s
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            && !sensitive(s)
    }

    pub(super) fn valid(&self) -> bool {
        valid_key(self.project_id.as_deref(), &self.request_id)
            && short(&self.group, 128)
            && short(&self.model, 128)
            && self.prompt.as_deref().is_none_or(Self::valid_prompt)
    }
}

impl VideoCorrelation {
    pub(super) fn valid(&self) -> bool {
        [&self.run_id, &self.node_id, &self.attempt_id]
            .iter()
            .all(|s| short(s, 256))
            && self.graph_revision.len() == 64
            && self
                .graph_revision
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    }
}

impl FinishedVideo {
    pub(super) fn valid(&self) -> bool {
        valid_task(&self.task_id)
            && self.asset_id.len() == 43
            && self
                .asset_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            && self.width != Some(0)
            && self.height != Some(0)
            && self
                .duration_seconds
                .is_none_or(|n| n.is_finite() && n > 0.0)
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Submission {
    pub request: VideoRequest,
    pub correlation: Option<VideoCorrelation>,
    pub attempt: u64,
}

impl Submission {
    pub fn task(&self, origin: Origin, id: &str) -> VideoTask {
        VideoTask {
            request: self.request.clone(),
            task_id: id.to_owned(),
            correlation: self.correlation.clone(),
            origin,
            attempt: self.attempt,
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Pending {
    pub submission: Submission,
    pub task_id: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Finished {
    pub request_id: String,
    pub project_id: Option<String>,
    pub attempt: u64,
    pub clip: FinishedVideo,
}

// A malformed completed clip can never invalidate paid tasks waiting for
// recovery. Read each row in isolation, still rejecting duplicate object keys.
fn finished<'de, D: Deserializer<'de>>(de: D) -> std::result::Result<Vec<Finished>, D::Error> {
    Ok(Vec::<&RawValue>::deserialize(de)?
        .into_iter()
        .filter_map(|row| serde_json::from_str::<Finished>(row.get()).ok())
        .filter(|row| valid_key(row.project_id.as_deref(), &row.request_id) && row.clip.valid())
        .take(MAX_FINISHED_VIDEO_TASKS)
        .collect())
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Ledger {
    version: u8,
    owner: String,
    latest: u64,
    pub tasks: Vec<Pending>,
    pub unconfirmed: Vec<Submission>,
    #[serde(default, deserialize_with = "finished")]
    pub finished: Vec<Finished>,
}

impl Ledger {
    pub fn empty(owner: String) -> Self {
        Self {
            version: 1,
            owner,
            latest: 0,
            tasks: vec![],
            unconfirmed: vec![],
            finished: vec![],
        }
    }

    pub fn decode(bytes: &[u8], owner: &str) -> Result<Self> {
        let mut data: Self = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
        if data.version != 1
            || data.owner != owner
            || data.tasks.len() + data.unconfirmed.len() > MAX_VIDEO_TASKS
            || data.unconfirmed.len() > MAX_UNCONFIRMED_VIDEO_REQUESTS
        {
            return Err(INVALID);
        }
        let mut requests = HashSet::new();
        let mut tasks = HashSet::new();
        let mut attempts = HashSet::new();
        for entry in data
            .tasks
            .iter()
            .map(|t| &t.submission)
            .chain(&data.unconfirmed)
        {
            if !entry.request.valid()
                || entry.correlation.as_ref().is_some_and(|c| !c.valid())
                || entry.attempt == 0
                || entry.attempt > data.latest
                || !attempts.insert(entry.attempt)
                || !requests.insert(entry.request.request_id.clone())
            {
                return Err(INVALID);
            }
        }
        for entry in &data.tasks {
            if !valid_task(&entry.task_id) || !tasks.insert(entry.task_id.clone()) {
                return Err(INVALID);
            }
        }
        data.finished.retain(|row| {
            if row.attempt == 0
                || row.attempt > data.latest
                || attempts.contains(&row.attempt)
                || requests.contains(&row.request_id)
                || tasks.contains(&row.clip.task_id)
            {
                return false;
            }
            attempts.insert(row.attempt);
            requests.insert(row.request_id.clone());
            tasks.insert(row.clip.task_id.clone());
            true
        });
        Ok(data)
    }

    pub fn next(&mut self) -> Result<u64> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| UNAVAILABLE)?
            .as_millis() as u64;
        self.latest = now.max(self.latest.checked_add(1).ok_or(INVALID)?);
        Ok(self.latest)
    }

    pub fn lookup(&self, origin: Origin, project: Option<&str>, id: &str) -> Result<VideoState> {
        if let Some(t) = self
            .tasks
            .iter()
            .find(|t| t.submission.request.request_id == id)
        {
            if project != t.submission.request.project_id.as_deref() {
                return Err(CHANGED);
            }
            return Ok(VideoState::Pending(t.submission.task(origin, &t.task_id)));
        }
        if let Some(t) = self.unconfirmed.iter().find(|t| t.request.request_id == id) {
            return (project == t.request.project_id.as_deref())
                .then_some(VideoState::Unconfirmed)
                .ok_or(CHANGED);
        }
        if let Some(t) = self.finished.iter().find(|t| t.request_id == id) {
            return (project == t.project_id.as_deref())
                .then(|| VideoState::Finished(t.clip.clone()))
                .ok_or(CHANGED);
        }
        Ok(VideoState::Missing)
    }

    pub fn check_new(&self, origin: Origin, request: &VideoRequest) -> Result<()> {
        if self.lookup(origin, request.project_id.as_deref(), &request.request_id)?
            != VideoState::Missing
        {
            return Err(DUPLICATE);
        }
        if self.unconfirmed.len() >= MAX_UNCONFIRMED_VIDEO_REQUESTS {
            return Err(UNCERTAIN_FULL);
        }
        if self.tasks.len() + self.unconfirmed.len() >= MAX_VIDEO_TASKS {
            return Err(FULL);
        }
        Ok(())
    }

    /// Move the exact intent to pending. Receiving a callback twice cannot
    /// resurrect a failed task, replace an accepted receipt or reuse a clip.
    pub fn register(&mut self, task: &VideoTask) -> Result<bool> {
        let pending = task.pending();
        if self.tasks.contains(&pending) {
            return Ok(false);
        }
        if self.tasks.iter().any(|t| t.task_id == task.task_id)
            || self.finished.iter().any(|t| t.clip.task_id == task.task_id)
        {
            return Err(DUPLICATE);
        }
        let index = self
            .unconfirmed
            .iter()
            .position(|u| *u == pending.submission)
            .ok_or(CHANGED)?;
        self.unconfirmed.remove(index);
        self.tasks.insert(0, pending);
        Ok(true)
    }
}
