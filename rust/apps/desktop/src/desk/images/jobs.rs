//! A paid submission, a download of an existing result and local recovery
//! intentionally have different payloads. No retry carries a generation request.
use super::*;
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{TryRecvError, channel},
    },
    time::Duration,
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Create,
    Download,
    Save,
}

#[derive(Clone)]
pub(super) struct Attempt {
    pub(super) id: String,
    pub(super) stop: Arc<AtomicBool>,
    kind: Kind,
}

pub(super) struct Download {
    id: String,
    postponed: bool,
}

pub(super) enum Job {
    Create(Images, Box<Request>),
    Example,
    Download(Images),
    Save(Option<Images>, Vec<Recovery>),
}

pub(super) enum Answer {
    Pictures(Result<Vec<Asset>, Problem>),
    Saved(usize),
}

impl Job {
    pub(super) fn run(self, attempt: &Attempt, mut emit: impl FnMut(Stage)) -> Answer {
        Answer::Pictures(match self {
            Self::Create(client, request) => client.send(*request, &attempt.stop, emit),
            Self::Download(client) => client.retry_download(&attempt.id, &attempt.stop, emit),
            Self::Save(current, previous) => {
                let mut count = current.as_ref().map_or(0, Images::recover_unsaved);
                for recovery in previous {
                    count += recovery.recover_unsaved();
                }
                return Answer::Saved(count);
            }
            Self::Example => {
                if attempt.stop.load(Ordering::Acquire) {
                    Err(Problem::Stopped)
                } else {
                    emit(Stage::Processing);
                    store::example(4).map(|picture| vec![picture])
                }
            }
        })
    }
}

fn next_id() -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(1);
    format!(
        "workbench-image-{}",
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    )
}

impl Session {
    pub(super) fn has_unsaved(&self) -> bool {
        self.service.as_ref().is_some_and(Images::has_unsaved)
            || self.retired.iter().any(Recovery::has_unsaved)
    }

    pub(super) fn can_retry_save(&self) -> bool {
        !self.busy() && self.has_unsaved()
    }

    fn download(&self) -> Option<&Download> {
        let service = self.service.as_ref()?;
        self.downloads
            .iter()
            .find(|d| service.has_held_download(&d.id))
    }

    pub(super) fn can_retry_download(&self) -> bool {
        !self.busy() && self.download().is_some()
    }

    pub(super) fn download_postponed(&self) -> bool {
        self.download().is_some_and(|d| d.postponed)
    }

    pub(super) fn postpone_download(&mut self) -> Result<(), &'static str> {
        let next = self.download().ok_or(Problem::DownloadExpired.message())?;
        let id = next.id.clone();
        if let Some(index) = self.downloads.iter().position(|d| d.id == id) {
            let mut item = self.downloads.remove(index);
            item.postponed = true;
            self.downloads.push(item);
        }
        self.receipt = Some("可稍后重新下载。下载记录最多保留 24 小时，退出登录后失效。".into());
        Ok(())
    }

    pub(super) fn can_stop(&self) -> bool {
        self.pending.as_ref().is_some_and(|p| p.kind != Kind::Save)
    }

    pub(super) fn stop(&mut self) {
        if !self.can_stop() {
            return;
        }
        let Some(attempt) = self.pending.take() else {
            return;
        };
        attempt.stop.store(true, Ordering::Release);
        let message = if attempt.kind == Kind::Download {
            "已停止等待下载，不会再次生成图片。"
        } else if self
            .service
            .as_ref()
            .is_some_and(|s| s.dispatched(&attempt.id))
            || (!self.offline()
                && matches!(
                    self.stage,
                    Some(
                        Stage::Submitting | Stage::Processing | Stage::Downloading | Stage::Saving
                    )
                ))
        {
            Problem::StoppedAfterSend.message()
        } else {
            Problem::Stopped.message()
        };
        self.stage = None;
        self.notice = Some(message.into());
    }

    fn preflight(&self) -> Result<(), &'static str> {
        if !self.visible || self.busy() {
            return Err("请等待当前操作完成。");
        }
        if self.service.as_ref().is_some_and(Images::has_unsaved) {
            return Err(Problem::MemoryOnly.message());
        }
        if self.download().is_some_and(|d| !d.postponed) {
            return Err("请先重新下载或选择稍后下载，避免重复计费。");
        }
        self.check_model()?;
        if self.sources.len() != self.request.sources.len()
            || self
                .sources
                .iter()
                .zip(&self.request.sources)
                .any(|(asset, id)| &asset.id != id)
        {
            return Err(Problem::Source.message());
        }
        Ok(())
    }

    pub(super) fn can_generate(&self) -> bool {
        if self.preflight().is_err() {
            return false;
        }
        let mut request = self.request.clone();
        request.request_id = "draft".into();
        request.validate().is_ok()
    }

    pub(super) fn reserve(&mut self, action: Action) -> Result<(Job, Attempt), &'static str> {
        if !self.visible || self.busy() {
            return Err("请等待当前操作完成。");
        }
        let (job, kind, id, stage) = match action {
            Action::Generate => {
                self.preflight()?;
                let mut request = self.request.clone();
                let id = next_id();
                request.request_id.clone_from(&id);
                request.validate().map_err(Problem::message)?;
                let job = if self.offline() {
                    Job::Example
                } else {
                    Job::Create(
                        self.service.clone().ok_or(Problem::Offline.message())?,
                        Box::new(request),
                    )
                };
                (job, Kind::Create, id, Stage::Preparing)
            }
            Action::RetryDownload => {
                let id = self
                    .download()
                    .ok_or(Problem::DownloadExpired.message())?
                    .id
                    .clone();
                let service = self
                    .service
                    .clone()
                    .ok_or(Problem::DownloadExpired.message())?;
                self.downloads.retain(|d| d.id != id);
                (
                    Job::Download(service),
                    Kind::Download,
                    id,
                    Stage::Downloading,
                )
            }
            Action::RetrySave if self.can_retry_save() => (
                Job::Save(self.service.clone(), self.retired.clone()),
                Kind::Save,
                next_id(),
                Stage::Saving,
            ),
            _ => return Err("没有可以补存的图片。"),
        };
        self.request.request_id.clone_from(&id);
        let attempt = Attempt {
            stop: Arc::default(),
            kind,
            id,
        };
        self.pending = Some(attempt.clone());
        self.stage = Some(stage);
        Ok((job, attempt))
    }

    pub(super) fn accepts(&self, attempt: &Attempt) -> bool {
        self.pending
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(&active.stop, &attempt.stop))
    }

    pub(super) fn finish(&mut self, attempt: &Attempt, answer: Answer) {
        // A stopped send can later fail just its download. Remember that link's
        // local id without replacing the gallery or status of a newer attempt.
        if let Some(service) = &self.service {
            self.downloads.retain(|d| service.has_held_download(&d.id));
            if service.has_held_download(&attempt.id)
                && !self.downloads.iter().any(|d| d.id == attempt.id)
            {
                self.downloads.insert(
                    0,
                    Download {
                        id: attempt.id.clone(),
                        postponed: false,
                    },
                );
            }
        }
        if !self.accepts(attempt) {
            // The final dispatch boundary can race Stop. Only upgrade the
            // original cancellation notice; never touch a subsequent turn.
            if self.pending.is_none()
                && self.request.request_id == attempt.id
                && self.notice.as_deref() == Some(Problem::Stopped.message())
                && matches!(answer, Answer::Pictures(Err(Problem::StoppedAfterSend)))
            {
                self.notice = Some(Problem::StoppedAfterSend.message().into());
            }
            return;
        }
        self.pending = None;
        self.stage = None;
        self.receipt = None;
        self.notice = None;
        match answer {
            Answer::Pictures(Ok(assets)) => {
                self.receipt = Some(if self.offline() {
                    "练习示例 · 没有向模型发送内容，也不会扣费。".into()
                } else if attempt.kind == Kind::Download {
                    format!("已补下载并保存 {} 张图片，没有重新生成。", assets.len())
                } else {
                    format!("已将 {} 张图片保存到作品库。", assets.len())
                });
                self.assets = assets;
            }
            Answer::Pictures(Err(problem)) => self.notice = Some(problem.message().into()),
            Answer::Saved(_) if self.has_unsaved() => {
                self.notice = Some(Problem::MemoryOnly.message().into())
            }
            Answer::Saved(count) => {
                self.receipt = Some(if count == 0 {
                    "图片已保存，无需重复补存。".into()
                } else {
                    "已将暂存图片补存到原账号的作品库。".into()
                });
            }
        }
    }
}

enum Event {
    Progress(Stage),
    Finished(Answer),
}

impl Desk {
    pub(super) fn begin_image_job(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), &'static str> {
        let (job, attempt) = self.images.reserve(action)?;
        let stamp = self.images.stamp.clone();
        let worker = attempt.clone();
        let (send, receive) = channel();
        self.images.workers += 1;
        cx.spawn_in(w, async move |this, cx| {
            // Keep the worker independent of the UI: completion may have to
            // persist a result even after Stop, navigation or a login change.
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
                    Err(TryRecvError::Disconnected) => {
                        Event::Finished(Answer::Pictures(Err(Problem::Unconfirmed)))
                    }
                };
                let finished = matches!(event, Event::Finished(_));
                if this
                    .update_in(cx, |d, w, c| {
                        if finished {
                            d.images.workers = d.images.workers.saturating_sub(1);
                            d.images
                                .retired
                                .retain(|r| r.has_pending_work() || r.has_unsaved());
                        }
                        if d.image_current(&stamp) {
                            match event {
                                Event::Progress(stage) if d.images.accepts(&attempt) => {
                                    d.images.stage = Some(stage)
                                }
                                Event::Progress(_) => return,
                                Event::Finished(answer) => {
                                    d.images.finish(&attempt, answer);
                                    d.sync_image_previews(w);
                                }
                            }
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
