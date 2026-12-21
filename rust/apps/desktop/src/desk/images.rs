//! The image page owns a model snapshot and one service per login. Leaving the
//! page does not cancel paid work. Changing login revokes every UI and file
//! operation, retaining only the write grants for outstanding paid pictures.
mod jobs;
#[cfg(feature = "ui-tests")]
mod probe;
mod store;
#[cfg(test)]
mod tests;
mod view;

use super::{Context, Desk, Window};
use jobs::{Attempt, Download};
#[cfg(feature = "ui-tests")]
pub(super) use probe::exercise;
use std::sync::{Arc, Weak};
pub(super) use view::Panel;
use xingmang_account_core::{
    AccountId, Failure,
    chat_models::{ChatModels, Mode, Refresh, Selection},
};
use xingmang_account_service::image::{
    Asset, Images, Problem, Quality, Recovery, Request, Resolution, Stage, capability,
};
use xingmang_media::Picture;
use xingmang_storage::asset_library::AssetLibrary;

enum Action {
    Draft(String),
    SetModel(String, String),
    RefreshModels,
    SetSize(Option<String>),
    SetQuality(Quality),
    SetResolution(Resolution),
    Attach,
    Paste,
    RemoveSource(usize),
    UseAsset(String),
    Copy(String),
    Export(String),
    Generate,
    Stop,
    RetryDownload,
    PostponeDownload,
    RetrySave,
}

struct Scope {
    account: Option<AccountId>,
    marker: Weak<()>,
    live: bool,
}

impl Scope {
    fn matches(&self, other: &Self) -> bool {
        self.live == other.live
            && self.account == other.account
            && self.marker.strong_count() != 0
            && self.marker.ptr_eq(&other.marker)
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
    sources: Vec<Asset>,
    assets: Vec<Asset>,
    library: Option<AssetLibrary>,
    service: Option<Images>,
    transfer: Option<Arc<()>>,
    pending: Option<Attempt>,
    stage: Option<Stage>,
    downloads: Vec<Download>,
    retired: Vec<Recovery>,
    workers: usize,
    notice: Option<String>,
    receipt: Option<String>,
}

impl Session {
    fn account(&self) -> Option<AccountId> {
        self.scope.as_ref().filter(|s| s.live)?.account
    }

    fn offline(&self) -> bool {
        self.account().is_none()
    }

    fn busy(&self) -> bool {
        self.pending.is_some() || self.transfer.is_some()
    }

    fn models_busy(&self) -> bool {
        self.models.as_ref().is_some_and(|m| m.progress().busy())
    }

    fn status(&self) -> &'static str {
        if self.transfer.is_some() {
            return "正在处理图片";
        }
        if self.offline() && self.can_stop() {
            return "正在绘制练习示例";
        }
        match self.stage {
            Some(Stage::Queued) => "正在排队",
            Some(Stage::Preparing) => "正在核对模型和保存位置",
            Some(Stage::Submitting) => "正在提交图片",
            Some(Stage::Processing) => "正在生成图片",
            Some(Stage::Downloading) => "正在下载图片",
            Some(Stage::Saving) => "正在保存图片",
            None if self.has_unsaved() => "有图片尚未保存",
            None if self.can_retry_download() => "有图片待下载",
            None if self.models_busy() => "正在读取图片模型",
            None if self.offline() => "离线练习 · 示例图片仅在本次使用中保留",
            None if self.choices.is_empty() => "暂无可用的图片模型",
            None => "按所选模型计费 · 自动保存到作品库",
        }
    }

    fn practice(&mut self) {
        self.choices = [
            "gpt-image-2.6-flare",
            "gpt-image-2",
            "gemini-3-pro-image-preview",
            "grok-imagine-image",
        ]
        .into_iter()
        .map(|name| ("图片模型".into(), name.to_owned()))
        .collect();
        let (group, model) = self.choices[0].clone();
        self.set_route(group, model);
    }

    fn set_route(&mut self, group: String, model: String) {
        if self.request.model != model {
            self.request.size = None;
            self.request.resolution = Some(Resolution::K1);
            self.request.quality =
                capability(&model).and_then(|cap| cap.qualities.first().copied());
        }
        self.request.group = group;
        self.request.model = model;
    }

    fn settle_models(&mut self) {
        let (Some(models), Some(selected)) = (&self.models, &mut self.selected) else {
            return;
        };
        if models.progress().busy() {
            return;
        }
        let catalog = models.catalog(Mode::Image);
        let change = catalog.settle(selected, false);
        let mut choices = vec![];
        for item in catalog.menu().into_iter().flat_map(|section| section.items) {
            let mut choice = selected.clone();
            if capability(item.model).is_some()
                && catalog.select(&mut choice, item.model)
                && let Ok(target) = models.target(&choice)
            {
                choices.push((target.group.to_owned(), target.model.to_owned()));
            }
        }
        self.choices = choices;
        if let Some(change) = change {
            self.notice = Some(change.message());
        } else if let Some(error) = models.progress().hint() {
            self.notice = Some(error.into());
        }
        if let Ok(target) = models.target(selected) {
            self.set_route(target.group.to_owned(), target.model.to_owned());
        }
    }

    fn choose(&mut self, group: String, model: String) -> Result<(), &'static str> {
        if self.models_busy() || !self.choices.iter().any(|(g, m)| g == &group && m == &model) {
            return Err(Problem::Model.message());
        }
        if let (Some(models), Some(selected)) = (&self.models, &mut self.selected) {
            let mut choice = selected.clone();
            if !models.catalog(Mode::Image).select(&mut choice, &model)
                || choice.model() != model
                || choice.group() != group
                || models.target(&choice).is_err()
            {
                return Err(Problem::Model.message());
            }
            *selected = choice;
        }
        self.set_route(group, model);
        // The catalog may prefer the newly selected group for other models.
        // Rebuild their display routes before they can be clicked again.
        self.settle_models();
        Ok(())
    }

    // Fail closed on a changed directory, even when an old choice is still
    // painted. The group in the button is never a source of authorization.
    fn check_model(&self) -> Result<(), &'static str> {
        let request = &self.request;
        if self
            .scope
            .as_ref()
            .is_some_and(|scope| scope.marker.strong_count() == 0)
        {
            return Err("登录状态已变化，请刷新模型后重试。");
        }
        if self.models_busy()
            || !self
                .choices
                .iter()
                .any(|(g, m)| *g == request.group && *m == request.model)
        {
            return Err(Problem::Model.message());
        }
        if let Some(account) = self.account() {
            let models = self.models.as_ref().ok_or(Problem::Model.message())?;
            let selected = self.selected.as_ref().ok_or(Problem::Model.message())?;
            let target = models.target(selected).map_err(|e| e.message())?;
            if account != target.account
                || target.group != request.group
                || target.model != request.model
            {
                return Err(Problem::Model.message());
            }
            if self
                .service
                .as_ref()
                .is_none_or(|s| s.account() != account || !s.current())
            {
                return Err("登录状态已变化，请刷新模型后重试。");
            }
        }
        Ok(())
    }

    fn retire_service(&mut self) {
        if let Some(client) = self.service.take() {
            let recovery = client.recovery();
            if recovery.has_pending_work() || recovery.has_unsaved() {
                self.retired.push(recovery);
            }
        }
        self.library = None;
        self.downloads.clear();
    }

    fn reset(&mut self) {
        self.stop();
        self.retire_service();
        *self = Self {
            visible: self.visible,
            retired: std::mem::take(&mut self.retired),
            workers: self.workers,
            ..Default::default()
        };
    }
}

impl Desk {
    fn image_scope(&self) -> Scope {
        if let Some((id, marker)) = self.canvas_session() {
            Scope {
                account: Some(id),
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

    fn image_current(&self, stamp: &Arc<()>) -> bool {
        Arc::ptr_eq(stamp, &self.images.stamp)
            && self
                .images
                .scope
                .as_ref()
                .is_some_and(|s| s.matches(&self.image_scope()))
    }

    pub(super) fn switch_has_image_work(&self) -> bool {
        self.images.pending.is_some()
    }

    pub(super) fn sync_images(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.images.visible && self.images.scope.is_none() {
            return;
        }
        if self.image_current(&self.images.stamp) {
            self.sync_image_previews(w);
            return;
        }
        self.images.reset();
        self.reset_image_inputs(w, cx);
        if !self.images.visible {
            return;
        }
        self.images.scope = Some(self.image_scope());
        if let Some(account) = self.images.account() {
            self.images.models = Some(ChatModels::new(account));
            self.images.selected = Some(Selection::new(account, Mode::Image));
            self.refresh_image_models(Refresh::Background, w, cx);
        } else {
            self.images.practice();
        }
        self.sync_image_previews(w);
        cx.notify();
    }

    fn images_active(&mut self, active: bool, w: &mut Window, cx: &mut Context<Self>) {
        self.images.visible = active;
        if !active {
            self.images.transfer = None;
            return;
        }
        let refresh = self.image_current(&self.images.stamp) && !self.images.busy();
        self.sync_images(w, cx);
        if refresh {
            self.refresh_image_models(Refresh::Background, w, cx);
        }
    }

    pub(super) fn images_close(&mut self, _w: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.images.transfer.is_some() {
            self.notice = Some("请先完成或取消图片文件操作。");
        } else {
            self.images.stop();
            if self.images.workers != 0 {
                self.notice = Some("正在等待图片处理完成，请稍后再关闭。");
            } else if self.images.has_unsaved() {
                self.notice = Some("图片只保存在内存中，请释放磁盘空间后回到画图页补存。");
            } else {
                return true;
            }
        }
        cx.notify();
        false
    }

    fn image_action(&mut self, action: Action, w: &mut Window, cx: &mut Context<Self>) {
        if !self.images.visible {
            return;
        }
        if !self.image_current(&self.images.stamp) {
            self.sync_images(w, cx);
            return;
        }
        if !matches!(action, Action::Draft(_)) {
            self.images.notice = None;
            self.images.receipt = None;
        }
        if let Err(error) = self.apply_image_action(action, w, cx) {
            self.images.notice = Some(error.into());
        }
        self.sync_image_previews(w);
        cx.notify();
    }

    fn apply_image_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), &'static str> {
        use Action::*;
        if self.images.busy() && !matches!(action, Stop | Draft(_)) {
            return Err("请等待当前操作完成。");
        }
        match action {
            Draft(text) => self.images.request.prompt = text,
            SetModel(group, model) => self.images.choose(group, model)?,
            SetSize(value) => self.images.request.size = value,
            SetQuality(value) => {
                if !capability(&self.images.request.model)
                    .is_some_and(|c| c.qualities.contains(&value))
                {
                    return Err(Problem::Quality.message());
                }
                self.images.request.quality = Some(value);
            }
            SetResolution(value) => {
                if !capability(&self.images.request.model)
                    .is_some_and(|c| c.resolutions.contains(&value))
                {
                    return Err(Problem::Resolution.message());
                }
                self.images.request.resolution = Some(value);
            }
            RefreshModels => {
                if self.images.offline() {
                    self.images.receipt = Some("已载入练习模型列表。".into());
                } else {
                    self.refresh_image_models(Refresh::Manual, w, cx);
                }
            }
            RemoveSource(i) => {
                if i >= self.images.sources.len() {
                    return Err(Problem::Source.message());
                }
                self.images.sources.remove(i);
                self.images.request.sources.remove(i);
            }
            UseAsset(id) => {
                let item = self
                    .images
                    .assets
                    .iter()
                    .find(|a| a.id == id)
                    .ok_or(Problem::Source.message())?
                    .clone();
                self.images.add_sources(vec![item])?;
            }
            Attach | Paste | Copy(_) | Export(_) => self.image_transfer(action, w, cx)?,
            Stop => self.images.stop(),
            PostponeDownload => self.images.postpone_download()?,
            Generate | RetryDownload | RetrySave => self.begin_image_job(action, w, cx)?,
        }
        Ok(())
    }

    fn refresh_image_models(&mut self, refresh: Refresh, w: &mut Window, cx: &mut Context<Self>) {
        let Some(id) = self.images.account() else {
            return;
        };
        let Some(chat) = self
            .account
            .chat_service()
            .filter(|c| c.account() == id && c.current())
        else {
            self.images.notice = Some("账号暂不可用，请稍后刷新图片模型。".into());
            return;
        };
        if self.images.service.as_ref().is_none_or(|s| !s.current()) {
            self.images.retire_service();
            let library = match self.asset_library(w, cx) {
                Ok(library) if library.account() == id => library,
                _ => {
                    self.images.notice =
                        Some("无法访问当前账号的素材库，请检查保存位置后刷新。".into());
                    return;
                }
            };
            self.images.service = Some(Images::new(
                chat.clone(),
                Arc::new(store::Local(library.clone())),
            ));
            self.images.library = Some(library);
        }
        let Some(request) = self
            .images
            .models
            .as_mut()
            .and_then(|m| m.begin_refresh(refresh))
        else {
            return;
        };
        let stamp = self.images.stamp.clone();
        cx.spawn_in(w, async move |this, cx| {
            let groups = cx
                .background_executor()
                .spawn(async move { chat.groups() })
                .await;
            let _ = this.update_in(cx, |d, w, c| {
                if d.image_current(&stamp)
                    && let Some(models) = d.images.models.as_mut()
                {
                    models.complete_groups(request, groups);
                    d.read_image_models(w, c);
                }
            });
        })
        .detach();
    }

    fn read_image_models(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(models) = &mut self.images.models else {
            return;
        };
        for request in models.take_requests() {
            let stamp = self.images.stamp.clone();
            let client = self
                .account
                .chat_service()
                .filter(|s| s.account() == request.account());
            let group = request.group().to_owned();
            cx.spawn_in(w, async move |this, cx| {
                let ids = cx
                    .background_executor()
                    .spawn(async move { client.ok_or(Failure::SessionLost)?.models(&group) })
                    .await;
                let _ = this.update_in(cx, |d, w, c| {
                    if d.image_current(&stamp)
                        && let Some(models) = d.images.models.as_mut()
                    {
                        models.complete_models(&request, ids.map(|ids| (request.group(), ids)));
                        d.read_image_models(w, c);
                    }
                });
            })
            .detach();
        }
        self.images.settle_models();
        cx.notify();
    }
}
