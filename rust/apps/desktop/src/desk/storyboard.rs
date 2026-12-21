//! The workbench edits one project while other queues remain attached to
//! their own durable project IDs and login. An explicit review
//! authorizes one plan or batch. Project writes, native pickers and late
//! results are scoped to the exact login which started them.
mod editor;
mod import;
mod mode;
mod model;
mod planning;
#[cfg(feature = "ui-tests")]
mod probe;
mod projects;
#[cfg(test)]
mod tests;
mod view;

use super::{Context, Desk, Window};
use import::ImportPreview;
use mode::{Scope, Stores};
#[cfg(feature = "ui-tests")]
pub(super) use probe::exercise;
use projects::Intent;
use std::collections::{HashMap, VecDeque};
use std::sync::{
    Arc, Weak,
    atomic::{AtomicBool, Ordering},
};
pub(super) use view::Panel;
use xingmang_account_core::{
    AccountId, Realm,
    chat_models::{ChatModels, Mode, Refresh, Selection},
};
use xingmang_account_service::{chat::Chat, pricing::PriceList};
use xingmang_storage::{
    asset_library::AssetLibrary,
    story::{Project, TrimSide},
    storyboard::{Item, StoryboardStore},
    video_library::{VideoAsset, VideoLibrary},
    video_tasks::VideoTaskStore,
};

type Outcome<T> = Result<T, String>;
const STALE: &str = "账号或视频项目已变化，请重新打开。";
const WAIT: &str = "请等待当前操作完成后再继续。";
const EMPTY: &str = "请先填写想法或添加镜头。";
const UNAVAILABLE: &str = "无法打开本机视频工程，请检查保存位置。";
const MODEL: &str = "当前模型不可用，请刷新后重新选择。";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Generation {
    All,
    Remaining,
    One(usize),
}

enum Action {
    New,
    Open(String),
    Refresh,
    Import,
    ConfirmImport(Arc<()>),
    CancelImport,
    Save,
    Discard,
    Delete(String),
    Rename(String),
    Idea(String),
    ShotCount(u8),
    Seconds(u8),
    Aspect(String),
    Captions(bool),
    TextModel(String, String),
    VideoModel(String, String),
    Plan,
    Stop,
    Select(usize),
    Add,
    Remove(usize),
    Move(usize, usize),
    Prompt(usize, String),
    Caption(usize, String),
    ShotSeconds(usize, u8),
    Trim(usize, TrimSide, f64),
    Attach(usize),
    RemoveImage(usize),
    UseClip(usize, String),
    RemoveClip(usize),
    Generate(Generation),
    ConfirmGenerate(Generation),
    Recover,
}

struct Operation {
    stop: Arc<AtomicBool>,
    cancellable: bool,
    label: &'static str,
}

struct Flight {
    operation: Operation,
    project: Project,
    automatic: bool,
}

#[derive(Default)]
pub(super) struct Session {
    visible: bool,
    stamp: Arc<()>,
    scope: Option<Scope>,
    stores: Option<Arc<Stores>>,
    projects: Vec<Item>,
    item: Option<Item>,
    saved: Option<Item>,
    selected: Option<usize>,
    clips: Vec<VideoAsset>,
    models: Option<ChatModels>,
    text_choices: Vec<(String, String)>,
    video_choices: Vec<(String, String)>,
    prices: Option<PriceList>,
    model_request: Option<Arc<()>>,
    new_draft: bool,
    price_request: Option<Arc<()>>,
    job: Option<Operation>,
    flights: HashMap<String, Flight>,
    pending_checks: VecDeque<String>,
    recovery_started: bool,
    // A terminal result may arrive between a disk read and its UI callback.
    during_switch: Option<HashMap<String, Item>>,
    unsaved_batches: HashMap<String, (Item, Project)>,
    picker: Option<Arc<()>>,
    import_choice: Option<Arc<()>>,
    import_preview: Option<ImportPreview>,
    timer: Option<gpui::Task<()>>,
    writing: bool,
    save_failed: bool,
    workers: usize,
    after_save: Option<Intent>,
    notice: Option<String>,
    receipt: Option<String>,
}

impl Session {
    fn project(&self) -> Option<&Project> {
        self.item.as_ref().map(|item| &item.project)
    }

    fn current_id(&self) -> Option<&str> {
        self.item.as_ref().map(|i| i.id.as_str())
    }

    fn running(&self, id: &str) -> bool {
        self.flights.contains_key(id) || self.pending_checks.iter().any(|pending| pending == id)
    }

    fn checking(&self, id: &str) -> bool {
        self.pending_checks.iter().any(|pending| pending == id)
            || self
                .flights
                .get(id)
                .is_some_and(|flight| !flight.operation.cancellable)
    }

    fn active_queue(&self) -> bool {
        self.current_id().is_some_and(|id| self.running(id))
    }

    fn can_switch(&self) -> bool {
        self.item.is_some()
            && self.stores().is_ok()
            && !self.save_failed
            && self.job.is_none()
            && self.picker.is_none()
            && self.import_choice.is_none()
            && self.import_preview.is_none()
            && self.after_save.is_none()
    }

    fn needs_save(&self, id: &str) -> bool {
        self.unsaved_batches.contains_key(id) || (self.current_id() == Some(id) && self.save_failed)
    }

    fn background_count(&self) -> usize {
        (self.flights.len() + self.pending_checks.len())
            .saturating_sub(usize::from(self.active_queue()))
    }

    fn active_operation(&self) -> Option<&Operation> {
        self.job
            .as_ref()
            .or_else(|| self.flights.get(self.current_id()?).map(|f| &f.operation))
    }

    fn busy(&self) -> bool {
        self.job.is_some()
            || self.picker.is_some()
            || self.import_choice.is_some()
            || self.import_preview.is_some()
            || self.after_save.is_some()
            || self.active_queue()
    }

    fn saving(&self) -> bool {
        self.writing
    }

    fn can_stop(&self) -> bool {
        self.active_operation()
            .is_some_and(|job| job.cancellable && !job.stop.load(Ordering::Acquire))
            || self.after_save.as_ref().is_some_and(Intent::cancellable)
    }

    fn stop(&mut self) {
        if let Some(job) = self.active_operation() {
            if job.cancellable && !job.stop.swap(true, Ordering::AcqRel) {
                self.notice =
                    Some("正在停止。已提交的片段仍可能生成并计费，将继续核对原任务。".into());
            }
        } else if self.after_save.as_ref().is_some_and(Intent::cancellable) {
            self.after_save = None;
            self.notice = Some("已取消，未向模型提交请求。".into());
        }
    }

    fn status(&self) -> &'static str {
        if let Some(job) = self.active_operation() {
            return job.label;
        }
        if self.active_queue() {
            return "正在等待续查原有片段";
        }
        if self.import_choice.is_some() {
            return "正在读取选中的分镜文件";
        }
        if self.import_preview.is_some() {
            return "请核对导入内容";
        }
        if self.picker.is_some() {
            return "正在选择开头图";
        }
        if self.saving() {
            return "正在保存分镜";
        }
        if self.save_failed {
            return "上次保存未完成，请先重试保存";
        }
        if self.models_busy() {
            return "正在读取模型";
        }
        if self.dirty() {
            return "有修改待保存";
        }
        if self.offline() {
            return "离线练习 · 示例工程只在本次使用中保留";
        }
        if !self.supported() {
            return "当前账号暂时无法使用分镜工作台";
        }
        "分镜和片段保存在当前账号的本机项目中"
    }

    fn begin(&mut self, label: &'static str, cancellable: bool) -> Arc<AtomicBool> {
        let stop = Arc::new(AtomicBool::new(false));
        self.job = Some(Operation {
            label,
            cancellable,
            stop: stop.clone(),
        });
        self.workers += 1;
        stop
    }

    fn owns(&self, stop: &Arc<AtomicBool>) -> bool {
        self.job
            .as_ref()
            .is_some_and(|job| Arc::ptr_eq(&job.stop, stop))
    }

    fn reset(&mut self) {
        self.stop();
        for flight in self.flights.values() {
            flight.operation.stop.store(true, Ordering::Release);
        }
        *self = Self {
            visible: self.visible,
            workers: self.workers,
            ..Default::default()
        };
    }

    fn fail(&mut self, reason: impl Into<String>) {
        self.receipt = None;
        self.notice = Some(reason.into());
    }
}

impl Desk {
    fn story_current(&self, stamp: &Arc<()>) -> bool {
        Arc::ptr_eq(stamp, &self.storyboard.stamp)
            && self
                .storyboard
                .scope
                .as_ref()
                .is_some_and(|scope| scope.matches(&self.story_scope()))
    }

    fn finish_story_work(&mut self, stamp: &Arc<()>, stop: &Arc<AtomicBool>) -> bool {
        self.storyboard.workers = self.storyboard.workers.saturating_sub(1);
        if !self.story_current(stamp) || !self.storyboard.owns(stop) {
            return false;
        }
        self.storyboard.job = None;
        true
    }

    pub(super) fn sync_story(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if (!self.storyboard.visible && self.storyboard.scope.is_none())
            || self.story_current(&self.storyboard.stamp)
        {
            return;
        }
        self.storyboard.reset();
        self.reset_story_inputs(w, cx);
        if self.storyboard.visible {
            self.storyboard.scope = Some(self.story_scope());
            if let Err(error) = self.load_story(w, cx) {
                self.storyboard.fail(error);
            }
        }
        cx.notify();
    }

    fn story_active(&mut self, active: bool, w: &mut Window, cx: &mut Context<Self>) {
        self.storyboard.visible = active;
        if !active {
            self.storyboard.picker = None;
            self.storyboard.cancel_import();
            if !self.storyboard.busy() && !self.storyboard.save_failed {
                self.save_story(false, w, cx);
            }
            return;
        }
        let reopen = self.story_current(&self.storyboard.stamp) && !self.storyboard.busy();
        self.sync_story(w, cx);
        if reopen {
            self.refresh_story_models(w, cx);
        }
    }

    pub(super) fn story_close(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.storyboard.busy() || self.storyboard.workers != 0 {
            self.notice = Some("分镜工作台正在处理任务，请完成或停止后再关闭。");
        } else if !self.storyboard.unsaved_batches.is_empty() {
            self.notice =
                Some("有视频工程的任务结果尚未保存，请到工程列表打开对应工程后重试保存。");
        } else if self.storyboard.dirty() {
            self.save_story(false, w, cx);
            self.notice = Some(if self.storyboard.saving() {
                "分镜正在保存，请稍后再关闭。"
            } else {
                "分镜还未保存，请回到分镜工作台保存或放弃修改。"
            });
        } else {
            return true;
        }
        cx.notify();
        false
    }

    fn story_action(&mut self, action: Action, w: &mut Window, cx: &mut Context<Self>) {
        if !self.storyboard.visible {
            return;
        }
        if !self.story_current(&self.storyboard.stamp) {
            self.sync_story(w, cx);
            return;
        }
        if !self.storyboard.save_failed {
            self.storyboard.notice = None;
        }
        self.storyboard.receipt = None;
        if let Err(error) = self.apply_story_action(action, w, cx) {
            self.storyboard.fail(error);
        }
        cx.notify();
    }

    fn apply_story_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Outcome<()> {
        use Action::*;
        if let ConfirmImport(token) = action {
            return self.confirm_story_import(token, w, cx);
        }
        if matches!(action, CancelImport) {
            self.storyboard.cancel_import();
            return Ok(());
        }
        if matches!(action, Stop) {
            self.storyboard.stop();
            return Ok(());
        }
        if self.storyboard.busy()
            && !(matches!(action, New | Open(_) | Delete(_)) && self.storyboard.can_switch())
        {
            return Err(WAIT.into());
        }
        if matches!(action, Refresh) && self.storyboard.stores.is_none() {
            return self.load_story(w, cx);
        }
        self.storyboard.stores()?;
        match action {
            New | Open(_) | Refresh | Discard | Delete(_) | Plan | Generate(_)
            | ConfirmGenerate(_) | Recover => {
                let intent = self.storyboard.prepare(action)?;
                self.story_intent(intent, w, cx)?;
            }
            Import => self.import_story(w, cx)?,
            Save => self.save_story(true, w, cx),
            Attach(index) => self.attach_story_images(index, w, cx)?,
            UseClip(index, id) => self.borrow_story_clip(index, id, w, cx)?,
            _ => {
                let rename = matches!(action, Rename(_));
                let reset = self.storyboard.edit(action)?;
                if reset {
                    self.sync_story_inputs(w, cx);
                }
                if rename {
                    self.save_story(true, w, cx);
                } else {
                    self.schedule_story_save(w, cx);
                }
            }
        }
        Ok(())
    }
}
