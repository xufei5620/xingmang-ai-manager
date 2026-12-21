//! Account-bound video jobs. Issue each logical paid POST once. Recovery reads
//! the matching local receipt and only calls the status and content endpoints.
//! Clone a workspace handle into workers; never block the UI on these methods.
use crate::{
    AccountId,
    chat::{Chat, ImageAccess},
};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use xingmang_account_core::video::Provider;
pub use xingmang_account_core::video::Request;
use xingmang_storage::{
    asset_library::AssetLibrary,
    video_library::{PaidSave, VideoAsset, VideoLibrary},
    video_tasks::{FinishedVideo, VideoRequest, VideoState, VideoTask, VideoTaskStore},
};

mod gateway;
#[cfg(feature = "https")]
mod https;
mod problem;
mod protocol;
mod response;
#[cfg(test)]
mod tests;
mod transfer;

use gateway::{Gateway, Grant, Native};
pub use problem::Problem;
use protocol::Encoded;
pub use protocol::{Audio, AudioSources};
use response::Reply;
use transfer::{Target, Transfer};

const SAMPLE_HASH: &str = "1118ba2d1ed8ad1d5cfd4696936133e2816be748cebc7664965f8c4f0fc7931a";

/// A fixed three-second H.264 test pattern, never inference. Generated locally
/// with FFmpeg lavfi testsrc=s=320x180:r=10:d=3,format=yuv420p. No audio.
pub fn sample_clip() -> &'static [u8] {
    include_bytes!("video/sample.mp4")
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Stage {
    Preparing,
    Submitting,
    Processing,
    Progress(u8),
    Delayed,
    Downloading,
    Saving,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Asset {
    pub id: String,
    pub task_id: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub duration_seconds: Option<f64>,
    pub relay_request_id: Option<String>,
}

impl Asset {
    fn new(clip: VideoAsset, task_id: String, relay_request_id: Option<String>) -> Self {
        Self {
            id: clip.id,
            task_id,
            width: clip.width,
            height: clip.height,
            duration_seconds: clip
                .duration_ms
                .filter(|&n| n > 0)
                .map(|n| n as f64 / 1000.),
            relay_request_id,
        }
    }
}

#[derive(Default)]
struct Jobs {
    active: HashMap<String, bool>,
    sent: VecDeque<String>,
}

struct Flight<'a> {
    jobs: &'a Mutex<Jobs>,
    id: &'a str,
}

// Independent windows can create separate handles for one directory. Match
// the store's private origin and attempt as well as the public IDs. A later
// login with a different directory must never attach to a prior user's work.
static FINISHING: Mutex<Vec<VideoTask>> = Mutex::new(Vec::new());

struct Finishing<'a>(&'a VideoTask);

impl<'a> Finishing<'a> {
    fn claim(task: &'a VideoTask) -> Result<Self, Problem> {
        let mut active = FINISHING.lock().map_err(|_| Problem::Busy)?;
        if active.contains(task) {
            return Err(Problem::Duplicate);
        }
        active.push(task.clone());
        Ok(Self(task))
    }
}

impl Drop for Finishing<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = FINISHING.lock() {
            active.retain(|task| task != self.0);
        }
    }
}

impl Flight<'_> {
    fn dispatched(&self, sent: bool) -> Result<(), Problem> {
        let mut jobs = self.jobs.lock().map_err(|_| Problem::Busy)?;
        *jobs.active.get_mut(self.id).ok_or(Problem::Busy)? = sent;
        Ok(())
    }
}

impl Drop for Flight<'_> {
    fn drop(&mut self) {
        if let Ok(mut jobs) = self.jobs.lock()
            && jobs.active.remove(self.id) == Some(true)
        {
            if jobs.sent.len() >= 2048 {
                jobs.sent.pop_front();
            }
            jobs.sent.push_back(self.id.to_owned());
        }
    }
}

#[derive(Clone)]
pub struct Videos {
    chat: Chat,
    project: Option<String>,
    library: VideoLibrary,
    tasks: VideoTaskStore,
    images: Option<AssetLibrary>,
    audio: Option<Arc<dyn AudioSources>>,
    jobs: Arc<Mutex<Jobs>>,
    gateway: Arc<dyn Gateway>,
}

impl Videos {
    pub fn new(
        chat: Chat,
        library: VideoLibrary,
        tasks: VideoTaskStore,
        project_id: Option<String>,
    ) -> Self {
        Self {
            chat,
            library,
            tasks,
            project: project_id,
            images: None,
            audio: None,
            jobs: Arc::default(),
            gateway: Arc::new(Native),
        }
    }

    pub fn with_sources(mut self, library: AssetLibrary) -> Self {
        self.images = Some(library);
        self
    }

    pub fn with_audio(mut self, source: Arc<dyn AudioSources>) -> Self {
        self.audio = Some(source);
        self
    }

    pub fn account(&self) -> AccountId {
        self.chat.account()
    }

    pub fn current(&self) -> bool {
        self.account().realm().supports_video()
            && self.chat.current()
            && self.library.account() == self.account()
            && self.tasks.account() == self.account()
            && self
                .images
                .as_ref()
                .is_none_or(|lib| lib.account() == self.account())
    }

    fn require_owner(&self) -> Result<(), Problem> {
        if !self.account().realm().supports_video() {
            return Err(Problem::Unsupported);
        }
        self.current().then_some(()).ok_or(Problem::Stopped)
    }

    pub fn dispatched(&self, id: &str) -> bool {
        self.jobs.lock().map_or(true, |j| {
            j.active.get(id) == Some(&true) || j.sent.iter().any(|v| v == id)
        })
    }

    fn claim<'a>(&'a self, id: &'a str, resume: bool) -> Result<Flight<'a>, Problem> {
        let mut jobs = self.jobs.lock().map_err(|_| Problem::Busy)?;
        if jobs.active.contains_key(id) || (!resume && jobs.sent.iter().any(|v| v == id)) {
            return Err(Problem::Duplicate);
        }
        if jobs.active.len() >= 4 {
            return Err(Problem::Busy);
        }
        jobs.active.insert(id.to_owned(), resume);
        Ok(Flight {
            jobs: &self.jobs,
            id,
        })
    }

    pub fn lookup(&self, id: &str) -> Result<VideoState, Problem> {
        self.require_owner()?;
        let state = self
            .tasks
            .lookup(self.project.as_deref(), id)
            .map_err(|_| Problem::Record)?;
        self.require_owner()?;
        Ok(state)
    }

    pub fn pending(&self) -> Result<Vec<VideoTask>, Problem> {
        self.require_owner()?;
        let mut rows = self.tasks.list().map_err(|_| Problem::Record)?;
        rows.retain(|t| t.account() == self.account() && t.request.project_id == self.project);
        self.require_owner()?;
        Ok(rows)
    }

    pub fn unconfirmed(&self) -> Result<Vec<VideoRequest>, Problem> {
        self.require_owner()?;
        let mut rows = self.tasks.unconfirmed().map_err(|_| Problem::Record)?;
        rows.retain(|r| r.project_id == self.project);
        self.require_owner()?;
        Ok(rows)
    }

    fn authorize<'a>(
        &self,
        group: &str,
        model: &str,
        stop: &'a AtomicBool,
    ) -> Result<Grant<'a>, Problem> {
        self.require_owner()?;
        Provider::for_model(model).ok_or(Problem::Unsupported)?;
        let access = self
            .chat
            .for_video(group, model, stop, Instant::now() + Duration::from_secs(60))
            .map_err(|e| match e {
                crate::chat::Problem::Stopped => Problem::Stopped,
                _ => Problem::Authorization(e),
            })?;
        let grant = Grant::new(access, stop)?;
        grant.check(false)?;
        Ok(grant)
    }

    pub fn send(
        &self,
        request: Request,
        stop: &AtomicBool,
        mut emit: impl FnMut(Stage),
    ) -> Result<Asset, Problem> {
        request.validate().map_err(Problem::Invalid)?;
        self.require_owner()?;
        if stop.load(Ordering::Acquire) {
            return Err(Problem::Stopped);
        }
        match self.lookup(&request.request_id)? {
            VideoState::Missing => {}
            VideoState::Unconfirmed => return Err(Problem::Unconfirmed),
            _ => return Err(Problem::Duplicate),
        }
        let flight = self.claim(&request.request_id, false)?;
        emit(Stage::Preparing);
        let grant = self.authorize(&request.group, &request.model, stop)?;
        if !grant.safe(&request.request_id) || !grant.safe(&request.group) {
            return Err(Problem::Record);
        }
        let paid = self.library.prepare_paid().map_err(|_| Problem::Output)?;
        grant.check(false)?;
        let encoded = Encoded::build(self, &request, &grant)?;
        let record = VideoRequest {
            project_id: self.project.clone(),
            request_id: request.request_id.clone(),
            group: request.group,
            model: request.model,
            prompt: grant.safe(&request.prompt).then_some(request.prompt),
        }
        .without_unsafe_prompt();
        grant.check(false)?;
        let mut reservation = self.tasks.reserve(record).map_err(|_| Problem::Record)?;
        emit(Stage::Submitting);
        grant.check(false)?;

        // The marker must be durable before a byte can leave. On a crash,
        // losing the ability to retry is preferable to a second charge.
        let mut marked = false;
        let receipt = self
            .gateway
            .post(&grant, encoded, &mut || {
                grant.check(false)?;
                reservation.mark_sent().map_err(|_| Problem::Record)?;
                marked = true;
                grant.check(false)?;
                flight.dispatched(true)
            })
            .and_then(|reply| reply.receipt(&grant));
        let (id, relay_id) = match receipt {
            Ok(r) if marked => r,
            Ok(_) => return Err(Problem::Record),
            Err(
                problem @ (Problem::Rejected(_)
                | Problem::Offline
                | Problem::Stopped
                | Problem::Busy),
            ) if marked => {
                flight.dispatched(false)?;
                reservation.reject().map_err(|_| Problem::Record)?;
                return Err(problem);
            }
            Err(problem) => return Err(problem),
        };
        // Even a stop immediately following a valid receipt must preserve the
        // task. A write failure after the store verified ownership may still
        // deliver the result into the paying account's original directory.
        let (task, recorded) = match reservation.accept(&id) {
            Ok(task) => (task, true),
            Err(_) => (
                reservation.task(&id).map_err(|_| Problem::RecordLost)?,
                false,
            ),
        };
        let _finishing = Finishing::claim(&task)?;
        let result = self.finish(&task, &grant, &paid, relay_id, &mut emit);
        if !recorded
            && !matches!(result, Ok(_) | Err(Problem::Failed | Problem::Cancelled))
            && self.tasks.register(&task).is_err()
        {
            return Err(Problem::RecordLost);
        }
        result
    }

    /// Resume by local request ID only. Neither a remote task ID nor an
    /// arbitrary download address is accepted from a project or UI action.
    pub fn resume(
        &self,
        id: &str,
        stop: &AtomicBool,
        mut emit: impl FnMut(Stage),
    ) -> Result<Asset, Problem> {
        if stop.load(Ordering::Acquire) {
            return Err(Problem::Stopped);
        }
        let task = match self.lookup(id)? {
            VideoState::Missing => return Err(Problem::Missing),
            VideoState::Unconfirmed => return Err(Problem::Unconfirmed),
            VideoState::Pending(task) => task,
            VideoState::Finished(clip) => {
                let asset = self
                    .library
                    .metadata(&clip.asset_id)
                    .map_err(|_| Problem::Missing)?;
                self.require_owner()?;
                if stop.load(Ordering::Acquire) {
                    return Err(Problem::Stopped);
                }
                return Ok(Asset::new(asset, clip.task_id, None));
            }
        };
        let _flight = self.claim(id, true)?;
        let _finishing = Finishing::claim(&task)?;
        // Another worker could have published the result between lookup and
        // claim. Don't authorize or fetch a superseded snapshot.
        if !matches!(self.lookup(id)?,VideoState::Pending(current) if current==task) {
            return Err(Problem::Duplicate);
        }
        emit(Stage::Preparing);
        let grant = self
            .authorize(&task.request.group, &task.request.model, stop)
            .map_err(|e| match e {
                Problem::Stopped => Problem::StoppedAfterSend,
                Problem::Authorization(
                    crate::chat::Problem::Timeout
                    | crate::chat::Problem::Service(
                        crate::Failure::Network | crate::Failure::Timeout | crate::Failure::Dns,
                    ),
                ) => Problem::PollInterrupted,
                Problem::Authorization(_) => Problem::PollRejected,
                other => other,
            })?;
        if !grant.safe(&task.task_id) || !response::valid_id(&task.task_id) {
            return Err(Problem::Record);
        }
        let paid = self.library.resume_paid().map_err(|_| Problem::Save)?;
        self.finish(&task, &grant, &paid, None, &mut emit)
    }

    fn finish(
        &self,
        task: &VideoTask,
        grant: &Grant<'_>,
        paid: &PaidSave,
        relay_id: Option<String>,
        emit: &mut dyn FnMut(Stage),
    ) -> Result<Asset, Problem> {
        if task.account() != self.account() || task.request.project_id != self.project {
            return Err(Problem::Record);
        }
        grant.check(true)?;
        emit(Stage::Processing);
        let id = &task.task_id;
        let descriptor = match response::poll(&*self.gateway, grant, id, emit) {
            Err(e @ (Problem::Failed | Problem::Cancelled)) => {
                self.tasks.fail(task).map_err(|_| Problem::Record)?;
                return Err(e);
            }
            other => other?,
        };
        grant.check(true)?;
        emit(Stage::Downloading);
        let clip = transfer::fetch(&*self.gateway, grant, id, &descriptor, paid, emit)?;
        let asset = Asset::new(clip, id.clone(), relay_id);
        // A failed ledger update must not hide a paid, already saved clip.
        // The original receipt can still be queried without another POST.
        let finished = FinishedVideo {
            task_id: id.clone(),
            asset_id: asset.id.clone(),
            width: asset.width,
            height: asset.height,
            duration_seconds: asset.duration_seconds,
        };
        if self.tasks.finish(task, &finished).is_err() {
            // A lost rename acknowledgement is safe to reconcile: finish
            // accepts only this attempt and this exact same local asset.
            if self.tasks.finish(task, &finished).is_err() {
                let _ = self.tasks.register(task);
            }
        }
        grant.check(true)?;
        Ok(asset)
    }
}
