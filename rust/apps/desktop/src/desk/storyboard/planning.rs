//! Confirmations are single use. A failed save drops the reviewed operation.
//! A restart can inspect previous receipts but cannot authorize a new send.
use super::*;
use editor::next_id;
use std::{
    sync::mpsc::{self, TryRecvError},
    time::Duration,
};
use xingmang_account_service::{
    shot_queue::{self, Plan, Queue, Selection as ShotSelection, Work},
    storyboard::{self as text, StoryboardPlan, StoryboardRequest},
    video::{Problem, Videos},
};
use xingmang_storage::story::{Shot, ShotStatus};

const CHANGED: &str = "工程、模型或价格已变化，请重新核对。";
const STOPPED: &str = "已停止编写，原分镜未改变。";
const CHECKING: &str = "正在核对已提交的片段，不会重新生成";
const GENERATING: &str = "正在生成视频片段";

fn resumable(shot: &Shot) -> bool {
    shot.request_id.is_some()
        && !shot.unconfirmed
        && !shot.borrowed
        && matches!(shot.status, ShotStatus::Generating | ShotStatus::Failed)
}

impl Session {
    pub(super) fn can_plan(&self) -> bool {
        !self.busy() && !self.prices_busy() && !self.save_failed && self.planning_request().is_ok()
    }

    pub(super) fn can_recover(&self) -> bool {
        !self.busy()
            && !self.save_failed
            && self.stores().is_ok()
            && self
                .project()
                .is_some_and(|p| p.shots.iter().any(resumable))
    }

    pub(super) fn planning_request(&self) -> Outcome<StoryboardRequest> {
        let p = self.project().ok_or(STALE)?;
        if p.shots.iter().any(|s| s.is_busy() || s.is_drawing()) {
            return Err(WAIT.into());
        }
        let s = &p.settings;
        self.check_route(Mode::Text, &s.text_group, &s.text_model)?;
        let request = StoryboardRequest {
            idea: s.idea.clone(),
            shot_count: s.shot_count,
            seconds_per_shot: s.seconds_per_shot,
            aspect: s.aspect.clone(),
            captions: s.captions,
        };
        request.validate().map_err(|e| e.message())?;
        Ok(request)
    }

    pub(super) fn plan_quote(&self) -> String {
        let Some(p) = self.project() else {
            return STALE.into();
        };
        let s = &p.settings;
        let mut quote = format!(
            "编写 {} 个镜头，每镜 {} 秒，画幅 {}。",
            s.shot_count, s.seconds_per_shot, s.aspect
        );
        if self.offline() {
            quote.push_str("本次在本机编写示例分镜，不发送想法，不扣费。");
        } else {
            quote.push_str(&format!("将把想法发送给「{}」分组中的「{}」。编写分镜按文字模型计费。如果返回格式有误，会再请求一次，最多计费两次。生成视频片段另行确认并计费。", s.text_group, s.text_model));
        }
        if !p.shots.is_empty() {
            quote.push_str(
                "\n重新编写会替换现有分镜、字幕和裁切，按位置保留开头图。原片段仍在作品库。",
            );
            if p.shots.iter().any(|s| s.request_id.is_some()) {
                quote.push_str("仍有任务未核对，重写会移除这里的任务记录，已提交的费用不会退回。");
            }
        }
        quote
    }

    pub(super) fn apply_plan(&mut self, plan: StoryboardPlan) -> Outcome<()> {
        let item = self.item.as_mut().ok_or(STALE)?;
        let mut p = item.project.clone();
        let shots: Vec<_> = plan
            .shots
            .into_iter()
            .map(|s| (s.prompt, s.caption.unwrap_or_default()))
            .collect();
        if !p.apply_plan(&plan.title, &shots, next_id) {
            return Err("分镜内容不完整，原工程已保留。".into());
        }
        p.validate()?;
        item.project = p;
        self.selected = Some(0);
        Ok(())
    }

    pub(super) fn queue_plan(&self, which: Generation) -> Outcome<Plan> {
        let stores = self.stores()?;
        let item = self.item.as_ref().ok_or(STALE)?;
        if self.busy() || self.prices_busy() || self.save_failed {
            return Err(WAIT.into());
        }
        let p = &item.project;
        let s = &p.settings;
        self.check_route(Mode::Video, &s.video_group, &s.video_model)?;
        let selection = match which {
            Generation::One(index) => ShotSelection::One(&p.shots.get(index).ok_or(STALE)?.id),
            Generation::All => ShotSelection::All,
            Generation::Remaining => ShotSelection::Remaining,
        };
        Queue::new(stores.chat.account(), &item.id).plan(p, selection, &self.video_prices())
    }

    pub(super) fn generation_warning(&self, which: Generation) -> bool {
        self.queue_plan(which).is_ok_and(|plan| plan.requires_ack())
    }

    pub(super) fn generation_quote(&self, which: Generation) -> Outcome<String> {
        let plan = self.queue_plan(which)?;
        if self.offline() {
            return Ok(format!(
                "练习将在本机为 {} 个镜头放入固定的 3 秒示例片段，不发送素材或描述，不扣费。",
                plan.count()
            ));
        }
        let mut quote = plan.message();
        if let Some(p) = self.project() {
            quote.push_str(&format!("\n计费分组为「{}」。", p.settings.video_group));
        }
        if plan.estimate_usd().is_none() {
            quote.push_str("当前无法估算费用，将按实际用量计费。");
        }
        Ok(quote)
    }
}

impl Desk {
    pub(super) fn plan_story(
        &mut self,
        quote: String,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Outcome<()> {
        let s = &mut self.storyboard;
        if !s.can_plan() || s.plan_quote() != quote || s.dirty() || s.writing {
            return Err(CHANGED.into());
        }
        let stores = s.stores()?;
        let request = s.planning_request()?;
        let item = s.saved.clone().ok_or(STALE)?;
        let stamp = s.stamp.clone();
        let operation = s.begin("正在编写分镜", true);
        let worker = operation.clone();
        cx.spawn_in(w, async move |this, cx| {
            if stores.practice() {
                cx.background_executor()
                    .timer(Duration::from_millis(380))
                    .await;
            }
            let result = cx
                .background_executor()
                .spawn(async move {
                    if !stores.current() || worker.load(Ordering::Acquire) {
                        return Err(STOPPED.to_owned());
                    }
                    // Check the observed version even when no local edit required a save.
                    stores.projects.save(&item)?;
                    let s = &item.project.settings;
                    let plan = if stores.practice() {
                        text::preview(&request)
                    } else {
                        text::generate(
                            &stores.chat,
                            &s.text_group,
                            &s.text_model,
                            &request,
                            true,
                            &worker,
                        )
                    }
                    .map_err(|e| e.message())?;
                    if !stores.current() || worker.load(Ordering::Acquire) {
                        return Err(STOPPED.into());
                    }
                    Ok(plan)
                })
                .await;
            let _ = this.update_in(cx, |d, w, c| {
                if !d.finish_story_work(&stamp, &operation) {
                    return;
                }
                if operation.load(Ordering::Acquire) {
                    d.storyboard.fail(STOPPED);
                } else {
                    match result.and_then(|plan| d.storyboard.apply_plan(plan)) {
                        Ok(()) => {
                            d.sync_story_inputs(w, c);
                            d.save_story(false, w, c);
                        }
                        Err(error) => d.storyboard.fail(error),
                    }
                }
                c.notify();
            });
        })
        .detach();
        Ok(())
    }
}

pub(super) enum Event {
    Updated(Box<Project>, bool, bool),
    Complete(Box<Completion>),
    Lost,
}

pub(super) struct Completion {
    pub(super) saved: Item,
    pub(super) project: Project,
    pub(super) save_failed: bool,
    clips: Option<Vec<VideoAsset>>,
}

pub(super) struct Batch {
    queue: Queue,
    item: Item,
    project: Project,
    stores: Arc<Stores>,
}

impl Session {
    pub(super) fn batch(&self, approved: Option<(Generation, Plan, bool)>) -> Outcome<Batch> {
        if self.busy() || self.writing || self.save_failed || self.dirty() {
            return Err(WAIT.into());
        }
        let stores = self.stores()?;
        let item = self.saved.clone().ok_or(STALE)?;
        let mut queue = Queue::new(stores.chat.account(), &item.id);
        let mut project = item.project.clone();
        if let Some((which, mut plan, acknowledged)) = approved {
            if self.queue_plan(which)? != plan {
                return Err(CHANGED.into());
            }
            if acknowledged {
                plan.acknowledge();
            }
            queue.confirm(&mut project, plan)?;
        } else {
            if !self.can_recover() {
                return Err("没有待核对的片段。".into());
            }
            for shot in project.shots.iter_mut().filter(|s| resumable(s)) {
                shot.status = ShotStatus::Generating;
            }
            queue.recover(&mut project);
        }
        Ok(Batch {
            queue,
            item,
            project,
            stores,
        })
    }

    fn complete_batch(&mut self, result: Completion, stopped: bool) {
        let Completion {
            saved,
            project,
            save_failed,
            clips,
        } = result;
        let id = saved.id.clone();
        // Never recreate a removed row, or use a successful result to replace
        // edits, selection, errors or confirmation state of a different project.
        let Some(row) = self.projects.iter_mut().find(|item| item.id == id) else {
            return;
        };
        if !save_failed && row.updated_at > saved.updated_at {
            return;
        }
        if let Some(completed) = &mut self.during_switch {
            completed.insert(id.clone(), saved.clone());
        }
        *row = saved.clone();
        self.projects
            .sort_by_key(|item| std::cmp::Reverse(item.updated_at));
        if save_failed {
            self.unsaved_batches
                .insert(id.clone(), (saved.clone(), project.clone()));
        }
        if let Some(clips) = clips {
            self.clips = clips;
        }
        if self.current_id() != Some(&id) {
            return;
        }
        let failed = project
            .shots
            .iter()
            .filter(|s| s.status == ShotStatus::Failed)
            .count();
        let ready = project.shots.iter().filter(|s| s.clip.is_some()).count();
        let total = project.shots.len();
        self.saved = Some(saved.clone());
        let mut current = saved;
        current.project = project;
        self.item = Some(current);
        self.save_failed = save_failed;
        if save_failed {
            self.fail("任务进度未能完整保存。请先重试保存，保存不会发送生成请求。");
        } else if stopped {
            self.fail(format!(
                "已停止。当前有 {ready}/{total} 段可用，请查看各镜头的任务状态。"
            ));
        } else if failed > 0 {
            self.fail(format!("有 {failed} 个镜头未完成，请查看对应提示。"));
        } else {
            self.notice = None;
            self.receipt = Some(format!("当前已有 {ready}/{total} 段可用。"));
        }
    }

    pub(super) fn plan_recovery(&mut self) {
        if self.recovery_started {
            return;
        }
        self.recovery_started = true;
        for item in &self.projects {
            if item
                .project
                .shots
                .iter()
                .any(|s| resumable(s) && s.status == ShotStatus::Generating)
            {
                self.pending_checks.push_back(item.id.clone());
            }
        }
    }

    pub(super) fn next_recovery(&mut self) -> Option<Batch> {
        // Each project can make up to three receipt queries. Bound the startup
        // traffic even if an imported account contains hundreds of projects.
        if self.flights.values().filter(|f| f.automatic).count() >= 2 {
            return None;
        }
        let stores = self.stores().ok()?;
        while let Some(id) = self.pending_checks.pop_front() {
            if self.flights.contains_key(&id) || self.needs_save(&id) {
                continue;
            }
            let Some(item) = self.projects.iter().find(|p| p.id == id).cloned() else {
                continue;
            };
            let mut project = item.project.clone();
            let mut queue = Queue::new(stores.chat.account(), &id);
            queue.recover(&mut project);
            if queue.busy() {
                return Some(Batch {
                    queue,
                    item,
                    project,
                    stores,
                });
            }
        }
        None
    }

    pub(super) fn track(&mut self, batch: &Batch, automatic: bool) -> Arc<AtomicBool> {
        let id = batch.item.id.clone();
        let cancellable = batch.queue.can_stop();
        let stop = Arc::new(AtomicBool::new(false));
        let operation = Operation {
            stop: stop.clone(),
            cancellable,
            label: if cancellable { GENERATING } else { CHECKING },
        };
        let project = batch.project.clone();
        if let Some(current) = self.item.as_mut().filter(|i| i.id == id) {
            current.project = project.clone();
        }
        self.flights.insert(
            id,
            Flight {
                operation,
                project,
                automatic,
            },
        );
        self.workers += 1;
        stop
    }

    pub(super) fn handle_batch(&mut self, id: &str, stop: &Arc<AtomicBool>, event: Event) {
        let Some(flight) = self
            .flights
            .get_mut(id)
            .filter(|f| Arc::ptr_eq(stop, &f.operation.stop))
        else {
            return;
        };
        match event {
            Event::Updated(project, can_stop, checking) => {
                if let Some(item) = self.item.as_mut().filter(|item| item.id == id) {
                    item.project = (*project).clone();
                }
                flight.project = *project;
                flight.operation.cancellable = can_stop;
                flight.operation.label = if checking && !can_stop {
                    CHECKING
                } else {
                    GENERATING
                };
            }
            Event::Complete(result) => {
                self.flights.remove(id);
                if result.saved.id == id {
                    self.complete_batch(*result, stop.load(Ordering::Acquire));
                }
            }
            Event::Lost => {
                let project = flight.project.clone();
                self.flights.remove(id);
                if let Some(saved) = self.projects.iter().find(|i| i.id == id).cloned() {
                    self.complete_batch(
                        Completion {
                            saved,
                            project,
                            save_failed: true,
                            clips: None,
                        },
                        false,
                    );
                    if self.current_id() == Some(id) {
                        self.fail("任务状态未能读取，请重新打开工程核对记录，避免重复提交。");
                    }
                }
            }
        }
    }
}

impl Batch {
    pub(super) fn run(
        self,
        stop: &AtomicBool,
        mut changed: impl FnMut(&Project, &Queue),
    ) -> Completion {
        let Self {
            queue,
            mut item,
            mut project,
            stores,
        } = self;
        let videos = stores.video_service(&item.id);
        let target = item.id.clone();
        let mut save = |snapshot: &Project| {
            let mut next = item.clone();
            next.project = snapshot.clone();
            if let Ok(saved) = stores.projects.save(&next) {
                item = saved;
                true
            } else {
                false
            }
        };
        let queue = shot_queue::run(
            queue,
            &mut project,
            stop,
            next_id,
            &mut save,
            |project, queue| changed(project, queue),
            |work, emit| {
                let ticket = work.ticket();
                if !stores.current()
                    || ticket.account() != videos.account()
                    || ticket.project_id() != target
                {
                    return Err(Problem::Stopped);
                }
                perform(&videos, work, stop, emit)
            },
        );
        // Stop can unqueue items without producing a terminal worker event.
        let save_failed = queue.save_failed() || !save(&project);
        Completion {
            saved: item,
            project,
            save_failed,
            clips: stores.videos.list().ok(),
        }
    }
}

fn perform(
    videos: &Videos,
    work: Work,
    stop: &AtomicBool,
    emit: &mut dyn FnMut(xingmang_account_service::video::Stage),
) -> Result<xingmang_account_service::video::Asset, Problem> {
    match work {
        Work::Send(ticket, request) => match videos.send(*request, stop, emit) {
            Err(Problem::Stopped) if videos.dispatched(ticket.request_id()) => {
                Err(Problem::StoppedAfterSend)
            }
            result => result,
        },
        Work::Resume(ticket) => videos.resume(ticket.request_id(), ticket.stop(), emit),
        Work::Save(_) => Err(Problem::Record),
    }
}

impl Desk {
    pub(super) fn start_story_queue(
        &mut self,
        approved: Option<(Generation, Plan, bool)>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Outcome<()> {
        let batch = self.storyboard.batch(approved)?;
        self.launch_story_batch(batch, false, w, cx);
        Ok(())
    }

    pub(super) fn recover_story_projects(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.storyboard.plan_recovery();
        while let Some(batch) = self.storyboard.next_recovery() {
            self.launch_story_batch(batch, true, w, cx);
        }
    }

    fn launch_story_batch(
        &mut self,
        batch: Batch,
        automatic: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let s = &mut self.storyboard;
        let id = batch.item.id.clone();
        let stamp = s.stamp.clone();
        let operation = s.track(&batch, automatic);
        let worker = operation.clone();
        // At most one full progress snapshot is queued. The terminal result
        // never waits for the UI to process a progress message.
        let queued = Arc::new(AtomicBool::new(false));
        let pending = queued.clone();
        let (tx, rx) = mpsc::channel();
        cx.spawn_in(w, async move |this, cx| {
            if batch.stores.practice() && batch.queue.can_stop() {
                cx.background_executor()
                    .timer(Duration::from_millis(1500))
                    .await;
            }
            cx.background_executor()
                .spawn(async move {
                    let result = batch.run(&worker, |p, q| {
                        if !pending.swap(true, Ordering::AcqRel) {
                            let _ = tx.send(Event::Updated(
                                Box::new(p.clone()),
                                q.can_stop(),
                                q.checking() != 0,
                            ));
                        }
                    });
                    let _ = tx.send(Event::Complete(Box::new(result)));
                })
                .detach();
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(60))
                    .await;
                let event = match rx.try_recv() {
                    Ok(event) => rx.try_iter().last().unwrap_or(event),
                    Err(TryRecvError::Empty) => continue,
                    Err(TryRecvError::Disconnected) => Event::Lost,
                };
                queued.store(false, Ordering::Release);
                let done = !matches!(event, Event::Updated(..));
                if this
                    .update_in(cx, |d, w, c| {
                        if done {
                            d.storyboard.workers = d.storyboard.workers.saturating_sub(1);
                        }
                        if d.story_current(&stamp) {
                            d.storyboard.handle_batch(&id, &operation, event);
                            if done {
                                d.recover_story_projects(w, c);
                            }
                        }
                        c.notify();
                    })
                    .is_err()
                    || done
                {
                    break;
                }
            }
        })
        .detach();
    }
}
