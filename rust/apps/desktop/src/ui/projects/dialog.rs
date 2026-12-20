//! Account project forms. GPUI owns text entry, IME and tab traversal. A
//! separate input entity per opening also bounds undo history to one session.
use super::*;
use gpui_component::input::{self, InputEvent, InputState};
use xingmang_storage::project_center::{DeleteRequest, ProjectError, ProjectSummary};

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Action {
    Create,
    Rename,
    Duplicate,
    Archive,
    Restore,
    Delete,
}

impl Action {
    pub(super) fn title(self) -> &'static str {
        match self {
            Self::Create => "新建画布项目",
            Self::Rename => "重命名项目",
            Self::Duplicate => "复制项目",
            Self::Archive => "归档项目",
            Self::Restore => "恢复项目",
            Self::Delete => "永久删除项目",
        }
    }
    pub(super) fn id(self) -> &'static str {
        match self {
            Self::Create => "account-project-create",
            Self::Rename => "account-project-rename",
            Self::Duplicate => "account-project-duplicate",
            Self::Archive => "account-project-archive",
            Self::Restore => "account-project-restore",
            Self::Delete => "account-project-delete",
        }
    }
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Create => "新建",
            Self::Rename => "重命名",
            Self::Duplicate => "复制",
            Self::Archive => "归档",
            Self::Restore => "恢复",
            Self::Delete => "删除",
        }
    }
    pub(super) fn success(self) -> &'static str {
        match self {
            Self::Create => "已新建项目。",
            Self::Rename => "已重命名项目。",
            Self::Duplicate => "已创建独立副本。",
            Self::Archive => "已归档，可从「已归档」中恢复。",
            Self::Restore => "已恢复到最近项目。",
            Self::Delete => "已删除归档项目。",
        }
    }
    pub(super) fn icon(self) -> I {
        match self {
            Self::Create => I::Plus,
            Self::Rename => I::Pen,
            Self::Duplicate => I::Copy,
            Self::Archive => I::Boxes,
            Self::Restore => I::RotateCcw,
            Self::Delete => I::Trash,
        }
    }
    fn named(self) -> bool {
        matches!(self, Self::Create | Self::Rename | Self::Duplicate)
    }
    fn hint(self, edited: bool) -> &'static str {
        match self {
            Self::Create => "新建一张空白画布，项目保存在本机的当前账号下。",
            Self::Rename if edited => "将一并保存最新编辑。保存失败时，项目名称保持不变。",
            Self::Rename => "名称仅用于识别项目，不会更改本机文件名。",
            Self::Duplicate if edited => "副本会包含本次编辑，原项目仍需单独保存。",
            Self::Duplicate => "以新名称创建独立副本，原项目的内容保持不变。",
            Self::Archive => {
                "归档后不再显示在最近项目中。工作流和素材会保留，可在「已归档」中恢复。"
            }
            Self::Restore => "恢复后将重新显示在最近项目中，可以继续编辑。",
            Self::Delete => "将永久删除这条归档项目记录，无法撤销。本机目录中的文件不受影响。",
        }
    }
}

fn draft_name(action: Action, original: &str) -> String {
    match action {
        Action::Create => "未命名画布".into(),
        Action::Duplicate => {
            let suffix = " 副本";
            let mut left = 128 - suffix.encode_utf16().count();
            let mut name: String = original
                .chars()
                .take_while(|ch| {
                    if ch.len_utf16() > left {
                        return false;
                    }
                    left -= ch.len_utf16();
                    true
                })
                .collect();
            name.push_str(suffix);
            name
        }
        _ => original.into(),
    }
}

fn name_error(raw: &str, original: Option<&str>) -> Option<&'static str> {
    let trimmed = raw.trim();
    if raw.chars().any(char::is_control) {
        Some("名称不能包含换行或控制字符。")
    } else if trimmed.is_empty() {
        Some("请输入项目名称。")
    } else if trimmed.encode_utf16().count() > 128 {
        Some("名称过长，最多 128 个字符，部分符号占两位。")
    } else if Some(trimmed) == original {
        Some("请填写新的项目名称。")
    } else {
        None
    }
}

pub(super) struct Form {
    pub(super) action: Action,
    pub(super) project: Option<ProjectSummary>,
    pub(super) delete: Option<DeleteRequest>,
    pub(super) failure: Option<ProjectError>,
    input: Option<Entity<InputState>>,
    _subscription: Option<Subscription>,
    pub(super) trap: FocusHandle,
    cancel: FocusHandle,
    confirm: FocusHandle,
    opener: FocusHandle,
}

impl Form {
    pub(super) fn name(&self, cx: &App) -> SharedString {
        self.input
            .as_ref()
            .map(|field| field.read(cx).value())
            .unwrap_or_default()
    }
    pub(super) fn composing(&self, cx: &App) -> bool {
        self.input
            .as_ref()
            .is_some_and(|field| field.read(cx).is_composing())
    }
    fn current(&self, s: &Studio) -> bool {
        self.project.as_ref().is_some_and(|expected| {
            s.work_project()
                .account
                .as_ref()
                .is_some_and(|(_, showing)| showing.id == expected.id)
        })
    }
    fn edited(&self, s: &Studio) -> bool {
        self.current(s) && s.project_board().is_some_and(|b| s.work_project().dirty(b))
    }

    pub(super) fn disabled(&self, s: &Studio, cx: &App) -> Option<String> {
        if matches!(
            self.failure,
            Some(ProjectError::Stale | ProjectError::OutcomeUnknown | ProjectError::NotFound)
        ) {
            return Some("请关闭弹窗并刷新列表，核对项目后再操作。".into());
        }
        if !s.project_hub.signed_in() || s.project_locked() {
            return Some(ProjectError::Stale.to_string());
        }
        let Some(counts) = s.project_hub.list.as_ref().map(|list| list.counts()) else {
            return Some(ProjectError::Stale.to_string());
        };
        let allowed = match self.action {
            Action::Create | Action::Duplicate => counts.check_create(),
            Action::Restore => counts.check_restore(),
            Action::Delete if self.delete.is_none() => Err(ProjectError::Stale),
            _ => Ok(()),
        };
        if let Err(e) = allowed {
            return Some(e.to_string());
        }
        if self.current(s) {
            if self.project.as_ref().is_some_and(|target| {
                s.work_project()
                    .account
                    .as_ref()
                    .is_some_and(|(_, current)| !current.same_version(target))
            }) {
                return Some("此项目已变化。请先另存当前编辑，再重新打开项目。".into());
            }
            if self.action == Action::Archive
                && (self.edited(s) || s.board.scale == 0 && s.draft_changed(cx))
            {
                return Some("请先保存当前画布，再归档项目。".into());
            }
        }
        if self.action.named() {
            let original = self
                .project
                .as_ref()
                .filter(|_| self.action == Action::Rename)
                .map(|p| p.name.as_str());
            return name_error(&self.name(cx), original).map(str::to_owned);
        }
        None
    }

    pub(super) fn focus(&self, opening: bool, w: &mut Window, cx: &mut Context<Studio>) {
        if let Some(input) = &self.input {
            input.update(cx, |field, c| {
                field.focus(w, c);
                if opening {
                    field.select_all(w, c);
                }
            });
        } else {
            let confirm = self.action != Action::Delete
                && self.failure.is_none_or(|e| {
                    !matches!(
                        e,
                        ProjectError::Stale | ProjectError::OutcomeUnknown | ProjectError::NotFound
                    )
                });
            w.focus(if confirm { &self.confirm } else { &self.cancel }, cx);
        }
    }

    pub(super) fn render(&self, s: &Studio, cx: &Context<Studio>) -> Stateful<Div> {
        let busy = s.project_hub.busy();
        let action = self.action;
        let disabled = self.disabled(s, cx);
        let can_submit = !busy && disabled.is_none();
        let danger = action == Action::Delete;
        let error = self.failure.map(|e| e.to_string()).or(disabled);
        let cancel = control(
            "project-dialog-cancel",
            "取消",
            |s, w, c| s.cancel_project_dialog(w, c),
            cx,
        )
        .track_focus(&self.cancel)
        .h(px(34.))
        .px(px(14.))
        .child("取消");
        let confirm = if can_submit {
            control(
                "project-dialog-confirm",
                action.title(),
                |s, w, c| s.submit_project(w, c),
                cx,
            )
            .track_focus(&self.confirm)
        } else {
            row()
                .id("project-dialog-confirm")
                .justify_center()
                .opacity(0.46)
        };
        let confirm = confirm
            .h(px(34.))
            .px(px(15.))
            .rounded(px(7.))
            .text_size(px(13.))
            .font_weight(FontWeight::SEMIBOLD)
            .bg(rgb(if danger { 0xf29984 } else { GOLD }))
            .text_color(rgb(0x251e11))
            .child(if busy {
                "处理中…"
            } else if danger {
                "永久删除"
            } else {
                action.label()
            });
        let modal = stack()
            .w(px(476.))
            .p(px(20.))
            .gap(px(15.))
            .rounded(px(14.))
            .bg(rgb(RAIL))
            .border_1()
            .border_color(rgb(0x39465a))
            .occlude()
            .id("project-action-dialog-card")
            .role(Role::Dialog)
            .aria_label(action.title())
            .capture_action(cx.listener(|s, _: &input::Escape, w, c| {
                if !s.project_hub.form.as_ref().is_some_and(|f| f.composing(c)) {
                    s.cancel_project_dialog(w, c);
                    c.stop_propagation();
                }
            }))
            .capture_action(cx.listener(|s, key: &input::Enter, w, c| {
                if name_focused(s, w, c)
                    && !key.secondary
                    && !key.shift
                    && !s.project_hub.form.as_ref().is_some_and(|f| f.composing(c))
                {
                    s.submit_project(w, c);
                    c.stop_propagation();
                }
            }))
            .child(
                row()
                    .gap(px(9.))
                    .child(glyph(action.icon(), 18.).text_color(rgb(if danger {
                        0xf29984
                    } else {
                        GOLD
                    })))
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_size(px(16.))
                            .child(action.title()),
                    )
                    .child(gap())
                    .when(!busy, |d| {
                        d.child(
                            control(
                                "project-dialog-close",
                                "关闭",
                                |s, w, c| s.cancel_project_dialog(w, c),
                                cx,
                            )
                            .size(px(27.))
                            .child(glyph(I::X, 15.)),
                        )
                    }),
            )
            .when_some(self.project.as_ref(), |d, p| {
                d.child(div().truncate().text_color(rgb(GOLD)).child(p.name.clone()))
            })
            .when_some(self.input.as_ref().filter(|_| !busy), |d, field| {
                d.child(
                    div().id("project-dialog-name-input").child(
                        Styled::h(Input::new(field).aria_label("项目名称"), px(38.))
                            .w_full()
                            .bg(rgb(NIGHT))
                            .font_family(FONT)
                            .text_size(px(14.))
                            .rounded(px(8.)),
                    ),
                )
            })
            .child(
                small(action.hint(self.edited(s)))
                    .id("project-dialog-save-hint")
                    .text_size(px(13.))
                    .line_height(px(20.)),
            )
            .when_some(error.filter(|_| !busy), |d, message| {
                d.child(
                    small(message)
                        .id("project-dialog-error")
                        .text_color(rgb(0xf29984))
                        .line_height(px(18.)),
                )
            })
            .child(rule())
            .child(
                row()
                    .gap(px(8.))
                    .child(small(if busy {
                        "请稍候…"
                    } else if danger {
                        "Tab 切换按钮  ·  Esc 取消"
                    } else {
                        "Esc 取消"
                    }))
                    .child(gap())
                    .when(!busy, |d| d.child(cancel))
                    .child(confirm),
            );
        row()
            .id("project-action-backdrop")
            .absolute()
            .inset_0()
            .justify_center()
            .bg(rgba(0x050b15ba))
            .occlude()
            .child(
                div()
                    .child(modal)
                    .focus_trap("project-action-dialog", &self.trap),
            )
    }
}

fn name_focused(s: &Studio, w: &Window, cx: &App) -> bool {
    s.project_hub
        .form
        .as_ref()
        .and_then(|f| f.input.as_ref())
        .is_some_and(|field| field.read(cx).focus_handle(cx).is_focused(w))
}

impl Studio {
    pub(super) fn open_project_dialog(
        &mut self,
        action: Action,
        project: Option<ProjectSummary>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.hub_interactive() || !self.project_hub.signed_in() {
            return;
        }
        let opener = w
            .focused(cx)
            .unwrap_or_else(|| self.project_hub.trap.clone());
        let input = action.named().then(|| {
            let value = draft_name(action, project.as_ref().map_or("", |p| p.name.as_str()));
            cx.new(|c| {
                InputState::new(w, c)
                    .placeholder("请输入项目名称")
                    .default_value(value)
                    .validate(|s, _| s.len() <= 4096)
            })
        });
        let subscription = input.as_ref().map(|input| {
            cx.subscribe_in(input, w, |s, field, event, _, c| {
                if matches!(event, InputEvent::Change)
                    && let Some(form) = &mut s.project_hub.form
                    && form.input.as_ref() == Some(field)
                {
                    if !matches!(
                        form.failure,
                        Some(
                            ProjectError::Stale
                                | ProjectError::OutcomeUnknown
                                | ProjectError::NotFound
                        )
                    ) {
                        form.failure = None;
                    }
                    c.notify();
                }
            })
        });
        let form = Form {
            action,
            project: project.clone(),
            delete: None,
            failure: None,
            input,
            _subscription: subscription,
            trap: cx.focus_handle().tab_stop(false),
            // GPUI uses a tracked handle's own tab order. The div's tab_index
            // only configures handles created by that div.
            cancel: cx.focus_handle().tab_stop(true),
            confirm: cx.focus_handle().tab_stop(true),
            opener,
        };
        if action == Action::Delete {
            w.focus(&form.trap, cx);
        } else if !action.named() && form.disabled(self, cx).is_some() {
            w.focus(&form.cancel, cx);
        } else {
            form.focus(true, w, cx);
        }
        self.project_hub.form = Some(form);
        if action == Action::Delete
            && let Some(project) = project
        {
            self.prepare_project_delete(project, w, cx);
        }
        cx.notify();
    }

    pub(super) fn cancel_project_dialog(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.project_hub.busy()
            || self
                .project_hub
                .form
                .as_ref()
                .is_some_and(|f| f.composing(cx))
        {
            return;
        }
        if let Some(form) = self.project_hub.form.take() {
            w.focus(&form.opener, cx);
            cx.notify();
        }
    }

    pub(crate) fn project_key(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.project_hub.busy() {
            cx.stop_propagation();
            return;
        }
        let form = self.project_hub.form.as_ref();
        if form.is_some_and(|f| f.composing(cx)) || e.keystroke.modifiers != Modifiers::default() {
            return;
        }
        match e.keystroke.key.as_str() {
            "escape" => {
                if !e.is_held {
                    if form.is_some() {
                        self.cancel_project_dialog(w, cx);
                    } else {
                        self.file_cmd(FileCmd::Back, w, cx);
                    }
                }
                cx.stop_propagation();
            }
            "enter" if name_focused(self, w, cx) => {
                if !e.is_held {
                    self.submit_project(w, cx);
                }
                cx.stop_propagation();
            }
            _ => {}
        }
    }
}
