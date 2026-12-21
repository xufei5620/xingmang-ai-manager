//! Preview only the JSON file returned by the native picker. Imported
//! documents never supply file paths, permissions or a billing identity.
use super::*;
use gpui::PathPromptOptions;
use std::{
    ops::Deref,
    path::{Path, PathBuf},
};
use xingmang_storage::storyboard::{
    ImportPreview as Snapshot, ImportReport, MAX_TOTAL_BYTES, TransferFile,
};
use zeroize::Zeroizing;

#[cfg(test)]
#[path = "import_tests.rs"]
mod tests;

const PICK: &str = "请选择一份星芒导出的 JSON 迁移包或旧版分镜草稿。";
const CHANGED: &str = "导入预览已失效，请重新选择并核对工程。";

pub(super) struct ImportPreview {
    pub(super) token: Arc<()>,
    pub(super) source: String,
    pub(super) account_label: String,
    pub(super) copies: usize,
    pub(super) unchanged: usize,
    owner: Weak<Stores>,
    stamp: Weak<()>,
    snapshot: Snapshot,
}

impl Deref for ImportPreview {
    type Target = Snapshot;
    fn deref(&self) -> &Self::Target {
        &self.snapshot
    }
}

impl ImportPreview {
    fn new(snapshot: Snapshot, stores: &Arc<Stores>, stamp: &Arc<()>) -> Self {
        let (source, account_label) = if stores.practice() {
            ("本机合成的示例分镜", "离线练习 · 临时工程库".to_owned())
        } else {
            let kind = if snapshot.is_legacy() {
                "选中的旧版分镜草稿"
            } else {
                "选中的视频工程文件"
            };
            (
                kind,
                format!("当前星芒账号 · ID {}", stores.chat.account().user_id()),
            )
        };
        Self {
            token: Arc::new(()),
            source: source.into(),
            account_label,
            copies: snapshot.forked,
            unchanged: snapshot.duplicates,
            owner: Arc::downgrade(stores),
            stamp: Arc::downgrade(stamp),
            snapshot,
        }
    }

    pub(super) fn can_confirm(&self) -> bool {
        self.added > 0
            && self.stamp.strong_count() != 0
            && self.owner.upgrade().is_some_and(|owner| owner.current())
    }
}

fn selected_file(path: &Path) -> Outcome<Zeroizing<Vec<u8>>> {
    if !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        return Err(PICK.into());
    }
    xingmang_storage::read_limited(path, MAX_TOTAL_BYTES)
        .map(Zeroizing::new)
        .map_err(|e| {
            match e {
                xingmang_storage::StorageError::TooLarge(_) => {
                    "视频迁移文件超过 64 MB，请选择较小的文件。"
                }
                _ => "无法安全读取文件，请检查所选文件的位置、类型和访问权限。",
            }
            .to_owned()
        })
}

fn sample_item(id: &str, idea: &str) -> Item {
    let mut p = Project::default();
    p.settings.idea = idea.into();
    p.add_shot("sample-first");
    p.edit_shot("sample-first", "镜头缓慢向前，清晨的阳光照亮木船。", "清晨");
    Item::new(id, p)
}

fn sample_files(current: Option<&Item>) -> Outcome<Vec<TransferFile>> {
    let mut files = Vec::new();
    if let Some(item) = current.filter(|item| item.is_saved()) {
        files.push(item.transfer()?);
        let mut change = sample_item(&item.id, "另一台电脑上的版本，晨光洒向渔港");
        if change.project == item.project {
            change.project.settings.idea = "另一台电脑上的版本，小船驶向河口".into();
        }
        files.push(change.transfer()?);
    }
    files.push(sample_item("preview-ferry", "渡口的一天").transfer()?);
    Ok(files)
}

enum Input {
    Practice(Option<Box<Item>>),
    Chosen(PathBuf),
}

impl Stores {
    fn preview(&self, input: Input, choice: &Weak<()>) -> Outcome<Snapshot> {
        let valid = || self.current() && choice.strong_count() > 0;
        if !valid() {
            return Err(STALE.into());
        }
        let result = match input {
            Input::Practice(item) if self.practice() => self
                .projects
                .preview_import(&sample_files(item.as_deref())?)?,
            Input::Chosen(path) if !self.practice() => {
                let bytes = selected_file(&path)?;
                if !valid() {
                    return Err(STALE.into());
                }
                self.projects.preview_document(&bytes)?
            }
            _ => return Err(STALE.into()),
        };
        if !valid() {
            return Err(STALE.into());
        }
        Ok(result)
    }
}

impl Session {
    fn import_ready(&self) -> bool {
        self.item.is_some()
            && self.job.is_none()
            && self.picker.is_none()
            && self.after_save.is_none()
            && !self.writing
            && !self.dirty()
            && !self.save_failed
            && self.flights.is_empty()
            && self.pending_checks.is_empty()
            && self.unsaved_batches.is_empty()
            && self.stores().is_ok()
    }

    pub(super) fn can_import(&self) -> bool {
        self.import_choice.is_none() && self.import_preview.is_none() && self.import_ready()
    }

    pub(super) fn cancel_import(&mut self) {
        self.import_choice = None;
        self.import_preview = None;
    }

    fn take_import(&mut self, token: &Arc<()>) -> Outcome<ImportPreview> {
        let stores = self.stores()?;
        let Some(preview) = self.import_preview.as_ref() else {
            return Err(CHANGED.into());
        };
        if !Arc::ptr_eq(&preview.token, token)
            || !preview.can_confirm()
            || !self.import_ready()
            || !preview.stamp.ptr_eq(&Arc::downgrade(&self.stamp))
            || !preview.owner.ptr_eq(&Arc::downgrade(&stores))
        {
            return Err(CHANGED.into());
        }
        self.import_preview.take().ok_or_else(|| CHANGED.into())
    }

    fn imported(
        &mut self,
        result: Result<ImportReport, &'static str>,
        list: Result<Vec<Item>, &'static str>,
    ) {
        // A partial disk failure must never trigger an automatic retry. Refresh
        // the list even on an error, without replacing the current editor.
        let refreshed = list.is_ok();
        if let Ok(projects) = list {
            self.projects = projects;
        }
        match result {
            Ok(report) => {
                let mut text = format!("已导入 {} 个工程，本机原有工程均已保留。", report.added);
                if report.skipped != 0 {
                    text.push_str(&format!("容量不足，跳过 {} 个工程。", report.skipped));
                }
                if !refreshed {
                    text.push_str("列表未能刷新，请重新读取工程。");
                }
                self.notice = None;
                self.receipt = Some(text);
            }
            Err(reason) => {
                let check = if refreshed {
                    "已重新读取工程列表，请核对后再预览。"
                } else {
                    "请刷新工程列表并核对已导入的内容。"
                };
                self.fail(format!("{reason} {check}"));
            }
        }
    }
}

impl Desk {
    fn current_story_import(&self, stamp: &Arc<()>, choice: &Weak<()>) -> bool {
        self.storyboard.visible
            && self.story_current(stamp)
            && self
                .storyboard
                .import_choice
                .as_ref()
                .is_some_and(|op| choice.ptr_eq(&Arc::downgrade(op)))
    }

    pub(super) fn import_story(&mut self, w: &mut Window, cx: &mut Context<Self>) -> Outcome<()> {
        let s = &mut self.storyboard;
        if !s.can_import() {
            return Err("请先保存工程，等待所有分镜任务完成后再导入。".into());
        }
        let stores = s.stores()?;
        let stamp = s.stamp.clone();
        let token = Arc::new(());
        let choice = Arc::downgrade(&token);
        s.import_choice = Some(token);
        let sample = if stores.practice() {
            s.saved
                .as_ref()
                .or_else(|| s.projects.first())
                .cloned()
                .map(Box::new)
        } else {
            None
        };
        let picker = (!stores.practice()).then(|| {
            cx.prompt_for_paths(PathPromptOptions {
                files: true,
                directories: false,
                multiple: false,
                prompt: Some("选择视频迁移包或旧版分镜草稿".into()),
            })
        });
        cx.spawn_in(w, async move |this, cx| {
            let input = match picker {
                None => Ok(Some(Input::Practice(sample))),
                Some(dialog) => match dialog.await {
                    Ok(Ok(Some(mut paths))) if paths.len() == 1 => {
                        Ok(Some(Input::Chosen(paths.remove(0))))
                    }
                    Ok(Ok(None)) => Ok(None),
                    _ => Err(PICK),
                },
            };
            let Ok(Some(input)) = this.update_in(cx, |d, _, c| {
                if !d.current_story_import(&stamp, &choice) {
                    return None;
                }
                match input {
                    Ok(Some(input)) => {
                        d.storyboard.workers += 1;
                        Some(input)
                    }
                    canceled => {
                        d.storyboard.cancel_import();
                        if let Err(error) = canceled {
                            d.storyboard.fail(error);
                        }
                        c.notify();
                        None
                    }
                }
            }) else {
                return;
            };
            let source = stores.clone();
            let selected = choice.clone();
            let result = cx
                .background_executor()
                .spawn(async move { source.preview(input, &selected) })
                .await;
            let _ = this.update_in(cx, |d, w, c| {
                d.storyboard.workers = d.storyboard.workers.saturating_sub(1);
                if !d.current_story_import(&stamp, &choice) {
                    return;
                }
                d.storyboard.import_choice = None;
                match result {
                    Ok(snapshot) => {
                        d.storyboard.import_preview =
                            Some(ImportPreview::new(snapshot, &stores, &stamp));
                        d.show_story_import(w, c);
                    }
                    Err(error) => d.storyboard.fail(error),
                }
                c.notify();
            });
        })
        .detach();
        Ok(())
    }

    pub(super) fn confirm_story_import(
        &mut self,
        token: Arc<()>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Outcome<()> {
        let s = &mut self.storyboard;
        let preview = match s.take_import(&token) {
            Ok(preview) => preview,
            Err(error) => {
                if s.import_preview
                    .as_ref()
                    .is_some_and(|p| Arc::ptr_eq(&p.token, &token))
                {
                    s.cancel_import();
                }
                return Err(error);
            }
        };
        let stores = s.stores()?;
        let stamp = s.stamp.clone();
        let operation = s.begin("正在导入视频工程", false);
        cx.spawn_in(w, async move |this, cx| {
            let (result, list) = cx
                .background_executor()
                .spawn(async move {
                    let result = stores.projects.commit_import(&preview.snapshot);
                    (result, stores.projects.list())
                })
                .await;
            let _ = this.update_in(cx, |d, _, c| {
                if !d.finish_story_work(&stamp, &operation) {
                    return;
                }
                d.storyboard.imported(result, list);
                c.notify();
            });
        })
        .detach();
        Ok(())
    }
}
