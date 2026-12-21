//! Keep the editor responsive while a snapshot is on disk. The next save
//! always uses the observation returned by the previous write.
use super::*;
use std::time::Duration;
use xingmang_account_service::{shot_queue::Plan, video::sample_clip};
use xingmang_storage::storyboard::MAX_PROJECTS;

const EMPTY_DRAFT: &str = "工程已清空。请填写想法、添加镜头，或放弃修改后删除工程。";
const RETRY: &str = "上次保存未完成。请先重试保存，确认成功后再继续。";

pub(super) struct Home {
    projects: Vec<Item>,
    item: Item,
    clips: Vec<VideoAsset>,
}

pub(super) enum Intent {
    New,
    Open(String),
    Refresh,
    Discard,
    Delete(String),
    Plan(String),
    Generate(Generation, Box<Plan>, bool),
    Recover,
}

impl Intent {
    pub(super) fn cancellable(&self) -> bool {
        matches!(self, Self::Plan(_) | Self::Generate(..))
    }

    fn drops_changes(&self, session: &Session) -> bool {
        matches!(self, Self::Discard)
            || matches!(self, Self::Delete(id) if session.item.as_ref().is_some_and(|i| i.id == *id))
    }
}

impl Stores {
    pub(super) fn home(&self, target: Option<&str>, blank: bool) -> Outcome<Home> {
        let projects = self.projects.list()?;
        let existing = match target {
            Some(id) => Some(projects.iter().find(|p| p.id == id).ok_or(STALE)?),
            None if blank => None,
            None => projects.first(),
        };
        let item = if let Some(saved) = existing {
            saved.clone()
        } else {
            Item::new(self.projects.new_id()?, Project::default())
        };
        let mut clips = self.videos.list()?;
        if self.practice() && clips.is_empty() {
            let mut writer = self.videos.begin_write()?;
            writer.write_chunk(sample_clip())?;
            clips.push(writer.finish()?);
        }
        Ok(Home {
            projects,
            item,
            clips,
        })
    }
}

impl Session {
    pub(super) fn dirty(&self) -> bool {
        if self.active_queue() {
            return false;
        }
        self.item.as_ref().is_some_and(|item| match &self.saved {
            None => !item.is_empty(),
            Some(saved) => {
                item.id != saved.id || item.project != saved.project || item.name != saved.name
            }
        })
    }

    pub(super) fn install(&mut self, mut home: Home) {
        self.timer = None;
        if let Some(completed) = self.during_switch.take() {
            // Merge completions only into rows actually observed on disk.
            // A missing/deleted project must not be recreated by a callback.
            for row in &mut home.projects {
                if let Some(saved) = completed.get(&row.id)
                    && row.updated_at <= saved.updated_at
                {
                    *row = saved.clone();
                    if home.item.id == row.id {
                        home.item = row.clone();
                    }
                }
            }
            if !completed.is_empty() {
                let mut clips = std::mem::take(&mut self.clips);
                for clip in home.clips {
                    if !clips.iter().any(|c| c.id == clip.id) {
                        clips.push(clip);
                    }
                }
                clips.truncate(20);
                home.clips = clips;
            }
            home.projects
                .sort_by_key(|item| std::cmp::Reverse(item.updated_at));
        }
        self.projects = home.projects;
        self.unsaved_batches
            .retain(|id, _| self.projects.iter().any(|item| item.id == *id));
        self.pending_checks
            .retain(|id| self.projects.iter().any(|item| item.id == *id));
        self.selected = (!home.item.project.shots.is_empty()).then_some(0);
        self.new_draft = !home.item.is_saved();
        self.saved = home.item.is_saved().then(|| home.item.clone());
        if let Some(flight) = self.flights.get(&home.item.id) {
            home.item.project = flight.project.clone();
        }
        self.item = Some(home.item);
        self.clips = home.clips;
        self.notice = None;
        self.receipt = None;
        self.save_failed = false;
        if let Some((saved, project)) = self
            .current_id()
            .and_then(|id| self.unsaved_batches.get(id))
            .cloned()
        {
            self.saved = Some(saved.clone());
            let mut draft = saved;
            draft.project = project;
            self.item = Some(draft);
            self.save_failed = true;
            self.fail("该工程有任务进度尚未保存。请重试保存，保存不会发起生成。");
        }
        self.set_default_models();
    }

    pub(super) fn observe(&mut self, saved: Item) {
        self.unsaved_batches.remove(&saved.id);
        self.projects.retain(|entry| entry.id != saved.id);
        self.projects.insert(0, saved.clone());
        if let Some(item) = &mut self.item
            && item.id == saved.id
        {
            // Rebase any edits made while the writer was running, keeping
            // the store's fresh version and this editor's latest fields.
            let mut next = saved.clone();
            std::mem::swap(&mut next.project, &mut item.project);
            std::mem::swap(&mut next.name, &mut item.name);
            *item = next;
            self.saved = Some(saved);
            self.save_failed = false;
        }
    }

    pub(super) fn prepare(&self, action: Action) -> Outcome<Intent> {
        let item = self.item.as_ref().ok_or(STALE)?;
        let intent = match action {
            Action::New => {
                let reserved = usize::from(self.saved.is_none() && self.dirty());
                if self.projects.len() + reserved >= MAX_PROJECTS {
                    return Err(format!(
                        "最多保存 {MAX_PROJECTS} 个视频工程，请先整理已有工程。"
                    ));
                }
                Intent::New
            }
            Action::Open(id) if self.projects.iter().any(|p| p.id == id) => Intent::Open(id),
            Action::Delete(id) if self.running(&id) || self.needs_save(&id) => {
                return Err("该工程正在处理任务或有未保存的结果，请完成后再删除。".into());
            }
            Action::Delete(id) if self.projects.iter().any(|p| p.id == id) => Intent::Delete(id),
            Action::Discard => Intent::Discard,
            Action::Refresh => Intent::Refresh,
            Action::Plan if self.can_plan() => Intent::Plan(self.plan_quote()),
            Action::Plan => {
                return Err(self.planning_request().err().unwrap_or_else(|| WAIT.into()));
            }
            Action::Generate(which) | Action::ConfirmGenerate(which) => {
                let plan = self.queue_plan(which)?;
                let confirmed = matches!(action, Action::ConfirmGenerate(_));
                if plan.requires_ack() && !confirmed {
                    return Err("上次生成可能已经扣费，请先确认重复计费风险。".into());
                }
                Intent::Generate(which, Box::new(plan), confirmed)
            }
            Action::Recover if self.can_recover() => Intent::Recover,
            _ => return Err(STALE.into()),
        };
        if !intent.drops_changes(self) {
            if self.save_failed {
                return Err(RETRY.into());
            }
            if item.is_empty() && self.saved.is_some() {
                return Err(EMPTY_DRAFT.into());
            }
        }
        Ok(intent)
    }
}

impl Desk {
    pub(super) fn install_story(&mut self, home: Home, w: &mut Window, cx: &mut Context<Self>) {
        self.storyboard.install(home);
        self.sync_story_inputs(w, cx);
        self.recover_story_projects(w, cx);
    }

    pub(super) fn schedule_story_save(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let s = &mut self.storyboard;
        s.timer = None;
        if !s.dirty() || s.save_failed || s.writing || s.busy() {
            return;
        }
        let stamp = s.stamp.clone();
        s.timer = Some(cx.spawn_in(w, async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(400))
                .await;
            let _ = this.update_in(cx, |d, w, c| {
                if d.story_current(&stamp) && !d.storyboard.busy() {
                    d.save_story(false, w, c);
                    c.notify();
                }
            });
        }));
    }

    pub(super) fn save_story(&mut self, explicit: bool, w: &mut Window, cx: &mut Context<Self>) {
        let s = &mut self.storyboard;
        s.timer = None;
        if s.writing || s.active_queue() || (!explicit && s.save_failed) {
            return;
        }
        let Some(item) = s.item.clone() else { return };
        if item.is_empty() {
            s.after_save = None;
            if s.dirty() || explicit {
                s.fail(if s.dirty() { EMPTY_DRAFT } else { EMPTY });
            }
            return;
        }
        if !s.dirty() && !s.save_failed {
            if explicit {
                s.receipt = Some("当前工程已保存。".into());
            }
            return;
        }
        let Ok(stores) = s.stores() else {
            s.after_save = None;
            s.fail(STALE);
            return;
        };
        let retry = s.save_failed;
        s.writing = true;
        s.workers += 1;
        let stamp = s.stamp.clone();
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { stores.projects.save(&item) })
                .await;
            let _ = this.update_in(cx, |d, w, c| {
                d.storyboard.workers = d.storyboard.workers.saturating_sub(1);
                if !d.story_current(&stamp) {
                    return;
                }
                let s = &mut d.storyboard;
                s.writing = false;
                let pending = s.after_save.take();
                match result {
                    Ok(saved) => {
                        s.observe(saved);
                        if explicit && !s.dirty() {
                            s.notice = None;
                            s.receipt = Some(
                                if retry {
                                    xingmang_account_service::shot_queue::SAVED_ONLY
                                } else {
                                    "已保存当前工程。"
                                }
                                .into(),
                            );
                        }
                        if let Some(intent) = pending {
                            if let Err(error) = d.story_intent(intent, w, c) {
                                d.storyboard.fail(error);
                            }
                        } else {
                            d.schedule_story_save(w, c);
                        }
                    }
                    Err(error) => {
                        s.save_failed = true;
                        s.fail(format!("{error} 修改仍保留在当前窗口，请重试保存。"));
                    }
                }
                c.notify();
            });
        })
        .detach();
    }

    pub(super) fn story_intent(
        &mut self,
        intent: Intent,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Outcome<()> {
        let s = &mut self.storyboard;
        let stores = s.stores()?;
        s.timer = None;
        if s.writing || (s.dirty() && !intent.drops_changes(s)) {
            s.after_save = Some(intent);
            self.save_story(false, w, cx);
            return Ok(());
        }
        let current = s.saved.as_ref().map(|i| i.id.clone());
        let refresh = matches!(intent, Intent::Refresh);
        let discard = matches!(intent, Intent::Discard);
        let discarded = current.clone().filter(|_| discard);
        let (target, blank, remove) = match intent {
            Intent::New => (None, true, None),
            Intent::Open(id) => (Some(id), false, None),
            Intent::Refresh | Intent::Discard => (current, true, None),
            Intent::Delete(id) => {
                if s.running(&id) || s.needs_save(&id) {
                    return Err(WAIT.into());
                }
                let item = s
                    .projects
                    .iter()
                    .find(|p| p.id == id)
                    .cloned()
                    .ok_or(STALE)?;
                let same = current.as_ref() == Some(&id);
                (current.filter(|_| !same), !same, Some(item))
            }
            Intent::Plan(quote) => return self.plan_story(quote, w, cx),
            Intent::Generate(which, plan, acknowledged) => {
                return self.start_story_queue(Some((which, *plan, acknowledged)), w, cx);
            }
            Intent::Recover => return self.start_story_queue(None, w, cx),
        };
        let stamp = s.stamp.clone();
        s.during_switch = Some(HashMap::new());
        let operation = s.begin("正在切换视频工程", false);
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    if let Some(item) = remove {
                        stores.projects.remove(&item)?;
                    }
                    match stores.home(target.as_deref(), blank) {
                        Err(error) if discard && error == STALE => stores.home(None, false),
                        result => result,
                    }
                })
                .await;
            let _ = this.update_in(cx, |d, w, c| {
                if !d.finish_story_work(&stamp, &operation) {
                    return;
                }
                match result {
                    Ok(home) => {
                        if let Some(discarded) = discarded {
                            d.storyboard.unsaved_batches.remove(&discarded);
                        }
                        d.install_story(home, w, c);
                        if refresh {
                            d.refresh_story_models(w, c);
                        }
                    }
                    Err(error) => {
                        d.storyboard.during_switch = None;
                        d.storyboard.fail(error);
                    }
                }
                c.notify();
            });
        })
        .detach();
        Ok(())
    }
}
