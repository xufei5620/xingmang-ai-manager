//! Text chat is bound to one authenticated login and its selected route.
//! Call these blocking methods on a worker. Only model metadata, application
//! errors and decoded deltas cross the boundary. One send is one attempt:
//! neither a partial answer nor a transport failure triggers a paid retry.
use crate::{
    AccountId, Call, Failure, Realm, Session,
    chat_stream::{ChatStream, Event, Outcome, Received, StreamError, TOTAL_TIMEOUT},
    installation::Installation,
    provision::{Op, decode},
    transport::Body,
};
use std::{
    io::ErrorKind,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Instant,
};
use xingmang_account_core::chat_models::{Group, Mode};

mod credentials;
#[cfg(feature = "https")]
mod https;
mod protocol;
#[cfg(any(test, feature = "sample"))]
mod sample;
#[cfg(test)]
mod tests;

#[cfg(feature = "https")]
pub(crate) use https::execute;
pub use protocol::{Message, Parameters, Request, Role};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Problem {
    Service(Failure),
    InvalidMessages,
    InvalidParameters,
    InputLimit,
    Group,
    Model,
    Quota,
    KeyUnavailable,
    Unconfirmed,
    Timeout,
    Stopped,
}

impl Problem {
    pub fn message(self) -> &'static str {
        match self {
            Self::Service(Failure::Busy) => "正在处理其他请求，请稍后重试。",
            Self::Service(Failure::Restricted) => "当前账号无权使用所选分组，请刷新后重新选择。",
            Self::Service(Failure::Network | Failure::Dns | Failure::Timeout) => {
                StreamError::Network.message()
            }
            Self::Service(failure) => failure.message(),
            Self::InvalidMessages => "请先输入消息。",
            Self::InvalidParameters => "对话参数超出范围，请检查设置后重试。",
            Self::InputLimit => "对话内容过长，请精简消息或新建对话。",
            Self::Group => "当前账号不可使用所选分组，请刷新模型后重试。",
            Self::Model => StreamError::ModelUnavailable.message(),
            Self::Quota => "对话密钥的额度上限已用完，请在个人中心的密钥管理中调高上限。",
            Self::KeyUnavailable => "未能确认对话密钥可用，请检查密钥状态和分组。",
            Self::Unconfirmed => "未能确认对话密钥是否已创建，请稍后刷新再试。本次未发送对话。",
            Self::Timeout => StreamError::TotalTimeout(Received::None).message(),
            Self::Stopped => "已停止生成，保留已返回的内容",
        }
    }

    fn failure(self) -> Failure {
        match self {
            Self::Service(failure) => failure,
            Self::Stopped => Failure::Stale,
            Self::Timeout => Failure::Timeout,
            Self::Unconfirmed => Failure::Network,
            _ => Failure::Restricted,
        }
    }
}

impl From<Failure> for Problem {
    fn from(value: Failure) -> Self {
        Self::Service(value)
    }
}

// A login coordinates its active chat handles without keeping any chat
// credentials alive after the last handle (including in-flight reads) drops.
#[derive(Default)]
pub(crate) struct State(Mutex<Weak<Shared>>);

#[derive(Default)]
struct Shared {
    active: AtomicUsize,
    credentials: credentials::Cache,
}

#[derive(Clone)]
pub struct Chat {
    permit: Arc<Installation>,
    shared: Arc<Shared>,
    username: String,
}

// This media grant stays inside account-service. Only the offline exchange may
// produce an empty key. Live senders recheck the permit and key ID on use.
pub(crate) struct ImageAccess {
    pub(crate) permit: Arc<Installation>,
    pub(crate) key: Arc<zeroize::Zeroizing<String>>,
    pub(crate) key_id: Option<u64>,
}

impl Session {
    pub fn chat(&self) -> Result<Chat, Failure> {
        let permit = Arc::new(self.installation()?);
        let mut reference = self.provisioning.3.0.lock().map_err(|_| Failure::Busy)?;
        let shared = reference.upgrade().unwrap_or_else(|| {
            let shared = Arc::<Shared>::default();
            *reference = Arc::downgrade(&shared);
            shared
        });
        Ok(Chat {
            permit,
            shared,
            username: self.profile.name.clone(),
        })
    }
}

// Mirror AI_CHAT_STREAM_LIMITS. Native handles for the same login share
// the sender allowance, even when created by different windows.
static ACTIVE_TURNS: AtomicUsize = AtomicUsize::new(0);
const MAX_TURNS: usize = 32;
const MAX_PER_LOGIN: usize = 4;

struct Slot<'a>(&'a AtomicUsize);

impl<'a> Slot<'a> {
    fn take(active: &'a AtomicUsize, limit: usize) -> Result<Self, Failure> {
        active
            .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < limit).then_some(n + 1)
            })
            .map_err(|_| Failure::Busy)?;
        Ok(Self(active))
    }
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

impl Chat {
    pub(crate) fn pricing_permit(&self) -> Arc<Installation> {
        self.permit.clone()
    }

    pub fn current(&self) -> bool {
        self.permit.current()
    }

    pub fn account(&self) -> AccountId {
        self.permit.account()
    }

    pub fn groups(&self) -> Result<Vec<Group>, Failure> {
        let stop = AtomicBool::new(false);
        let attempt = Attempt::new(self, &stop);
        attempt
            .directory()
            .map(|(_, groups)| groups)
            .map_err(Problem::failure)
    }

    /// The current site exposes a read-only group directory. The older site
    /// only lists models through its dedicated group-specific chat key.
    pub fn models(&self, group: &str) -> Result<Vec<String>, Failure> {
        let stop = AtomicBool::new(false);
        let attempt = Attempt::new(self, &stop);
        let group = protocol::identifier(group).ok_or(Failure::InvalidIdentifier)?;
        attempt.models(group).map_err(Problem::failure)
    }

    pub(crate) fn for_image(
        &self,
        group: &str,
        model: &str,
        stop: &AtomicBool,
        deadline: Instant,
    ) -> Result<ImageAccess, Problem> {
        self.for_media(Mode::Image, group, model, stop, deadline)
    }

    pub(crate) fn for_video(
        &self,
        group: &str,
        model: &str,
        stop: &AtomicBool,
        deadline: Instant,
    ) -> Result<ImageAccess, Problem> {
        self.for_media(Mode::Video, group, model, stop, deadline)
    }

    fn for_media(
        &self,
        mode: Mode,
        group: &str,
        model: &str,
        stop: &AtomicBool,
        deadline: Instant,
    ) -> Result<ImageAccess, Problem> {
        let mut attempt = Attempt::new(self, stop);
        attempt.deadline = attempt.deadline.min(deadline);
        attempt.check()?;
        let group = protocol::identifier(group).ok_or(Problem::Group)?;
        let model = protocol::identifier(model).ok_or(Problem::Model)?;
        if protocol::visible_mode(self.account(), group, model) != Some(mode) {
            return Err(Problem::Model);
        }
        let (key, key_id) = attempt.authorize(group, model)?;
        Ok(ImageAccess {
            permit: Arc::clone(&self.permit),
            key,
            key_id,
        })
    }

    fn reserve(&self) -> Result<(Slot<'_>, Slot<'static>), Failure> {
        let local = Slot::take(&self.shared.active, MAX_PER_LOGIN)?;
        let global = Slot::take(&ACTIVE_TURNS, MAX_TURNS)?;
        Ok((local, global))
    }

    /// Preparation failures return Err with no stream. All other attempts
    /// deliver exactly one End and return its outcome. Bind each callback
    /// and stop flag to its own turn, including a user-initiated retry.
    pub fn send(
        &self,
        request: Request,
        stop: &AtomicBool,
        mut emit: impl FnMut(Event),
    ) -> Result<Outcome, Problem> {
        let _slot = self.reserve()?;
        let attempt = Attempt::new(self, stop);
        let prepared = attempt.prepare(&request);
        let mut flow = Flow {
            attempt,
            key_id: None,
            stream: ChatStream::with_start(self.account().realm(), attempt.started, Instant::now()),
            emit: &mut emit,
        };
        let credentials::Prepared { body, key, key_id } = match prepared {
            Err(Problem::Stopped) => return Ok(flow.cancel()),
            other => other?,
        };
        flow.key_id = key_id;
        if !flow.poll() {
            return Ok(flow.outcome());
        }

        #[cfg(any(test, feature = "sample"))]
        if self.permit.owner.wire.chat_example() {
            sample::answer(&mut flow);
            return Ok(flow.outcome());
        }
        let result = self
            .permit
            .owner
            .wire
            .chat(self.permit.owner.route, &key, body, &mut flow);
        if flow.poll() {
            match result {
                Ok(()) => flow.eof(),
                Err(_) => flow.interrupt(ErrorKind::Other),
            }
        }
        Ok(flow.outcome())
    }
}

#[derive(Clone, Copy)]
struct Attempt<'a> {
    chat: &'a Chat,
    stop: &'a AtomicBool,
    started: Instant,
    deadline: Instant,
}

impl<'a> Attempt<'a> {
    fn new(chat: &'a Chat, stop: &'a AtomicBool) -> Self {
        let started = Instant::now();
        Self {
            chat,
            stop,
            started,
            deadline: started + TOTAL_TIMEOUT,
        }
    }

    fn check(self) -> Result<(), Problem> {
        if self.stop.load(Ordering::Acquire) {
            return Err(Problem::Stopped);
        }
        self.chat.permit.authorized()?;
        if Instant::now() >= self.deadline {
            return Err(Problem::Timeout);
        }
        Ok(())
    }

    fn read(self, call: Call<'_>) -> Result<Body, Problem> {
        self.check()?;
        let result = self.chat.permit.owner.request(call);
        self.check()?;
        let response = result?;
        match response.status {
            200..=299 => Ok(response.body),
            401 => Err(Failure::SessionLost.into()),
            402 | 403 => Err(Failure::Restricted.into()),
            429 => Err(Failure::RateLimited.into()),
            _ => Err(Failure::Network.into()),
        }
    }

    fn op(self, op: Op) -> Result<Body, Problem> {
        let auth = self.chat.permit.authorized()?;
        self.read(Call::Tool(&auth, op))
    }
}

/// The only interface available to the paid transport. Authorization is
/// checked again before delivering each event, including a pending batch.
pub(crate) struct Flow<'a> {
    attempt: Attempt<'a>,
    key_id: Option<u64>,
    stream: ChatStream,
    emit: &'a mut dyn FnMut(Event),
}

impl Flow<'_> {
    fn stopped(&self) -> bool {
        self.attempt.stop.load(Ordering::Acquire)
            || !self.attempt.chat.current()
            || self
                .key_id
                .is_some_and(|id| !self.attempt.chat.permit.provisioning.key_current(id))
    }

    fn deliver(&mut self, events: Vec<Event>) {
        for event in events {
            if self.stopped() && matches!(event, Event::Delta { .. }) {
                continue;
            }
            (self.emit)(event);
        }
    }

    fn outcome(&self) -> Outcome {
        self.stream
            .outcome()
            .unwrap_or(Outcome::Failed(StreamError::Closed))
    }

    fn cancel(&mut self) -> Outcome {
        let events = self.stream.cancel(Instant::now());
        self.deliver(events);
        self.outcome()
    }

    fn poll(&mut self) -> bool {
        if self.stopped() {
            self.cancel();
            return false;
        }
        let events = self.stream.tick(Instant::now());
        self.deliver(events);
        if self.stopped() {
            self.cancel();
            return false;
        }
        self.stream.outcome().is_none()
    }

    #[cfg(any(test, feature = "https", feature = "sample"))]
    fn headers(&mut self, head: crate::chat_stream::ResponseHead<'_>) {
        if self.poll() {
            let events = self.stream.headers(head, Instant::now());
            self.deliver(events);
        }
    }

    #[cfg(any(test, feature = "https", feature = "sample"))]
    fn push(&mut self, data: &[u8]) {
        if self.poll() {
            let events = self.stream.push(data, Instant::now());
            self.deliver(events);
        }
    }

    fn eof(&mut self) {
        let events = self.stream.finish(Instant::now());
        self.deliver(events);
    }

    fn interrupt(&mut self, kind: ErrorKind) {
        let events = self.stream.interrupt(kind, Instant::now());
        self.deliver(events);
    }
}
