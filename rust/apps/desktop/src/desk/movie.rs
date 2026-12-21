//! Single-clip workbench. A login stamp guards every asynchronous return. The
//! task ledger, not the edited prompt, is the only source for recovery.
mod catalog;
mod jobs;
#[cfg(feature = "ui-tests")]
mod probe;
mod store;
#[cfg(test)]
mod tests;
mod view;

use super::{Context, Desk, Window};
use jobs::Attempt;
#[cfg(feature = "ui-tests")]
pub(super) use probe::exercise;
use std::sync::{Arc, Weak};
use store::Files;
pub(super) use view::Panel;
use xingmang_account_core::{
    AccountId, Failure,
    chat_models::{ChatModels, Mode, Refresh, Selection},
    video::{Aspect, ChatSettings, Provider, Request, chat_seconds_choices},
};
use xingmang_account_service::{
    image::Asset,
    video::{Problem, Stage, Videos},
};
use xingmang_storage::{video_library::VideoAsset, video_tasks::VideoTask};

const STALE: &str = "登录状态已变化，请重新打开视频页。";
const MODEL: &str = "当前视频模型不可用，请刷新模型后重新选择。";
const NO_HISTORY: &str = "未能核对本机视频记录，请检查保存位置并刷新后再试。";
const WAIT: &str = "请等待当前操作完成。";

enum Action {
    Draft(String),
    SetModel(String, String),
    RefreshModels,
    SetSeconds(u8),
    SetAspect(Aspect),
    Attach,
    Paste,
    RemoveSource(usize),
    Generate,
    ConfirmGenerate,
    Stop,
    Resume(String),
    Export(String),
}

struct Scope {
    account: Option<AccountId>,
    marker: Weak<()>,
    live: bool,
}

impl Scope {
    fn current(&self) -> bool {
        self.marker.strong_count() != 0
    }

    fn matches(&self, next: &Self) -> bool {
        self.live == next.live
            && self.account == next.account
            && self.current()
            && self.marker.ptr_eq(&next.marker)
    }
}

#[derive(Default)]
pub(super) struct Session {
    visible: bool,
    scope: Option<Scope>,
    stamp: Arc<()>,
    models: Option<ChatModels>,
    selected: Option<Selection>,
    choices: Vec<(String, String)>,
    request: Request,
    aspect: Aspect,
    sources: Vec<Asset>,
    assets: Vec<VideoAsset>,
    balance_usd: Option<f64>,
    prices: Option<xingmang_account_service::pricing::PriceList>,
    prices_loading: bool,
    files: Option<Files>,
    service: Option<Videos>,
    transfer: Option<Arc<()>>,
    history_ticket: Arc<()>,
    reviewed: jobs::Receipts,
    history_loading: bool,
    history_ready: bool,
    resumable: Vec<VideoTask>,
    unconfirmed: usize,
    uncertain: bool,
    pending: Option<Attempt>,
    stage: Option<Stage>,
    workers: usize,
    notice: Option<String>,
    receipt: Option<String>,
}

impl Session {
    fn account(&self) -> Option<AccountId> {
        self.scope.as_ref().filter(|scope| scope.live)?.account
    }

    fn offline(&self) -> bool {
        self.account().is_none()
    }

    fn busy(&self) -> bool {
        self.pending.is_some() || self.transfer.is_some() || self.history_loading
    }

    fn status(&self) -> &'static str {
        if self.transfer.is_some() {
            return "正在处理文件";
        }
        if self.pending.is_some() && !self.can_stop() {
            return "正在停止并核对本次任务";
        }
        if self.offline() && self.can_stop() {
            return "正在准备固定示例片段";
        }
        match self.stage {
            Some(Stage::Preparing) => "正在核对模型和保存位置",
            Some(Stage::Submitting) => "正在提交视频",
            Some(Stage::Processing | Stage::Progress(_)) => "正在生成视频",
            Some(Stage::Delayed) => "排队较久，请勿重复提交",
            Some(Stage::Downloading) => "正在下载视频",
            Some(Stage::Saving) => "正在保存视频",
            None if self.history_loading => "正在读取本机视频记录",
            None if self.models_busy() => "正在读取视频模型",
            None if self.offline() => "离线练习 · 仅展示固定示例片段",
            None if self.unconfirmed != 0 || self.uncertain => {
                "有提交结果尚未确认，请先核对用量账单"
            }
            None if !self.resumable.is_empty() => "有视频可以继续查询或下载",
            None if self.choices.is_empty() => "暂无可用的视频模型",
            None => "按所选模型计费 · 完成后自动保存到本机",
        }
    }

    fn reset(&mut self) {
        self.stop();
        *self = Self {
            visible: self.visible,
            workers: self.workers,
            ..Default::default()
        };
    }
}

impl Desk {
    fn movie_scope(&self) -> Scope {
        if let Some((account, marker)) = self.canvas_session() {
            Scope {
                account: Some(account),
                marker,
                live: true,
            }
        } else {
            Scope {
                account: self.account.profile().map(|p| p.account),
                marker: self.account.profile_stamp(),
                live: false,
            }
        }
    }

    fn movie_current(&self, stamp: &Arc<()>) -> bool {
        Arc::ptr_eq(stamp, &self.movie.stamp)
            && self
                .movie
                .scope
                .as_ref()
                .is_some_and(|s| s.matches(&self.movie_scope()))
    }

    pub(super) fn sync_movie(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.movie.visible && self.movie.scope.is_none() {
            return;
        }
        if self.movie_current(&self.movie.stamp) {
            self.sync_movie_previews(w);
            return;
        }
        self.movie.reset();
        self.reset_movie_inputs(w, cx);
        if !self.movie.visible {
            return;
        }
        self.movie.scope = Some(self.movie_scope());
        if let Some(account) = self.movie.account() {
            self.movie.models = Some(ChatModels::new(account));
            self.movie.selected = Some(Selection::new(account, Mode::Video));
            self.refresh_movie(Refresh::Background, w, cx);
        } else {
            self.movie.practice();
        }
        self.sync_movie_previews(w);
        cx.notify();
    }

    fn movie_active(&mut self, active: bool, w: &mut Window, cx: &mut Context<Self>) {
        self.movie.visible = active;
        if !active {
            // The native picker must lose its grant on navigation. Paid jobs
            // continue in the background under the original account.
            self.movie.transfer = None;
            return;
        }
        let refresh = self.movie_current(&self.movie.stamp) && !self.movie.busy();
        self.sync_movie(w, cx);
        if refresh {
            self.refresh_movie(Refresh::Background, w, cx);
        }
    }

    pub(super) fn movie_close(&mut self, _w: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.movie.transfer.is_some() {
            self.notice = Some("请先完成或取消视频文件操作。");
        } else {
            self.movie.stop();
            if self.movie.workers == 0 {
                return true;
            }
            self.notice = Some("正在等待视频处理完成，请稍后再关闭。");
        }
        cx.notify();
        false
    }

    fn movie_action(&mut self, action: Action, w: &mut Window, cx: &mut Context<Self>) {
        if !self.movie.visible {
            return;
        }
        if !self.movie_current(&self.movie.stamp) {
            self.sync_movie(w, cx);
            return;
        }
        if !matches!(action, Action::Draft(_)) {
            self.movie.notice = None;
            self.movie.receipt = None;
        }
        if let Err(error) = self.apply_movie_action(action, w, cx) {
            self.movie.notice = Some(error.into());
        }
        self.sync_movie_previews(w);
        cx.notify();
    }

    fn apply_movie_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), &'static str> {
        use Action::*;
        if self.movie.busy() && !matches!(action, Draft(_) | Stop) {
            return Err(WAIT);
        }
        match action {
            Draft(text) => self.movie.request.prompt = text,
            SetModel(group, model) => self.movie.choose(group, model)?,
            RefreshModels if self.movie.offline() => {
                self.movie.receipt = Some("已载入练习模型列表。".into());
            }
            RefreshModels => self.refresh_movie(Refresh::Manual, w, cx),
            SetSeconds(seconds) => self.movie.set_seconds(seconds)?,
            SetAspect(aspect) => self.movie.aspect = aspect,
            Attach | Paste | Export(_) => self.movie_transfer(action, w, cx)?,
            RemoveSource(index) => self.movie.remove_source(index)?,
            Stop => self.movie.stop(),
            Generate | ConfirmGenerate | Resume(_) => self.begin_movie_job(action, w, cx)?,
        }
        Ok(())
    }
}
