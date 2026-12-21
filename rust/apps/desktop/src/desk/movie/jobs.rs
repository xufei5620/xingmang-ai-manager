//! Only Create may submit. A resumed job has no prompt, model choice or
//! generation payload and must never fall back to Create.
use super::*;
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{TryRecvError, channel},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Practice,
    Create,
    Resume,
}

#[derive(Clone)]
pub(super) struct Attempt {
    pub(super) id: String,
    pub(super) stop: Arc<AtomicBool>,
    kind: Kind,
}

pub(super) enum Job {
    Practice(Weak<()>),
    Create(Videos, Box<Request>, Receipts),
    Resume(Videos, Box<VideoTask>),
}

pub(super) enum Answer {
    Practice(Result<Box<(Files, VideoAsset)>, &'static str>),
    Paid(Result<(), Problem>),
    Changed,
}

impl Job {
    pub(super) fn run(self, attempt: &Attempt, emit: impl FnMut(Stage)) -> Answer {
        Answer::Paid(match self {
            Self::Practice(login) => {
                return Answer::Practice(if attempt.stop.load(Ordering::Acquire) {
                    Err(Problem::Stopped.message())
                } else {
                    Files::practice(login).map(Box::new)
                });
            }
            Self::Create(service, request, reviewed) => {
                // A second window may have posted while this confirmation
                // was visible. Comparing counts alone misses a replaced task.
                match Receipts::read(&service) {
                    Ok((_, current)) if current == reviewed => {
                        service.send(*request, &attempt.stop, emit).map(|_| ())
                    }
                    Ok(_) => return Answer::Changed,
                    Err(problem) => Err(problem),
                }
            }
            Self::Resume(service, reported) => match service.lookup(&attempt.id) {
                Ok(xingmang_storage::video_tasks::VideoState::Pending(current))
                    if current == *reported =>
                {
                    service.resume(&attempt.id, &attempt.stop, emit).map(|_| ())
                }
                Ok(_) => return Answer::Changed,
                Err(problem) => Err(problem),
            },
        })
    }
}

fn next_id() -> String {
    // The ledger survives a process restart. The sequence alone would
    // routinely collide with old entries on the first request of the day.
    static SEQUENCE: AtomicU64 = AtomicU64::new(1);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!(
        "workbench-video-{now:x}-{:x}-{:x}",
        std::process::id(),
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    )
}

#[derive(Clone, Default, PartialEq, Eq)]
pub(super) struct Receipts {
    pending: Vec<(String, u64)>,
    unconfirmed: Vec<String>,
}

impl Receipts {
    fn read(client: &Videos) -> Result<(Vec<VideoTask>, Self), Problem> {
        let mut pending = client.pending()?;
        pending.retain(|t| {
            t.account() == client.account()
                && t.request.project_id.is_none()
                && t.correlation.is_none()
        });
        pending.sort_by_key(|task| std::cmp::Reverse(task.created_at_ms()));
        let unconfirmed = client
            .unconfirmed()?
            .into_iter()
            .filter(|r| r.project_id.is_none())
            .map(|r| r.request_id)
            .collect();
        let reviewed = Self {
            pending: pending
                .iter()
                .map(|task| (task.request.request_id.clone(), task.created_at_ms()))
                .collect(),
            unconfirmed,
        };
        Ok((pending, reviewed))
    }
}

pub(super) struct History {
    pending: Vec<VideoTask>,
    reviewed: Receipts,
    assets: Result<Vec<VideoAsset>, &'static str>,
}

impl History {
    pub(super) fn read(
        client: &Videos,
        videos: &xingmang_storage::video_library::VideoLibrary,
    ) -> Result<Self, &'static str> {
        if client.account() != videos.account() || !client.current() {
            return Err(STALE);
        }
        let (pending, reviewed) = Receipts::read(client).map_err(Problem::message)?;
        Ok(Self {
            pending,
            reviewed,
            assets: videos.list(),
        })
    }
}

impl Session {
    pub(super) fn can_stop(&self) -> bool {
        self.pending
            .as_ref()
            .is_some_and(|p| !p.stop.load(Ordering::Acquire))
    }

    pub(super) fn stop(&mut self) {
        let Some(pending) = &self.pending else { return };
        if pending.stop.swap(true, Ordering::AcqRel) {
            return;
        }
        // Before dispatch the stop can still prevent submission. Afterwards
        // leave the form locked until the worker has persisted the receipt.
        let message = match pending.kind {
            Kind::Practice => {
                self.pending = None;
                self.stage = None;
                "已停止本次练习。"
            }
            Kind::Resume => "正在停止查询，未重新提交视频。",
            Kind::Create => "正在停止等待。若服务端已受理，仍可能生成视频并计费。",
        };
        self.notice = Some(message.into());
    }

    pub(super) fn can_resume(&self) -> bool {
        self.visible
            && !self.busy()
            && self.workers == 0
            && self.history_ready
            && !self.resumable.is_empty()
            && self.current_service().is_ok()
    }

    pub(super) fn needs_confirmation(&self) -> bool {
        !self.offline() && (self.uncertain || self.unconfirmed != 0 || !self.resumable.is_empty())
    }

    pub(super) fn payload(&self, id: &str) -> Result<Request, &'static str> {
        let draft = &self.request;
        if !draft.video_asset_ids.is_empty()
            || !draft.audio_asset_ids.is_empty()
            || self.sources.len() != draft.image_asset_ids.len()
            || self
                .sources
                .iter()
                .zip(&draft.image_asset_ids)
                .any(|(source, id)| &source.id != id)
        {
            return Err(Problem::Source.message());
        }
        if !chat_seconds_choices(&draft.model).contains(&draft.params.seconds) {
            return Err(MODEL);
        }
        Request::chat(
            id,
            &draft.group,
            &draft.model,
            &draft.prompt,
            self.settings(),
            &draft.image_asset_ids,
            0,
        )
        .map_err(|e| e.message())
    }

    pub(super) fn can_generate(&self) -> bool {
        self.visible && !self.busy() && self.check_model().is_ok() && self.payload("draft").is_ok()
    }

    pub(super) fn reserve(&mut self, action: Action) -> Result<(Job, Attempt), &'static str> {
        if !self.visible || self.busy() {
            return Err(WAIT);
        }
        let (job, kind, id) = match action {
            Action::Generate | Action::ConfirmGenerate => {
                self.check_model()?;
                if self.prices_busy() {
                    return Err("正在读取视频价格，请稍后核对。");
                }
                if self.needs_confirmation() != matches!(action, Action::ConfirmGenerate) {
                    return Err("请核对原任务和可能产生的费用后再确认生成。");
                }
                let id = next_id();
                let request = self.payload(&id)?;
                if self.offline() {
                    let login = self.scope.as_ref().ok_or(STALE)?.marker.clone();
                    (Job::Practice(login), Kind::Practice, id)
                } else {
                    let service = self.current_service()?.clone();
                    (
                        Job::Create(service, Box::new(request), self.reviewed.clone()),
                        Kind::Create,
                        id,
                    )
                }
            }
            Action::Resume(id) => {
                if !self.can_resume() {
                    return Err(Problem::Missing.message());
                }
                let task = self
                    .resumable
                    .iter()
                    .find(|task| {
                        Some(task.account()) == self.account()
                            && task.request.project_id.is_none()
                            && task.correlation.is_none()
                            && task.request.request_id == id
                    })
                    .ok_or(Problem::Missing.message())?;
                (
                    Job::Resume(self.current_service()?.clone(), Box::new(task.clone())),
                    Kind::Resume,
                    id,
                )
            }
            _ => return Err(WAIT),
        };
        self.request.request_id.clone_from(&id);
        let attempt = Attempt {
            id,
            stop: Arc::default(),
            kind,
        };
        self.pending = Some(attempt.clone());
        self.stage = Some(Stage::Preparing);
        Ok((job, attempt))
    }

    pub(super) fn accepts(&self, attempt: &Attempt) -> bool {
        self.pending
            .as_ref()
            .is_some_and(|p| Arc::ptr_eq(&p.stop, &attempt.stop))
    }

    pub(super) fn finish(&mut self, attempt: &Attempt, answer: Answer) {
        if !self.accepts(attempt) {
            return;
        }
        self.pending = None;
        self.stage = None;
        self.receipt = None;
        self.notice = None;
        match answer {
            Answer::Practice(result) if self.offline() => match result {
                Ok(output) => {
                    let (files, asset) = *output;
                    self.files = Some(files);
                    self.assets = vec![asset];
                    self.receipt =
                        Some("练习完成，已准备固定示例片段。未向模型发送内容，不会扣费。".into());
                }
                Err(message) => self.notice = Some(message.into()),
            },
            Answer::Changed => {
                self.history_ready = false;
                self.notice = Some("原任务记录已变化，请核对最新记录。本次没有提交视频。".into());
            }
            Answer::Paid(result) if !self.offline() => {
                self.history_ready = false;
                match result {
                    Ok(()) => {
                        self.receipt = Some(
                            if attempt.kind == Kind::Resume {
                                "已从原任务取回视频，没有重新生成。"
                            } else {
                                "视频已保存到当前账号的本机视频库。"
                            }
                            .into(),
                        );
                    }
                    Err(problem) => {
                        // Even an unreadable or lost receipt cannot downgrade
                        // a possibly paid submission to an ordinary retry.
                        self.uncertain |=
                            matches!(problem, Problem::RecordLost | Problem::Unconfirmed);
                        self.notice = Some(
                            if attempt.kind == Kind::Resume
                                && matches!(problem, Problem::Stopped | Problem::StoppedAfterSend)
                            {
                                "已停止等待，可稍后继续查询原任务。没有重新提交。"
                            } else {
                                problem.message()
                            }
                            .into(),
                        );
                    }
                }
            }
            _ => self.notice = Some(STALE.into()),
        }
    }

    pub(super) fn settle_history(&mut self, result: Result<History, &'static str>) {
        self.history_loading = false;
        match result {
            Ok(history) => {
                self.history_ready = true;
                self.unconfirmed = history.reviewed.unconfirmed.len();
                self.reviewed = history.reviewed;
                self.resumable = history.pending;
                match history.assets {
                    Ok(assets) => self.assets = assets,
                    Err(message) => {
                        self.assets.clear();
                        self.notice = Some(message.into());
                    }
                }
            }
            Err(error) => {
                self.history_ready = false;
                self.notice = Some(error.into());
            }
        }
    }
}

enum Event {
    Progress(Stage),
    Finished(Answer),
}

impl Desk {
    pub(super) fn read_movie_history(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let (Ok(client), Some(files)) = (self.movie.current_service(), &self.movie.files) else {
            return;
        };
        let client = client.clone();
        let files = files.clone();
        let stamp = self.movie.stamp.clone();
        let token = Arc::new(());
        self.movie.history_ticket = token.clone();
        self.movie.history_loading = true;
        self.movie.history_ready = false;
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { History::read(&client, &files.videos) })
                .await;
            let _ = this.update_in(cx, |d, _, c| {
                if d.movie_current(&stamp) && Arc::ptr_eq(&d.movie.history_ticket, &token) {
                    d.movie.settle_history(result);
                    c.notify();
                }
            });
        })
        .detach();
    }

    pub(super) fn begin_movie_job(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), &'static str> {
        let (job, attempt) = self.movie.reserve(action)?;
        let stamp = self.movie.stamp.clone();
        let owner = self.movie.account();
        let worker = attempt.clone();
        let (send, receive) = channel();
        self.movie.workers += 1;
        cx.spawn_in(w, async move |this, cx| {
            if worker.kind == Kind::Practice {
                cx.background_executor()
                    .timer(Duration::from_millis(450))
                    .await;
            }
            cx.background_executor()
                .spawn(async move {
                    let answer = job.run(&worker, |stage| {
                        let _ = send.send(Event::Progress(stage));
                    });
                    let _ = send.send(Event::Finished(answer));
                })
                .detach();
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(65))
                    .await;
                let event = match receive.try_recv() {
                    Ok(event) => receive.try_iter().last().unwrap_or(event),
                    Err(TryRecvError::Empty) => continue,
                    Err(TryRecvError::Disconnected) => Event::Finished(if owner.is_some() {
                        Answer::Paid(Err(Problem::Unconfirmed))
                    } else {
                        Answer::Practice(Err("练习未完成，请稍后再试。"))
                    }),
                };
                let finished = matches!(event, Event::Finished(_));
                if this
                    .update_in(cx, |d, w, c| {
                        if finished {
                            d.movie.workers = d.movie.workers.saturating_sub(1);
                        }
                        if d.movie_current(&stamp) && d.movie.accepts(&attempt) {
                            match event {
                                Event::Progress(stage) => d.movie.stage = Some(stage),
                                Event::Finished(answer) => {
                                    d.movie.finish(&attempt, answer);
                                    if owner.is_some() {
                                        d.read_movie_history(w, c);
                                    }
                                }
                            }
                        } else if finished
                            && owner.is_some()
                            && d.movie.account() == owner
                            && d.movie_current(&d.movie.stamp)
                        {
                            // A fresh login can see its own durable receipts, but a
                            // worker from the old login cannot install UI state.
                            d.read_movie_history(w, c);
                        }
                        c.notify();
                    })
                    .is_err()
                    || finished
                {
                    break;
                }
            }
        })
        .detach();
        Ok(())
    }
}
