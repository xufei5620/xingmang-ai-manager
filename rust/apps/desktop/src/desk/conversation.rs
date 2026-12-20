//! The workbench owns one chat session independent of page navigation.
//! A login change drops every view of the previous user's text, including the
//! input widgets' undo buffers. Background work is bound to a specific login.
mod archive;
mod files;
mod models;
mod persistence;
mod replies;
#[cfg(test)]
mod tests;
mod transfer;

use super::{Context, Desk, Window};
use archive::{Archive, Writer};
use gpui::Task;
use replies::{Attempt, Turn};
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use xingmang_account_core::{AccountId, Realm, chat_models::ChatModels};
use xingmang_records::conversations::{
    ChatError, DeleteConfirmation, DeleteTarget, ParameterDraft, Workspace,
};

pub(super) enum Action {
    New,
    Select(u64),
    Rename(u64, String),
    Pin(u64, bool),
    Delete(DeleteTarget),
    ConfirmDelete,
    CancelDelete,
    Draft(String),
    Send,
    Stop,
    Retry,
    RetrySave,
    Reload,
    ReadPrevious,
    Import,
    ConfirmImport,
    CancelImport,
    Export(u64),
    Attach,
    RemoveFile(usize),
    SetModel(String),
    RefreshModels,
    ApplyParameters(ParameterDraft),
    SavePhrase(String),
    RemovePhrase(usize),
    UsePhrase(usize),
    DismissLength,
    Continue,
}

enum Scope {
    Practice(Option<AccountId>),
    Account(AccountId, Weak<()>),
}

impl Scope {
    fn matches(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Practice(a), Self::Practice(b)) => a == b,
            (Self::Account(a, marker), Self::Account(b, next)) => {
                a == b && marker.ptr_eq(next) && marker.strong_count() != 0
            }
            _ => false,
        }
    }
}

#[derive(Default)]
pub(super) struct Session {
    visible: bool,
    scope: Option<Scope>,
    stamp: Arc<()>,
    workspace: Option<Workspace>,
    archive: Option<Archive>,
    writer: Option<Arc<Writer>>,
    // An older session's final write can outlive its UI. Hold new reads until
    // that write finishes, including an immediate re-login to the same account.
    workers: usize,
    waiting: bool,
    loading: bool,
    previous: bool,
    save_timer: Option<Task<()>>,
    save_error: Option<String>,
    dirty: bool,
    discard_armed: bool,
    invalid_draft: bool,
    confirmation: Option<DeleteConfirmation>,
    pick: Option<Arc<()>>,
    transfer: Option<Arc<()>>,
    importing: Option<xingmang_records::conversations::PendingImport>,
    receipt: Option<String>,
    service: Option<xingmang_account_service::chat::Chat>,
    models: Option<ChatModels>,
    pending: HashMap<u64, Attempt>,
    turns: HashMap<u64, Turn>,
    notice: Option<String>,
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

impl Session {
    pub(super) fn workspace(&self) -> Option<&Workspace> {
        if self.loading {
            return None;
        }
        if let Some(Scope::Account(_, marker)) = &self.scope
            && marker.strong_count() == 0
        {
            return None;
        }
        self.workspace.as_ref()
    }

    fn account_id(&self) -> Option<AccountId> {
        match &self.scope {
            Some(Scope::Account(id, _)) => Some(*id),
            _ => None,
        }
    }

    pub(super) fn offline(&self) -> bool {
        self.account_id().is_none()
    }

    pub(super) fn status(&self) -> &'static str {
        if self.waiting || self.loading {
            "正在读取聊天记录"
        } else if self.previous {
            "正在查看上一份记录 · 只读"
        } else if self.save_error.is_some() {
            if self.workspace.is_none() {
                "聊天记录未载入"
            } else {
                "有更改尚未保存"
            }
        } else if self.offline() {
            "离线练习 · 只在本次使用中保留"
        } else if self.dirty || self.workers != 0 {
            "正在保存"
        } else if self.pick.is_some() {
            "正在读取附件"
        } else {
            "当前账号 · 本机保存"
        }
    }

    pub(super) fn error(&self) -> Option<&str> {
        self.save_error
            .as_deref()
            .or(self.notice.as_deref())
            .or_else(|| self.turns.get(&self.workspace()?.active().id)?.notice)
    }

    pub(super) fn read_only(&self) -> bool {
        self.previous
    }

    pub(super) fn can_retry(&self) -> bool {
        !self.loading
            && !self.waiting
            && self.workers == 0
            && (self.save_error.is_some() || self.previous)
    }

    pub(super) fn can_read_previous(&self) -> bool {
        self.can_retry() && self.archive.is_some() && self.workspace.is_none()
    }

    pub(super) fn can_reload(&self) -> bool {
        self.can_retry() && self.writer.is_some() && self.dirty && self.pending.is_empty()
    }

    pub(super) fn delete_target(&self) -> Option<DeleteTarget> {
        self.confirmation.as_ref().map(DeleteConfirmation::target)
    }

    fn set_visible(&mut self, visible: bool) {
        self.visible = visible;
        if let Some(workspace) = self.workspace.as_mut() {
            workspace.set_page_active(visible);
        }
        if !visible {
            self.confirmation = None;
            self.pick = None;
            self.transfer = None;
            self.importing = None;
        }
    }

    fn editable(&self) -> Result<(), String> {
        if !self.visible || self.workspace().is_none() {
            Err("请等待对话载入后再操作。".into())
        } else if self.previous {
            Err("正在查看上一份记录。请重新载入当前记录后再编辑。".into())
        } else {
            Ok(())
        }
    }

    fn edit(&mut self, action: Action) -> Result<Effect, ChatError> {
        use Action::*;
        let workspace = self.workspace.as_mut().ok_or(ChatError::Stale)?;
        let mut effect = Effect::Save;
        match action {
            Draft(text) => {
                let changed = workspace.active().draft != text;
                let result = workspace.set_draft(&text, now());
                self.invalid_draft = result.is_err();
                result?;
                return Ok(if changed {
                    Effect::Debounce
                } else {
                    Effect::None
                });
            }
            New => {
                workspace.new_chat(now())?;
                effect = Effect::Switch;
            }
            Continue => {
                workspace.continue_in_new(now())?;
                effect = Effect::Switch;
            }
            Select(id) => {
                workspace.select(id)?;
                effect = Effect::Switch;
            }
            Rename(id, title) => {
                if title.trim().is_empty() {
                    return Err(ChatError::Empty);
                }
                workspace.rename(id, &title)?;
            }
            Pin(id, pinned) => workspace.pin(id, pinned)?,
            Delete(target) => {
                self.confirmation = Some(workspace.prepare_delete(target)?);
                return Ok(Effect::None);
            }
            ConfirmDelete => {
                let confirmation = self.confirmation.take().ok_or(ChatError::Stale)?;
                let before = workspace.active().id;
                workspace.confirm_delete(confirmation, now())?;
                self.turns.retain(|id, turn| {
                    workspace
                        .find(*id)
                        .and_then(|c| c.messages.last())
                        .is_some_and(|m| m.id == turn.id)
                });
                if before != workspace.active().id {
                    effect = Effect::Switch;
                }
            }
            CancelDelete => {
                self.confirmation = None;
                return Ok(Effect::None);
            }
            RemoveFile(index) => workspace.remove_draft_file(index)?,
            ApplyParameters(draft) => {
                if workspace.active().is_busy() {
                    return Err(ChatError::Busy);
                }
                workspace.apply_parameters(&draft)?;
                self.turns.remove(&workspace.active().id);
            }
            SavePhrase(text) => {
                if text.trim().is_empty() {
                    return Err(ChatError::Empty);
                }
                workspace.save_phrase(&text)?;
            }
            RemovePhrase(index) => workspace.remove_phrase(index)?,
            UsePhrase(index) => {
                workspace.use_phrase(index, now())?;
                effect = Effect::Sync;
            }
            DismissLength => workspace.dismiss_length_notice()?,
            Send | Stop | Retry | RetrySave | Reload | ReadPrevious | Attach | SetModel(_)
            | RefreshModels | Import | Export(_) | ConfirmImport | CancelImport => {
                return Err(ChatError::Stale);
            }
        }
        if matches!(effect, Effect::Switch) {
            self.confirmation = None;
            self.pick = None;
        }
        Ok(effect)
    }
}

enum Effect {
    None,
    Debounce,
    Save,
    Sync,
    Switch,
}

impl Desk {
    fn chat_scope(&self) -> Scope {
        if let Some((id, marker)) = self.canvas_session() {
            Scope::Account(id, marker)
        } else {
            Scope::Practice(self.account.profile().map(|profile| profile.account))
        }
    }

    fn chat_current(&self, stamp: &Arc<()>) -> bool {
        Arc::ptr_eq(stamp, &self.conversation.stamp)
            && self
                .conversation
                .scope
                .as_ref()
                .is_some_and(|s| s.matches(&self.chat_scope()))
    }

    pub(super) fn sync_conversation(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.conversation.visible && self.conversation.scope.is_none() {
            return;
        }
        let scope = self.chat_scope();
        if self
            .conversation
            .scope
            .as_ref()
            .is_some_and(|s| s.matches(&scope))
        {
            return;
        }
        self.conversation.stop_all();
        self.flush_chat(false, w, cx);
        if self.conversation.dirty {
            self.notice = Some("上个账号的聊天更改未能保存，原有记录已保留。");
        }
        self.conversation = Session {
            visible: self.conversation.visible,
            workers: self.conversation.workers,
            ..Session::default()
        };
        self.reset_chat_inputs(w, cx);
        if !self.conversation.visible {
            return;
        }
        self.conversation.scope = Some(scope);
        if let Some(id) = self.conversation.account_id() {
            self.conversation.models = Some(ChatModels::new(id));
            self.load_chat(false, w, cx);
        } else {
            match Workspace::new("offline-practice", now()) {
                Ok(workspace) => self.conversation.workspace = Some(workspace),
                Err(e) => self.conversation.notice = Some(e.to_string()),
            }
            self.sync_chat_inputs(w, cx);
        }
        cx.notify();
    }

    pub(super) fn conversation_active(
        &mut self,
        active: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.conversation.set_visible(active);
        if active {
            self.sync_conversation(w, cx);
            if self.conversation.writer.is_some() {
                self.refresh_chat_models(false, w, cx);
            }
        } else {
            self.flush_chat(false, w, cx);
        }
    }

    pub(super) fn conversation_close(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.conversation.transferring() {
            self.notice = Some("请等待聊天文件操作完成，或先取消文件选择。");
            cx.notify();
            return false;
        }
        self.conversation.stop_all();
        self.flush_chat(false, w, cx);
        if self.conversation.workers > 0 {
            self.notice = Some("正在保存聊天记录，请稍后再关闭。");
        } else if self.conversation.dirty && !self.conversation.discard_armed {
            self.conversation.discard_armed = true;
            self.notice = Some("聊天更改未保存，请返回聊天重试。再次关闭将放弃未保存的更改。");
        } else {
            return true;
        }
        cx.notify();
        false
    }

    pub(super) fn chat_action(&mut self, action: Action, w: &mut Window, cx: &mut Context<Self>) {
        if !self.conversation.visible {
            return;
        }
        if !self.chat_current(&self.conversation.stamp) {
            self.sync_conversation(w, cx);
            return;
        }
        if self.conversation.importing.is_some()
            && !matches!(action, Action::ConfirmImport | Action::CancelImport)
        {
            return;
        }
        if let Action::Draft(text) = &action
            && !self.conversation.invalid_draft
            && self
                .conversation
                .workspace()
                .is_some_and(|ws| ws.active().draft == *text)
        {
            return;
        }
        self.conversation.receipt = None;
        if self.conversation.transferring() {
            if matches!(action, Action::Import | Action::Export(_)) {
                return;
            }
            self.conversation.transfer = None;
            self.conversation.receipt = Some("对话已变化，文件操作已取消。".into());
        }
        self.conversation.notice = None;
        match self.apply_chat_action(action, w, cx) {
            Ok(Effect::None) => {}
            Ok(Effect::Debounce) => self.schedule_chat_save(w, cx),
            Ok(effect) => {
                if matches!(effect, Effect::Switch) {
                    self.conversation.settle_model();
                }
                if matches!(effect, Effect::Sync | Effect::Switch) {
                    self.sync_chat_inputs(w, cx);
                }
                self.save_chat(w, cx);
            }
            Err(error) => self.conversation.notice = Some(error),
        }
        cx.notify();
    }

    fn apply_chat_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Effect, String> {
        use Action::*;
        if matches!(action, RetrySave | ReadPrevious | Reload) {
            if matches!(action, ReadPrevious) && self.conversation.can_read_previous() {
                self.load_chat(true, w, cx);
            } else if matches!(action, Reload) && self.conversation.can_reload() {
                self.load_chat(false, w, cx);
            } else if matches!(action, RetrySave) && self.conversation.can_retry() {
                if self.conversation.writer.is_some() {
                    self.flush_chat(true, w, cx);
                } else {
                    self.load_chat(false, w, cx);
                }
            }
            return Ok(Effect::None);
        }
        if !matches!(action, Select(_)) || self.conversation.workspace().is_none() {
            self.conversation.editable()?;
        }
        if self.conversation.invalid_draft && !matches!(action, Draft(_) | CancelDelete | Stop) {
            return Err("当前草稿太长，尚未保存。请先缩短文字。".into());
        }
        match action {
            Send | Retry => {
                let retry = matches!(action, Retry);
                self.begin_chat_reply(retry, w, cx)?;
                Ok(if retry { Effect::Save } else { Effect::Sync })
            }
            Stop => {
                self.conversation.stop()?;
                Ok(Effect::Save)
            }
            Attach => self.pick_chat_files(w, cx),
            Import => self.import_chat(w, cx),
            ConfirmImport => self.conversation.confirm_import(),
            CancelImport => {
                self.conversation.importing = None;
                Ok(Effect::None)
            }
            Export(id) => self.export_chat(id, w, cx),
            SetModel(name) => {
                self.conversation.choose_model(&name)?;
                Ok(Effect::Save)
            }
            RefreshModels => {
                self.refresh_chat_models(true, w, cx);
                Ok(Effect::None)
            }
            action => self.conversation.edit(action).map_err(|e| e.to_string()),
        }
    }
}
