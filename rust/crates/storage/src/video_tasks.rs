//! One recovery ledger per video-capable account. Reserve before dispatch,
//! persist the intent immediately before POST, then record the server's ID.
//! Polling, download addresses and credentials never enter this module.
mod disk;
mod model;
#[cfg(test)]
mod tests;

use disk::Locked;
use model::{Finished, Ledger, Submission, valid_key, valid_task};
pub use model::{FinishedVideo, VideoCorrelation, VideoRequest, VideoState, VideoTask};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use xingmang_account_core::AccountId;

pub type Result<T> = std::result::Result<T, &'static str>;
pub const MAX_VIDEO_TASKS: usize = 200;
pub const MAX_FINISHED_VIDEO_TASKS: usize = 100;
pub const MAX_UNCONFIRMED_VIDEO_REQUESTS: usize = 100;
const MAX_FILE_BYTES: usize = 2 * 1024 * 1024;
const INVALID: &str = "视频任务记录不完整、格式无效或归属不符，已保留原文件。";
const UNAVAILABLE: &str = "无法安全读写视频任务记录，请检查本地目录、权限和磁盘空间。";
const CHANGED: &str = "账号、项目或视频任务已变化，请重新打开核对。";
const DUPLICATE: &str = "此视频请求或任务已登记，请查看现有记录，避免重复付费。";
const FULL: &str = "视频任务恢复空间已满，最多可保留 200 个待恢复任务。";
const UNCERTAIN_FULL: &str = "已有 100 个视频请求的提交结果待确认，请先核对已有记录。";
const UNSUPPORTED: &str = "当前账号不支持视频生成。";

type Identity = (u64, u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Origin {
    owner: AccountId,
    identity: Identity,
}

// A second window can construct its own store. Share pre-dispatch claims by
// verified directory identity. Other processes recheck disk capacity under
// the file lock before sending. No pending or uncertain row is ever evicted.
static CLAIMS: Mutex<Vec<(Identity, String)>> = Mutex::new(Vec::new());

#[derive(Clone)]
pub struct VideoTaskStore {
    base: PathBuf,
    owner: AccountId,
    current: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl VideoTaskStore {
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

    pub fn lookup(&self, project_id: Option<&str>, request_id: &str) -> Result<VideoState> {
        if !valid_key(project_id, request_id) {
            return Err(INVALID);
        }
        let Some(locked) = Locked::open(self, false, None)? else {
            return Ok(VideoState::Missing);
        };
        let result = locked.data.lookup(locked.origin, project_id, request_id)?;
        self.check()?;
        Ok(result)
    }

    /// The only work eligible for automatic resumption is a known receipt.
    pub fn list(&self) -> Result<Vec<VideoTask>> {
        let Some(locked) = Locked::open(self, false, None)? else {
            return Ok(vec![]);
        };
        let tasks = locked
            .data
            .tasks
            .iter()
            .map(|t| t.submission.task(locked.origin, &t.task_id))
            .collect();
        self.check()?;
        Ok(tasks)
    }

    pub fn unconfirmed(&self) -> Result<Vec<VideoRequest>> {
        let Some(locked) = Locked::open(self, false, None)? else {
            return Ok(vec![]);
        };
        let requests = locked
            .data
            .unconfirmed
            .into_iter()
            .map(|u| u.request)
            .collect();
        self.check()?;
        Ok(requests)
    }

    pub fn reserve(&self, request: VideoRequest) -> Result<VideoReservation> {
        self.reserve_for_run(request, None)
    }

    pub fn reserve_for_run(
        &self,
        request: VideoRequest,
        correlation: Option<VideoCorrelation>,
    ) -> Result<VideoReservation> {
        if !request.valid() || correlation.as_ref().is_some_and(|c| !c.valid()) {
            return Err(INVALID);
        }
        let locked = Locked::open(self, true, None)?.ok_or(UNAVAILABLE)?;
        let origin = locked.origin;
        locked.data.check_new(origin, &request)?;
        let mut claims = CLAIMS.lock().map_err(|_| UNAVAILABLE)?;
        let mut count = 0;
        for (_, id) in claims.iter().filter(|(key, _)| *key == origin.identity) {
            if *id == request.request_id {
                return Err(DUPLICATE);
            }
            count += 1;
        }
        if locked.data.tasks.len() + locked.data.unconfirmed.len() + count >= MAX_VIDEO_TASKS {
            return Err(FULL);
        }
        claims.push((origin.identity, request.request_id.clone()));
        Ok(VideoReservation {
            store: self.clone(),
            origin,
            submission: Submission {
                request,
                correlation,
                attempt: 0,
            },
            verified_receipt: None,
        })
    }

    /// Retry only the local registration after a failed write. Never POST.
    pub fn register(&self, task: &VideoTask) -> Result<()> {
        if !valid_task(&task.task_id) {
            return Err(INVALID);
        }
        let mut locked = Locked::reopen(self, task.origin)?;
        if locked.data.register(task)? {
            locked.commit(|| Ok(()))?;
        }
        Ok(())
    }

    /// Publish the original asset and retire the exact pending task in the
    /// same rename. Repeated completions may only confirm the same result.
    pub fn finish(&self, task: &VideoTask, clip: &FinishedVideo) -> Result<()> {
        if clip.task_id != task.task_id || !clip.valid() {
            return Err(INVALID);
        }
        let mut locked = Locked::reopen(self, task.origin)?;
        if let Some(row) = locked
            .data
            .finished
            .iter()
            .find(|r| r.attempt == task.attempt)
        {
            return (row.clip == *clip
                && row.request_id == task.request.request_id
                && row.project_id == task.request.project_id)
                .then_some(())
                .ok_or(CHANGED);
        }
        Self::retire(&mut locked.data, task)?;
        locked.data.finished.insert(
            0,
            Finished {
                request_id: task.request.request_id.clone(),
                project_id: task.request.project_id.clone(),
                attempt: task.attempt,
                clip: clip.clone(),
            },
        );
        locked.data.finished.truncate(MAX_FINISHED_VIDEO_TASKS);
        locked.commit(|| Ok(()))
    }

    /// Only for a confirmed terminal failure; stops and polling errors leave
    /// the receipt in place.
    pub fn fail(&self, task: &VideoTask) -> Result<()> {
        let mut locked = Locked::reopen(self, task.origin)?;
        Self::retire(&mut locked.data, task)?;
        locked.commit(|| Ok(()))
    }

    fn retire(data: &mut Ledger, task: &VideoTask) -> Result<()> {
        // A paid download may have succeeded while its receipt could not be
        // written. In that case consume its still-matching intent directly.
        data.register(task)?;
        data.tasks.retain(|t| t.submission.attempt != task.attempt);
        Ok(())
    }
}

#[must_use]
pub struct VideoReservation {
    store: VideoTaskStore,
    origin: Origin,
    submission: Submission,
    verified_receipt: Option<String>,
}

impl VideoReservation {
    fn release(&self) {
        if let Ok(mut claims) = CLAIMS.lock() {
            claims.retain(|(key, id)| {
                *key != self.origin.identity || *id != self.submission.request.request_id
            });
        }
    }

    /// Must succeed before the paid request leaves. Dropping the reservation
    /// afterwards means delivery is uncertain, including a process crash.
    pub fn mark_sent(&mut self) -> Result<()> {
        if self.submission.attempt != 0 {
            return Err(DUPLICATE);
        }
        let mut locked = Locked::open(&self.store, false, None)?.ok_or(CHANGED)?;
        if locked.origin != self.origin {
            return Err(CHANGED);
        }
        locked
            .data
            .check_new(self.origin, &self.submission.request)?;
        let mut intent = self.submission.clone();
        intent.attempt = locked.data.next()?;
        locked.data.unconfirmed.insert(0, intent.clone());
        locked.commit(|| self.store.check())?;
        self.submission = intent;
        self.release();
        Ok(())
    }

    /// A late response has only the original account's write capability. No
    /// read of that account is exposed to the newly logged-in user.
    pub fn accept(&mut self, task_id: &str) -> Result<VideoTask> {
        if !valid_task(task_id) || self.submission.attempt == 0 {
            return Err(INVALID);
        }
        if self
            .verified_receipt
            .as_deref()
            .is_some_and(|id| id != task_id)
        {
            return Err(CHANGED);
        }
        let task = self.submission.task(self.origin, task_id);
        let mut locked = Locked::reopen(&self.store, self.origin)?;
        let changed = locked.data.register(&task)?;
        self.verified_receipt = Some(task_id.into());
        if changed {
            locked.commit(|| Ok(()))?;
        }
        Ok(task)
    }

    /// A transient write failure after verification must not lose an
    /// accepted clip. A conflicting receipt cannot use this fallback.
    pub fn task(&self, task_id: &str) -> Result<VideoTask> {
        if self.verified_receipt.as_deref() != Some(task_id) {
            return Err(CHANGED);
        }
        Ok(self.submission.task(self.origin, task_id))
    }

    /// Only for an explicit rejection or cancellation before dispatch.
    pub fn reject(self) -> Result<()> {
        if self.submission.attempt == 0 {
            return Ok(());
        }
        if self.verified_receipt.is_some() {
            return Err(CHANGED);
        }
        let mut locked = Locked::reopen(&self.store, self.origin)?;
        let index = locked
            .data
            .unconfirmed
            .iter()
            .position(|u| *u == self.submission)
            .ok_or(CHANGED)?;
        locked.data.unconfirmed.remove(index);
        locked.commit(|| Ok(()))
    }
}

impl Drop for VideoReservation {
    fn drop(&mut self) {
        if self.submission.attempt == 0 {
            self.release();
        }
    }
}
