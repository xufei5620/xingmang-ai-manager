use super::*;
use xingmang_account_core::{
    Failure,
    chat_models::{Mode, Refresh, Section, Selection},
};
use xingmang_account_service::chat::Chat;

impl Session {
    pub(in super::super) fn model_menu(&self) -> Vec<Section<'_>> {
        self.models
            .as_ref()
            .map(|m| m.catalog(Mode::Text).menu())
            .unwrap_or_default()
    }

    pub(in super::super) fn models_busy(&self) -> bool {
        self.models.as_ref().is_some_and(|m| m.progress().busy())
    }

    pub(in super::super) fn model_hint(&self) -> Option<&'static str> {
        if self.previous {
            return None;
        }
        let models = self.models.as_ref()?;
        let progress = models.progress();
        if let Some(hint) = progress.hint() {
            Some(hint)
        } else if progress.busy() {
            Some("正在读取可用模型")
        } else if progress.groups_loaded
            && self
                .workspace()
                .is_some_and(|ws| ws.active().model.is_empty())
            && self.model_menu().is_empty()
        {
            Some("当前账号没有可用的聊天模型，请刷新后重试。")
        } else {
            self.check_model().err()
        }
    }

    fn selection(&self) -> Option<Selection> {
        let account = self.account_id()?;
        let chat = self.workspace()?.active();
        if chat.group.is_empty() && chat.model.is_empty() {
            Some(Selection::new(account, Mode::Text))
        } else {
            Selection::restore(account, Mode::Text, &chat.group, &chat.model).ok()
        }
    }

    pub(super) fn check_model(&self) -> Result<(), &'static str> {
        if self.offline() {
            return Ok(());
        }
        let selected = self.selection().ok_or("请选择可用的聊天模型。")?;
        let models = self.models.as_ref().ok_or("请刷新可用模型。")?;
        if models.progress().reading_groups {
            return Err("模型准备中，请稍后发送。");
        }
        let target = models.target(&selected).map_err(|e| e.message())?;
        let chat = self.workspace().ok_or("聊天记录已关闭。")?.active();
        if target.model != chat.model || target.group != chat.group {
            return Err("当前模型或分组已变化，请重新选择。");
        }
        Ok(())
    }

    pub(super) fn choose_model(&mut self, name: &str) -> Result<(), String> {
        if self.models_busy() {
            return Err("模型列表还在更新，请稍后选择。".into());
        }
        let account = self.account_id().ok_or("当前账号无法选择模型。")?;
        let mut selected = self
            .selection()
            .unwrap_or_else(|| Selection::new(account, Mode::Text));
        let models = self.models.as_ref().ok_or("请刷新可用模型。")?;
        if !models.catalog(Mode::Text).select(&mut selected, name) {
            return Err("所选模型已不可用，请刷新后重试。".into());
        }
        let target = models.target(&selected).map_err(|e| e.message())?;
        let workspace = self.workspace.as_mut().ok_or("聊天记录已关闭。")?;
        if workspace.active().is_busy() {
            return Err(ChatError::Busy.to_string());
        }
        if workspace.active().group != target.group || workspace.active().model != target.model {
            workspace
                .set_model(target.group, target.model)
                .map_err(|e| e.to_string())?;
            self.turns.remove(&workspace.active().id);
        }
        Ok(())
    }

    /// Never infer a billing group from a widget, or publish a default while
    /// there are earlier groups still to come. Reconcile the current selection
    /// at completion time so that other chats keep their independent settings.
    pub(super) fn settle_model(&mut self) -> bool {
        if self.previous || self.models_busy() {
            return false;
        }
        let Some(mut selected) = self.selection() else {
            return false;
        };
        let (Some(models), Some(workspace)) = (&self.models, &mut self.workspace) else {
            return false;
        };
        let chat = workspace.active();
        let change = models
            .catalog(Mode::Text)
            .settle(&mut selected, chat.is_busy());
        if chat.is_busy() || (chat.group == selected.group() && chat.model == selected.model()) {
            return false;
        }
        if models.target(&selected).is_err() {
            return false;
        }
        if let Err(error) = workspace.set_model(selected.group(), selected.model()) {
            self.notice = Some(error.to_string());
            return false;
        }
        self.turns.remove(&workspace.active().id);
        if let Some(change) = change {
            self.notice = Some(change.message());
        }
        true
    }
}

impl Desk {
    pub(super) fn chat_client(&mut self) -> Option<Chat> {
        let account = self.conversation.account_id()?;
        let service = &mut self.conversation.service;
        if service.as_ref().is_none_or(|s| !s.current()) {
            *service = self
                .account
                .chat_service()
                .filter(|s| s.account() == account && s.current());
        }
        service.clone()
    }

    pub(super) fn refresh_chat_models(
        &mut self,
        manual: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(models) = &mut self.conversation.models else {
            return;
        };
        let refresh = if manual {
            Refresh::Manual
        } else {
            Refresh::Background
        };
        let Some(request) = models.begin_refresh(refresh) else {
            return;
        };
        let Some(client) = self.chat_client() else {
            if let Some(models) = &mut self.conversation.models {
                models.complete_groups(request, Err(Failure::SessionLost));
            }
            return;
        };
        let stamp = self.conversation.stamp.clone();
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { client.groups() })
                .await;
            let _ = this.update_in(cx, |desk, w, c| {
                if !desk.chat_current(&stamp) {
                    return;
                }
                if let Some(models) = &mut desk.conversation.models {
                    models.complete_groups(request, result);
                    desk.read_chat_models(w, c);
                }
            });
        })
        .detach();
    }

    fn read_chat_models(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(models) = &mut self.conversation.models else {
            return;
        };
        let requests = models.take_requests();
        for request in requests {
            let client = self.chat_client();
            let group = request.group().to_owned();
            let stamp = self.conversation.stamp.clone();
            cx.spawn_in(w, async move |this, cx| {
                let result = cx
                    .background_executor()
                    .spawn(async move {
                        let client = client.ok_or(Failure::SessionLost)?;
                        client.models(&group)
                    })
                    .await;
                let _ = this.update_in(cx, |desk, w, c| {
                    if !desk.chat_current(&stamp) {
                        return;
                    }
                    if let Some(models) = &mut desk.conversation.models {
                        models.complete_models(&request, result.map(|ids| (request.group(), ids)));
                        desk.read_chat_models(w, c);
                    }
                });
            })
            .detach();
        }
        if self.conversation.settle_model() {
            self.save_chat(w, cx);
        }
        cx.notify();
    }
}
