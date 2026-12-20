//! Account-bound image generation and editing. Keep one handle per workspace
//! and clone it into background jobs. A send is a single paid POST. Retrying a
//! failed download never repeats that POST or resolves another credential.
#[cfg(any(test, feature = "sample"))]
use crate::transport::Body;
use crate::{
    AccountId,
    chat::{Chat, ImageAccess},
};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use xingmang_media::Picture;

#[cfg(feature = "https")]
mod https;
mod memory;
mod options;
mod problem;
mod protocol;
mod queue;
mod recovery;
mod response;
#[cfg(test)]
mod tests;

pub use memory::Recovery;
pub use options::{
    Capability, Family, PRESETS, Quality, Request, Resolution, SizePolicy, capability,
};
pub use problem::Problem;
use protocol::Encoded;
use recovery::{Held, Receipt};
use response::Reply;

const DEADLINE: Duration = Duration::from_secs(320);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Stage {
    Queued,
    Preparing,
    Submitting,
    Processing,
    Downloading,
    Saving,
}

#[derive(Clone, Debug)]
pub struct Asset {
    pub id: String,
    pub picture: Picture,
    pub relay_request_id: Option<String>,
}

/// The host binds the project at construction. prepare must check the owner,
/// available disk space and actual writability before issuing a save grant.
/// read must resolve only assets belonging to this account and project.
pub trait ImageStore: Send + Sync {
    fn prepare(&self, account: AccountId) -> Result<Arc<dyn PaidStore>, Problem>;
    fn read(&self, account: AccountId, id: &str) -> Result<Picture, Problem>;
}

/// Write-only grant for the original paying account. Never redirect it to a
/// later login. Return a 43-character local asset identifier, never a path.
pub trait PaidStore: Send + Sync {
    fn save(&self, picture: &Picture, prompt: &str, after_stop: bool) -> Result<String, Problem>;
}

#[derive(Clone)]
pub struct Images {
    chat: Chat,
    store: Arc<dyn ImageStore>,
    queue: Arc<queue::Queue>,
    memory: Arc<memory::Memory>,
    held: Arc<Held>,
    gateway: Arc<dyn Gateway>,
}

impl Images {
    pub fn new(chat: Chat, store: Arc<dyn ImageStore>) -> Self {
        Self {
            chat,
            store,
            queue: Arc::default(),
            memory: Arc::default(),
            held: Arc::default(),
            gateway: Arc::new(Native),
        }
    }

    pub fn account(&self) -> AccountId {
        self.chat.account()
    }
    pub fn current(&self) -> bool {
        self.chat.current()
    }
    pub fn has_pending_work(&self) -> bool {
        self.recovery().has_pending_work()
    }
    pub fn dispatched(&self, request_id: &str) -> bool {
        self.queue.dispatched(request_id)
    }

    fn check(&self, stop: &AtomicBool) -> Result<(), Problem> {
        if stop.load(Ordering::Acquire) || !self.current() {
            return Err(Problem::Stopped);
        }
        Ok(())
    }

    /// On stop, detach the caller's UI immediately and leave this worker
    /// running. An already paid response will only reach the original store.
    /// Check the owning UI turn and login again before applying the result.
    pub fn send(
        &self,
        request: Request,
        stop: &AtomicBool,
        mut emit: impl FnMut(Stage),
    ) -> Result<Vec<Asset>, Problem> {
        request.validate()?;
        let mut slot = self
            .queue
            .acquire(self, &request.request_id, stop, &mut emit)?;
        emit(Stage::Preparing);
        self.check(stop)?;
        let deadline = slot.started + DEADLINE;
        let access = self
            .chat
            .for_image(&request.group, &request.model, stop, deadline)
            .map_err(|reason| match reason {
                crate::chat::Problem::Stopped => Problem::Stopped,
                crate::chat::Problem::Timeout => Problem::Timeout,
                crate::chat::Problem::Model => Problem::Model,
                other => Problem::Authorization(other),
            })?;
        let check = || {
            self.check(stop)?;
            if !valid(&access) || access.permit.account() != self.account() {
                return Err(Problem::Stopped);
            }
            if Instant::now() >= deadline {
                return Err(Problem::Timeout);
            }
            Ok(())
        };
        check()?;
        let grant = self.store.prepare(self.account())?;
        let mut sources = Vec::new();
        let mut bytes = 0;
        for id in &request.sources {
            check()?;
            let picture = self.store.read(self.account(), id)?;
            bytes += picture.original().len();
            if bytes > protocol::MAX_SOURCES {
                return Err(Problem::Source);
            }
            sources.push(picture);
        }
        check()?;
        let encoded = Encoded::build(&request, &sources)?;
        drop(sources);
        if encoded.body.len() > protocol::MAX_UPLOAD
            || encoded.content_type.is_empty()
            || encoded.endpoint.path().is_empty()
        {
            return Err(Problem::Source);
        }
        check()?;
        emit(Stage::Submitting);
        check()?;
        if access.key_id.is_some() {
            crate::Call::Models(self.account().realm(), &access.key)
                .validate(access.permit.owner.route)
                .map_err(|_| Problem::Offline)?;
        } else if !practice(&access) {
            return Err(Problem::Offline);
        }
        let detached = || stop.load(Ordering::Acquire) || !valid(&access);
        let mut progress = |step| {
            if !detached() {
                emit(step)
            }
        };
        let result = (|| {
            let mut begin = || {
                check()?;
                slot.mark()
            };
            let answer = self
                .gateway
                .post(&access, encoded, deadline, &mut begin, &mut progress)
                .inspect_err(|problem| {
                    // A confirmed connection failure before the POST went
                    // out is distinct from any later download or save error.
                    if *problem == Problem::Offline {
                        slot.unsent();
                    }
                })?;
            if Instant::now() >= deadline {
                return Err(Problem::Unconfirmed);
            }
            let entries = answer.entries(self.account().realm(), &access.key)?;
            let mut receipt = Receipt::new(grant, request.prompt, answer.relay_id, entries);
            let result = receipt.finish(self, false, &detached, &mut progress);
            if receipt.remote()
                && matches!(result, Err(Problem::MemoryOnly | Problem::DownloadHeld))
                && let Err(error) = self.held.keep(&request.request_id, receipt)
                && !matches!(result, Err(Problem::MemoryOnly))
            {
                return Err(error);
            }
            result
        })();
        if detached() {
            return Err(if self.dispatched(&request.request_id) {
                Problem::StoppedAfterSend
            } else {
                Problem::Stopped
            });
        }
        result
    }
}

fn valid(access: &ImageAccess) -> bool {
    access.permit.current()
        && access
            .key_id
            .is_none_or(|id| access.permit.provisioning.key_current(id))
}

fn practice(access: &ImageAccess) -> bool {
    #[cfg(any(feature = "sample", test))]
    if access.permit.owner.wire.chat_example() && access.key.is_empty() {
        return true;
    }
    let _ = access;
    false
}

trait Gateway: Send + Sync {
    fn post(
        &self,
        access: &ImageAccess,
        request: Encoded,
        deadline: Instant,
        begin: &mut dyn FnMut() -> Result<(), Problem>,
        emit: &mut dyn FnMut(Stage),
    ) -> Result<Reply, Problem>;
    fn download(&self, link: &str, manual: bool) -> Result<Picture, Problem>;
}

struct Native;

// A fixed synthetic 1x1 fixture, never generated by a model. A sample
// transport cannot receive an arbitrary URL even in a combined build.
#[cfg(any(test, feature = "sample"))]
const SAMPLE_PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

impl Gateway for Native {
    fn post(
        &self,
        access: &ImageAccess,
        request: Encoded,
        deadline: Instant,
        begin: &mut dyn FnMut() -> Result<(), Problem>,
        emit: &mut dyn FnMut(Stage),
    ) -> Result<Reply, Problem> {
        #[cfg(any(test, feature = "sample"))]
        if practice(access) {
            begin()?;
            emit(Stage::Processing);
            emit(Stage::Downloading);
            return Ok(Reply {
                status: 200,
                body: Body::new(
                    format!(r#"{{"data":[{{"b64_json":"{SAMPLE_PNG}"}}]}}"#).into_bytes(),
                ),
                relay_id: None,
            });
        }
        #[cfg(feature = "https")]
        if access.key_id.is_some() && access.permit.owner.wire.online() {
            return https::post(access, request, deadline, begin, emit);
        }
        let _ = (access, request, deadline, begin, emit);
        Err(Problem::Offline)
    }
    fn download(&self, link: &str, manual: bool) -> Result<Picture, Problem> {
        #[cfg(feature = "https")]
        {
            https::download(link, manual)
        }
        #[cfg(not(feature = "https"))]
        {
            let _ = (link, manual);
            Err(Problem::Offline)
        }
    }
}
