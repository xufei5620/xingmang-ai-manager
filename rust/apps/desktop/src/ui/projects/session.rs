//! A session grants access to account records only. A user-picked folder never
//! supplies the account root. No session token or service client enters Studio.
use super::*;
use std::{
    path::PathBuf,
    sync::{Arc, Weak},
};
use xingmang_account_core::AccountId;
use xingmang_storage::project_center::{ProjectCenter, ProjectError, ProjectList, ProjectSummary};

pub(crate) type CanvasSession = (AccountId, Weak<()>);

#[derive(Default, Clone, Copy, Eq, PartialEq)]
pub(super) enum Section {
    #[default]
    Folder,
    Active,
    Archived,
}

pub(crate) struct ProjectHub {
    session: Option<CanvasSession>,
    // A local Save As dialog can finish after sign-out. Its callback may
    // change the document's source, but cannot unlock the former owner's view.
    retained_owner: Option<AccountId>,
    center: Option<ProjectCenter>,
    // Only one writer or reader at a time. Both the storage worker and its
    // callback must still own the exact same request after an account change.
    request: Option<Arc<()>>,
    pub(super) pending_open: Option<ProjectSummary>,
    pub(in crate::ui) trap: FocusHandle,
    pub(super) section: Section,
    pub(super) list: Option<ProjectList>,
    pub(super) notice: Option<String>,
    pub(super) form: Option<dialog::Form>,
}

impl ProjectHub {
    pub(crate) fn new(cx: &App) -> Self {
        Self {
            session: None,
            retained_owner: None,
            center: None,
            request: None,
            pending_open: None,
            trap: cx.focus_handle().tab_stop(false),
            section: Section::Folder,
            list: None,
            notice: None,
            form: None,
        }
    }

    pub(crate) fn has_session(&self, session: Option<&CanvasSession>) -> bool {
        match (&self.session, session) {
            (Some((a, stamp)), Some((b, other))) => a == b && stamp.ptr_eq(other),
            (None, None) => true,
            _ => false,
        }
    }

    pub(super) fn owner(&self) -> Option<AccountId> {
        self.session
            .as_ref()
            .and_then(|(id, stamp)| (stamp.strong_count() != 0).then_some(*id))
    }

    pub(crate) fn signed_in(&self) -> bool {
        self.owner().is_some()
    }

    pub(crate) fn busy(&self) -> bool {
        self.request.is_some()
    }

    pub(crate) fn has_dialog(&self) -> bool {
        self.form.is_some()
    }

    pub(crate) fn composing(&self, cx: &App) -> bool {
        self.form.as_ref().is_some_and(|form| form.composing(cx))
    }

    pub(super) fn entries(&self) -> &[ProjectSummary] {
        match (&self.list, self.section) {
            (Some(list), Section::Active) => &list.active,
            (Some(list), Section::Archived) => &list.archived,
            _ => &[],
        }
    }

    pub(super) fn start(&mut self) -> Result<(ProjectCenter, Weak<()>), ProjectError> {
        if self.busy() {
            return Err(ProjectError::Busy);
        }
        self.owner().ok_or(ProjectError::Stale)?;
        let center = self.center.as_ref().ok_or(ProjectError::Storage)?;
        let request = Arc::new(());
        let ticket = Arc::downgrade(&request);
        let active = ticket.clone();
        let worker = center.for_selection(move || active.strong_count() != 0);
        self.request = Some(request);
        Ok((worker, ticket))
    }

    pub(super) fn finish(&mut self, ticket: &Weak<()>) -> bool {
        if !self.signed_in()
            || !self
                .request
                .as_ref()
                .is_some_and(|id| Arc::downgrade(id).ptr_eq(ticket))
        {
            return false;
        }
        self.request = None;
        true
    }
}

impl Studio {
    pub(crate) fn bind_project_session(
        &mut self,
        session: Option<CanvasSession>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Never point exercise builds, test harnesses or sample accounts at an
        // installed user's storage. Their only way in is an explicit fixture.
        #[cfg(all(feature = "online-account", not(any(test, feature = "ui-tests"))))]
        let root = session.as_ref().and_then(|_| dirs::data_local_dir());
        #[cfg(not(all(feature = "online-account", not(any(test, feature = "ui-tests")))))]
        let root = None;
        self.bind_project_root(session, root, w, cx);
    }

    pub(crate) fn bind_project_root(
        &mut self,
        session: Option<CanvasSession>,
        root: Option<PathBuf>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.project_hub.has_session(session.as_ref()) {
            return;
        }
        let was_locked = self.project_locked();
        let previous = &self.project_hub;
        let interrupt = previous.busy()
            || previous.has_dialog()
            || matches!(self.files.dialog, Dialog::Confirm(Intent::Account))
            || (matches!(self.files.dialog, Dialog::Projects { .. })
                && previous.section != Section::Folder);
        let mut hub = ProjectHub::new(cx);
        if let (Some((owner, stamp)), Some(root)) = (&session, root.filter(|r| r.is_absolute())) {
            let stamp = stamp.clone();
            hub.center = Some(ProjectCenter::new(&root, *owner, move || {
                stamp.strong_count() != 0
            }));
        }
        hub.session = session;
        hub.retained_owner = self
            .protected_project_owner()
            .filter(|id| Some(*id) != hub.owner());
        self.project_hub = hub;
        if interrupt {
            self.files.dialog = Dialog::None;
            self.status = "登录状态已变化，请重新打开项目核对。".into();
        }
        if self.project_locked() {
            self.cancel_gesture();
            self.space_pan = false;
            if self.live.is_some() {
                self.stop_test(false, w, cx);
            }
        } else if was_locked {
            // A fresh login cannot reuse the old record version. The editor
            // keeps the exact in-memory board and draft until an explicit save.
            self.status = "已恢复本次编辑。请另存为本地文件，或重新打开账号项目。".into();
        }
        if interrupt || was_locked || self.project_locked() {
            w.focus(&self.focus, cx);
        }
        cx.notify();
    }

    fn protected_project_owner(&self) -> Option<AccountId> {
        self.project_hub.retained_owner.or_else(|| {
            self.work_project()
                .account
                .as_ref()
                .map(|(owner, _)| *owner)
        })
    }

    pub(crate) fn project_locked(&self) -> bool {
        self.protected_project_owner()
            .is_some_and(|owner| self.project_hub.owner() != Some(owner))
    }

    pub(in crate::ui) fn locked_project_screen(&self, cx: &Context<Self>) -> Div {
        let hint = if self.project_close_guard(cx) == Some(true) {
            "请在工作台登录原账号，或关闭此窗口后打开其他项目。"
        } else {
            "请在工作台登录原账号，继续处理这张画布。未保存的更改仍在本窗口中。"
        };
        stack()
            .size_full()
            .items_center()
            .justify_center()
            .track_focus(&self.focus)
            .gap(px(14.))
            .bg(rgb(NIGHT))
            .text_color(rgb(TEXT))
            .font_family(FONT)
            .child(glyph(I::Layers, 28.).text_color(rgb(GOLD)))
            .child("画布已锁定")
            .child(small(hint))
            .child(
                control(
                    "project-return-desk",
                    "返回工作台",
                    |_, _, c| crate::windows::show_desk(c),
                    cx,
                )
                .px(px(16.))
                .h(px(36.))
                .rounded(px(8.))
                .bg(rgb(GOLD))
                .text_color(rgb(0x251e11))
                .child("返回工作台"),
            )
    }
}
