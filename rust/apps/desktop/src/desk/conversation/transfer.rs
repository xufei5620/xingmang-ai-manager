//! A transfer is initiated only by a confirmed command in the signed-in
//! workbench. The native picker supplies the path. The document never does.
use super::*;
use gpui::PathPromptOptions;
use std::path::{Path, PathBuf};
use xingmang_records::conversations::{
    ConversationExport, ImportReport, MAX_TRANSFER_BYTES, PendingImport,
};

/// Keep weak handles on the worker so it cannot prolong either the login or
/// the user's choice to apply the import / publish the text file.
struct Grant {
    login: Weak<()>,
    operation: Weak<()>,
}

impl Grant {
    fn current(&self) -> bool {
        self.login.strong_count() != 0 && self.operation.strong_count() != 0
    }
}

fn read_package(path: &Path) -> Result<Vec<u8>, String> {
    if !path
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("json"))
    {
        return Err("请选择旧版导出的 .json 迁移包。".into());
    }
    xingmang_storage::read_limited(path, MAX_TRANSFER_BYTES).map_err(|e| {
        match e {
            xingmang_storage::StorageError::TooLarge(_) => "迁移包超过 64 MB，请选择更小的文件。",
            _ => "无法安全读取迁移包，请检查文件位置、类型与访问权限。",
        }
        .to_owned()
    })
}

fn save_text(mut path: PathBuf, text: &str, grant: &Grant) -> Result<(), String> {
    if path.extension().is_none() {
        path.set_extension("txt");
    }
    if !path
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("txt"))
    {
        return Err("请使用 .txt 文件名。".into());
    }
    if !grant.current() {
        return Err(ChatError::Stale.to_string());
    }
    xingmang_storage::create_text_checked(&path, text, || grant.current()).map_err(|e| {
        use xingmang_storage::StorageError::*;
        match e {
            AlreadyExists => "同名文件已存在，请换个文件名。".into(),
            Conflict => ChatError::Stale.to_string(),
            _ => "未能保存对话文本，请检查所选位置和磁盘空间。".into(),
        }
    })
}

fn receipt(report: ImportReport) -> String {
    let mut text = format!(
        "新增 {} 段对话，更新 {} 段，新增 {} 条常用语。",
        report.added, report.updated, report.phrases_added
    );
    if report.skipped + report.phrases_skipped != 0 {
        text.push_str(&format!(
            "容量不足，跳过 {} 段对话、{} 条常用语。",
            report.skipped, report.phrases_skipped
        ));
    }
    text
}

impl Session {
    pub(in crate::desk) fn transferring(&self) -> bool {
        self.transfer.is_some()
    }

    pub(in crate::desk) fn transfer_notice(&self) -> Option<&str> {
        self.receipt.as_deref()
    }

    pub(in crate::desk) fn import_preview(&self) -> Option<ImportReport> {
        self.workspace()?;
        self.importing.as_ref().map(PendingImport::report)
    }

    fn grant(&mut self) -> Result<Grant, String> {
        self.editable()?;
        let Some(Scope::Account(_, login)) = &self.scope else {
            return Err("离线练习不能读写聊天文件。".into());
        };
        if self.transfer.is_some()
            || self.importing.is_some()
            || self.pick.is_some()
            || self.confirmation.is_some()
        {
            return Err("请先完成当前操作。".into());
        }
        let token = Arc::new(());
        let grant = Grant {
            login: login.clone(),
            operation: Arc::downgrade(&token),
        };
        self.transfer = Some(token);
        Ok(grant)
    }

    pub(super) fn confirm_import(&mut self) -> Result<Effect, String> {
        self.editable()?;
        let pending = self
            .importing
            .take()
            .ok_or_else(|| ChatError::Stale.to_string())?;
        let workspace = self.workspace.as_mut().ok_or("聊天记录已关闭。")?;
        let report = workspace
            .apply_import(pending)
            .map_err(|error| error.to_string())?;
        self.receipt = Some(receipt(report));
        let changed = report.added + report.updated + report.phrases_added != 0;
        if changed {
            // A new suffix can change a turn originally loaded from an old
            // transfer. Never retry a message using that file's settings.
            self.turns.retain(|id, turn| {
                workspace
                    .find(*id)
                    .and_then(|c| c.messages.last())
                    .is_some_and(|m| m.id == turn.id)
            });
            self.settle_model();
            Ok(Effect::Sync)
        } else {
            Ok(Effect::None)
        }
    }
}

impl Desk {
    fn owns_transfer(&self, grant: &Grant) -> bool {
        grant.current() && self.conversation.visible && self.chat_current(&self.conversation.stamp)
    }

    pub(super) fn import_chat(
        &mut self,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Effect, String> {
        let workspace = self.conversation.workspace().ok_or("聊天记录未载入。")?;
        if workspace.busy_count() != 0 {
            return Err("请等所有对话回复结束后再导入。".into());
        }
        let prepare = workspace.import_transfer_job();
        let grant = self.conversation.grant()?;
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some("选择旧版聊天迁移包".into()),
        });
        cx.spawn_in(w, async move |this, cx| {
            let paths = picker.await;
            if !matches!(
                this.update_in(cx, |desk, _, _| desk.owns_transfer(&grant)),
                Ok(true)
            ) {
                return;
            }
            let result = match paths {
                Ok(Ok(Some(paths))) if paths.len() == 1 => {
                    cx.background_executor()
                        .spawn(async move {
                            let bytes = read_package(&paths[0])?;
                            prepare(&bytes).map(Some).map_err(|e| e.to_string())
                        })
                        .await
                }
                Ok(Ok(None)) => Ok(None),
                _ => Err("请只选择一份旧版聊天迁移包。".to_owned()),
            };
            let _ = this.update_in(cx, |desk, _, c| {
                if !desk.owns_transfer(&grant) {
                    return;
                }
                desk.conversation.transfer = None;
                match result {
                    Ok(candidate) => desk.conversation.importing = candidate,
                    Err(error) => desk.conversation.notice = Some(error),
                }
                c.notify();
            });
        })
        .detach();
        Ok(Effect::None)
    }

    pub(super) fn export_chat(
        &mut self,
        id: u64,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Effect, String> {
        let workspace = self.conversation.workspace().ok_or("聊天记录未载入。")?;
        if workspace.active().id != id {
            return Err(ChatError::Stale.to_string());
        }
        let prepare = workspace.conversation_export_job(id);
        let grant = self.conversation.grant()?;
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { (prepare(), dirs::home_dir().unwrap_or_default()) })
                .await;
            let _ = this.update_in(cx, |desk, w, c| {
                if !desk.owns_transfer(&grant) {
                    return;
                }
                match result {
                    (Ok(output), dir) => desk.choose_chat_export(dir, output, grant, w, c),
                    (Err(error), _) => {
                        desk.conversation.transfer = None;
                        desk.conversation.notice = Some(error.to_string());
                        c.notify();
                    }
                }
            });
        })
        .detach();
        Ok(Effect::None)
    }

    fn choose_chat_export(
        &mut self,
        dir: PathBuf,
        output: ConversationExport,
        grant: Grant,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let picker = cx.prompt_for_new_path(&dir, Some(&output.file_name));
        cx.spawn_in(w, async move |this, cx| {
            let path = picker.await;
            if !matches!(
                this.update_in(cx, |desk, _, _| desk.owns_transfer(&grant)),
                Ok(true)
            ) {
                return;
            }
            let (result, grant) = match path {
                Ok(Ok(Some(path))) => {
                    cx.background_executor()
                        .spawn(async move {
                            let saved = save_text(path, &output.text, &grant);
                            (saved.map(|_| true), grant)
                        })
                        .await
                }
                Ok(Ok(None)) => (Ok(false), grant),
                _ => (Err("无法打开保存窗口，请重试。".to_owned()), grant),
            };
            let _ = this.update_in(cx, |desk, _, c| {
                if !desk.owns_transfer(&grant) {
                    return;
                }
                desk.conversation.transfer = None;
                match result {
                    Ok(true) => desk.conversation.receipt = Some("对话文本已保存。".into()),
                    Ok(false) => {}
                    Err(error) => desk.conversation.notice = Some(error),
                }
                c.notify();
            });
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn session(marker: &Arc<()>) -> Session {
        Session {
            scope: Some(Scope::Account(
                AccountId::new(Realm::Xingmang, 7).unwrap(),
                Arc::downgrade(marker),
            )),
            workspace: Some(Workspace::new("xm-account:7", 1).unwrap()),
            visible: true,
            ..Default::default()
        }
    }

    fn package() -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "format":"xingmang-data-transfer", "version":1, "settings":{},
            "phrases":["练习"],
            "conversations":[{
                "id":"synthetic", "title":"测试标题", "draft":"未发送的草稿",
                "messages":[
                    {"id":"a", "role":"user", "content":"问题", "files":[{"name":"示例.txt","text":"附件内容"}]},
                    {"id":"b", "role":"assistant", "content":"回复", "status":"complete", "reasoning":"思考内容"}
                ]
            }]
        })).unwrap()
    }

    #[test]
    fn transfer_previews_are_inert_and_late_results_cannot_replace_new_edits() {
        let marker = Arc::new(());
        let mut s = session(&marker);
        let path = tempfile::tempdir().unwrap();
        let json = path.path().join("旧版.json");
        fs::write(&json, package()).unwrap();
        let bytes = read_package(&json).unwrap();
        assert!(read_package(&json.with_extension("txt")).is_err());
        s.importing = Some(s.workspace().unwrap().import_transfer_job()(&bytes).unwrap());
        assert_eq!(s.import_preview().unwrap().added, 1);
        assert!(s.workspace().unwrap().conversations().is_empty());
        s.edit(Action::Draft("保留新草稿".into())).unwrap();
        assert!(s.confirm_import().is_err());
        assert_eq!(s.workspace().unwrap().active().draft, "保留新草稿");
        assert!(s.workspace().unwrap().conversations().is_empty());
        s.importing = Some(s.workspace().unwrap().import_transfer_job()(&bytes).unwrap());
        s.set_visible(false);
        assert!(s.import_preview().is_none());
        s.set_visible(true);
        assert!(s.confirm_import().is_err());
        assert!(s.workspace().unwrap().conversations().is_empty());
    }

    #[test]
    fn confirmed_import_is_idempotent_and_export_is_plain_text_without_private_extras() {
        let marker = Arc::new(());
        let mut s = session(&marker);
        s.importing = Some(s.workspace().unwrap().import_transfer_job()(&package()).unwrap());
        assert!(matches!(s.confirm_import(), Ok(Effect::Sync)));
        s.importing = Some(s.workspace().unwrap().import_transfer_job()(&package()).unwrap());
        assert!(matches!(s.confirm_import(), Ok(Effect::None)));
        let workspace = s.workspace().unwrap();
        assert_eq!(workspace.conversations().len(), 1);
        assert_eq!(workspace.phrases(), &["练习"]);
        let output = workspace.conversation_export_job(workspace.conversations()[0].id)().unwrap();
        assert!(output.text.contains("测试标题") && output.text.contains("示例.txt"));
        for hidden in ["未发送的草稿", "附件内容", "思考内容"] {
            assert!(!output.text.contains(hidden));
        }
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("记录");
        let token = s.grant().unwrap();
        save_text(file.clone(), &output.text, &token).unwrap();
        assert!(save_text(file.clone(), "不覆盖", &token).is_err());
        assert_eq!(
            fs::read_to_string(file.with_extension("txt")).unwrap(),
            output.text
        );
        s.set_visible(false);
        assert!(save_text(file.with_extension("TXT"), "过期", &token).is_err());
    }

    #[test]
    fn offline_or_revoked_sessions_cannot_publish_any_export() {
        assert!(super::super::tests::practice().grant().is_err());
        let marker = Arc::new(());
        let mut s = session(&marker);
        let grant = s.grant().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("过期.txt");
        drop(marker);
        assert!(save_text(file.clone(), "过期", &grant).is_err());
        assert!(!file.exists());
    }
}
