//! All account I/O, including validation of a delete request, runs on a
//! background worker. Callbacks never resolve a project by its list position.
use super::{dialog::Action, session::Section, *};
use crate::project::{Loaded, Project};
use xingmang_storage::project_center::{
    OpenProject, ProjectCenter, ProjectError, ProjectSummary, Result as StorageResult, Snapshot,
};

enum Completion {
    Created(ProjectSummary),
    Updated(ProjectSummary),
    Deleted,
}

// Capture the visible document version as well as the account request. Undo
// and redo can move the content id backwards; identity is checked separately.
fn still_editing(s: &Studio, original: &ProjectSummary, content: u64) -> bool {
    s.work_project()
        .account
        .as_ref()
        .is_some_and(|(_, current)| current.same_version(original))
        && s.project_board().is_some_and(|b| b.content_id() == content)
}

impl Studio {
    pub(crate) fn project_close_guard(&self, cx: &App) -> Option<bool> {
        if self.project_hub.busy() || self.project_hub.has_dialog() {
            return Some(false);
        }
        self.project_locked().then(|| {
            !matches!(self.files.dialog, Dialog::Busy(_))
                && self.dirty_count() == 0
                && !self.draft_changed(cx)
                && !self.composing(cx)
        })
    }

    pub(crate) fn allow_project_command(
        &mut self,
        cmd: FileCmd,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.project_locked() || self.project_hub.busy() {
            return false;
        }
        if self.project_hub.has_dialog() {
            if cmd == FileCmd::Back {
                self.cancel_project_dialog(w, cx);
            }
            return false;
        }
        if cmd == FileCmd::Back {
            self.project_hub.pending_open = None;
        }
        if matches!(self.files.dialog, Dialog::Projects { .. }) {
            if self.project_hub.section != Section::Folder
                && matches!(
                    cmd,
                    FileCmd::ChooseFolder
                        | FileCmd::RefreshFolder
                        | FileCmd::Replace(Intent::Project(_))
                )
            {
                return false;
            }
            if cmd == FileCmd::Back {
                self.project_hub.list = None;
                self.project_hub.section = Section::Folder;
            }
        }
        true
    }

    fn account_task<T: Send + 'static>(
        &mut self,
        w: &mut Window,
        cx: &mut Context<Self>,
        work: impl FnOnce(ProjectCenter) -> StorageResult<T> + Send + 'static,
        apply: impl FnOnce(&mut Self, StorageResult<T>, &mut Window, &mut Context<Self>) + 'static,
    ) {
        if self.project_hub.busy() || self.project_locked() {
            return;
        }
        let (center, ticket) = match self.project_hub.start() {
            Ok(request) => request,
            Err(e) => {
                apply(self, Err(e), w, cx);
                return;
            }
        };
        cx.notify();
        cx.spawn_in(w, async move |this, cx| {
            let reply = cx
                .background_executor()
                .spawn(async move { work(center) })
                .await;
            let _ = this.update_in(cx, |s, w, c| {
                if s.project_hub.finish(&ticket) {
                    apply(s, reply, w, c);
                    c.notify();
                }
            });
        })
        .detach();
    }

    pub(crate) fn open_account_projects(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.project_hub.section = Section::Active;
        self.files.dialog = Dialog::Projects { page: 0 };
        self.refresh_projects(None, w, cx);
    }

    pub(super) fn refresh_projects(
        &mut self,
        notice: Option<String>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.project_hub.list = None;
        self.project_hub.notice = None;
        w.focus(&self.project_hub.trap, cx);
        self.account_task(
            w,
            cx,
            |center| center.list(),
            move |s, result, _, _| match result {
                Ok(list) => {
                    s.project_hub.list = Some(list);
                    s.project_hub.notice = notice;
                }
                Err(e) => {
                    s.project_hub.notice =
                        Some(format!("{}列表未刷新。{e}", notice.unwrap_or_default()));
                }
            },
        );
    }

    pub(super) fn choose_account_project(
        &mut self,
        project: ProjectSummary,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.project_locked() || self.project_hub.busy() || project.archived_at.is_some() {
            return;
        }
        let showing = self
            .work_project()
            .account
            .as_ref()
            .is_some_and(|(_, current)| current.same_version(&project));
        self.project_hub.pending_open = Some(project);
        self.project_hub.list = None;
        self.project_hub.section = Section::Folder;
        self.files.dialog = Dialog::None;
        w.focus(&self.focus, cx);
        if showing {
            self.load_account_project(w, cx);
        } else {
            self.request_account_project(w, cx);
        }
        cx.notify();
    }

    pub(crate) fn load_account_project(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = self.project_hub.pending_open.take() else {
            self.status = "请重新选择项目。".into();
            return;
        };
        let Some(owner) = self.project_hub.owner() else {
            return;
        };
        let showing = self
            .work_project()
            .account
            .as_ref()
            .filter(|(_, p)| p.same_version(&target))
            .map(|(_, p)| p.clone());
        self.files.dialog = Dialog::Busy("正在打开画布项目…");
        self.account_task(
            w,
            cx,
            move |center| center.open(&target.id, showing.as_ref()),
            move |s, reply, w, cx| match reply {
                Ok(OpenProject::Focus) => {
                    s.files.dialog = Dialog::None;
                    s.switch(0, w, cx);
                    w.focus(&s.focus, cx);
                }
                Ok(OpenProject::Loaded { project, board }) => {
                    let project = Project::account(owner, project, board.content_id());
                    s.accept_loaded(
                        Ok(Loaded {
                            board: *board,
                            project,
                            notes: vec![],
                        }),
                        w,
                        cx,
                    );
                }
                Err(e) => s.accept_loaded(Err(e.to_string()), w, cx),
            },
        );
    }

    pub(crate) fn save_account_project(
        &mut self,
        after: Option<Intent>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some((owner, original)) = self.project().account.clone() else {
            return;
        };
        let snapshot = self.board.snapshot();
        let content = snapshot.content_id();
        let target = original.clone();
        self.files.dialog = Dialog::Busy("正在保存画布项目…");
        self.account_task(
            w,
            cx,
            move |center| {
                let latest = Snapshot::capture(&snapshot, None)?;
                center.save(&target, latest)
            },
            move |s, reply, w, cx| {
                let result = match reply {
                    Ok(saved) if s.board.scale == 0 && still_editing(s, &original, content) => {
                        Ok(Project::account(owner, saved, content))
                    }
                    Ok(_) => Err(ProjectError::OutcomeUnknown.to_string()),
                    Err(e) => Err(e.to_string()),
                };
                if result.is_err() {
                    s.project_hub.pending_open = None;
                }
                s.accept_saved(result, after, w, cx);
            },
        );
    }

    pub(super) fn prepare_project_delete(
        &mut self,
        project: ProjectSummary,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.account_task(
            w,
            cx,
            move |center| center.prepare_delete(&project),
            |s, result, w, cx| match result {
                Ok(request) => {
                    if let Some(form) = &mut s.project_hub.form {
                        form.delete = Some(request);
                        form.focus(false, w, cx);
                    }
                }
                Err(e) => s.project_action_failed(e, w, cx),
            },
        );
    }

    pub(super) fn submit_project(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.project_hub.busy() || self.project_locked() {
            return;
        }
        let Some(owner) = self.project_hub.owner() else {
            return;
        };
        let Some(form) = &self.project_hub.form else {
            return;
        };
        if form.composing(cx) || form.disabled(self, cx).is_some() {
            return;
        }
        let action = form.action;
        let target = form.project.clone();
        let name = form.name(cx).trim().to_string();
        let showing = target.as_ref().filter(|project| {
            self.work_project()
                .account
                .as_ref()
                .is_some_and(|(_, current)| current.same_version(project))
        });
        let editor = showing.and_then(|_| self.project_board());
        let content = editor.map(crate::board::Board::content_id);
        let snapshot = editor
            .filter(|b| self.work_project().dirty(b))
            .map(crate::board::Board::snapshot);
        let original = showing.cloned().zip(content);
        // Hide the form controls while writing, keeping keyboard traversal
        // inside this modal rather than returning to the list underneath.
        w.focus(&form.trap, cx);
        let delete = self.project_hub.form.as_mut().and_then(|f| f.delete.take());
        self.account_task(
            w,
            cx,
            move |center| {
                let latest = snapshot
                    .as_ref()
                    .map(|b| Snapshot::capture(b, None))
                    .transpose()?;
                if action == Action::Create {
                    let blank = Snapshot::capture(&crate::board::Board::blank(), None)?;
                    return center.create(&name, blank).map(Completion::Created);
                }
                let project = target.ok_or(ProjectError::Stale)?;
                match action {
                    Action::Rename => center
                        .rename(&project, &name, latest)
                        .map(Completion::Updated),
                    Action::Duplicate => center
                        .duplicate(&project, &name, latest)
                        .map(Completion::Created),
                    Action::Archive => center.archive(&project).map(Completion::Updated),
                    Action::Restore => center.restore(&project).map(Completion::Updated),
                    Action::Delete => center
                        .finish_delete(delete.ok_or(ProjectError::Stale)?, true)
                        .and_then(|yes| {
                            yes.then_some(Completion::Deleted)
                                .ok_or(ProjectError::Stale)
                        }),
                    Action::Create => unreachable!(),
                }
            },
            move |s, reply, w, cx| {
                match reply {
                    Err(e) => {
                        s.project_action_failed(e, w, cx);
                        return;
                    }
                    Ok(Completion::Created(project)) if action == Action::Create => {
                        s.project_hub.form = None;
                        s.choose_account_project(project, w, cx);
                        return;
                    }
                    Ok(Completion::Updated(project))
                        if matches!(action, Action::Rename | Action::Archive) =>
                    {
                        if let Some((prior, content)) = original {
                            if !still_editing(s, &prior, content) {
                                s.project_action_failed(ProjectError::OutcomeUnknown, w, cx);
                                return;
                            }
                            if action == Action::Archive {
                                s.close_archived_work(w, cx);
                            } else {
                                s.update_work_project(Project::account(owner, project, content));
                            }
                        }
                    }
                    Ok(Completion::Deleted | Completion::Created(_) | Completion::Updated(_)) => {}
                }
                s.project_hub.form = None;
                if matches!(action, Action::Duplicate | Action::Restore) {
                    s.project_hub.section = Section::Active;
                    s.files.dialog = Dialog::Projects { page: 0 };
                }
                s.refresh_projects(Some(action.success().into()), w, cx);
            },
        );
    }

    fn project_action_failed(
        &mut self,
        error: ProjectError,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(form) = &mut self.project_hub.form {
            form.failure = Some(error);
            form.focus(false, w, cx);
        }
        cx.notify();
    }
}
