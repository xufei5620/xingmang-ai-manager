//! Native storyboard workbench adapted from shots-ui and studio-gallery-ui.
//! Session owns all durable data. Fields, search, display choices and confirmations
//! belong to this window and are discarded when the login changes.
use super::{Action, Generation, Session};
use crate::desk::{chat::theme::Palette, *};
use gpui_component::input::{Textarea, TextareaState};
use xingmang_storage::{
    story::{self, Project, TrimSide},
    storyboard::Item,
};

mod editor;
mod gallery;
mod import;
mod page;
mod review;
mod shots;
#[cfg(all(test, feature = "ui-tests"))]
mod tests;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Picker {
    Gallery,
    Text,
    Video,
    Clips(usize),
}

enum Sheet {
    Pick(Picker),
    Review(Box<review::Review>),
    Import(Arc<()>),
}

pub(in crate::desk) struct Panel {
    open: bool,
    sheet: Option<Sheet>,
    project: Option<String>,
    collapsed: bool,
    detail: bool,
    epoch: u64,
    cursor: usize,
    rows: Vec<gallery::Pick>,
    message: Option<String>,
    pub(super) idea: Entity<TextareaState>,
    pub(super) prompt: Entity<TextareaState>,
    pub(super) caption: Entity<InputState>,
    pub(super) title: Entity<InputState>,
    search: Entity<InputState>,
    body: ScrollHandle,
    rail: ScrollHandle,
    picker: ScrollHandle,
    _subscriptions: [Subscription; 5],
}

#[derive(Clone, Copy)]
enum Field {
    Idea,
    Prompt,
    Caption,
}

fn acceptable(text: &str, limit: usize, multiline: bool) -> bool {
    text.len() <= limit * 4
        && text.encode_utf16().count() <= limit
        && !text
            .chars()
            .any(|c| c.is_control() && !(multiline && matches!(c, '\n' | '\r' | '\t')))
}

impl Panel {
    pub(in crate::desk) fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let area = |placeholder: &'static str, w: &mut Window, cx: &mut Context<Desk>| {
            cx.new(|c| {
                TextareaState::new(w, c)
                    .soft_wrap(true)
                    .auto_grow(3, 6)
                    .placeholder(placeholder)
            })
        };
        let idea = area("想拍什么？写下故事、人物和氛围，或先试一个示例", w, cx);
        let prompt = area("描述镜头里的主体、动作、场景、运镜与光线", w, cx);
        let caption = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("不需要字幕就留空")
                .validate(|v, _| acceptable(v, story::MAX_CAPTION_LENGTH, false))
        });
        let title = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("请输入工程名称")
                .validate(|v, _| acceptable(v, gallery::NAME_LIMIT, false))
        });
        let search = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("输入关键词查找")
                .validate(|v, _| acceptable(v, 120, false))
        });
        let idea_edit = cx.subscribe_in(&idea, w, |s, f, ev, w, c| {
            if f == &s.story_panel.idea
                && matches!(ev, InputEvent::Change)
                && !f.read(c).is_composing()
            {
                s.edit_story(Field::Idea, f.read(c).value(), w, c);
            }
        });
        let prompt_edit = cx.subscribe_in(&prompt, w, |s, f, ev, w, c| {
            if f == &s.story_panel.prompt
                && matches!(ev, InputEvent::Change)
                && !f.read(c).is_composing()
            {
                s.edit_story(Field::Prompt, f.read(c).value(), w, c);
            }
        });
        let caption_edit = cx.subscribe_in(&caption, w, |s, f, ev, w, c| {
            if f == &s.story_panel.caption
                && matches!(ev, InputEvent::Change)
                && !f.read(c).is_composing()
            {
                s.edit_story(Field::Caption, f.read(c).value(), w, c);
            }
        });
        let rename = cx.subscribe_in(&title, w, |s, f, ev, w, c| {
            if f != &s.story_panel.title
                || !s.story_visible()
                || !s.story_panel.renaming()
                || f.read(c).is_composing()
            {
                return;
            }
            match ev {
                InputEvent::Change => c.notify(),
                InputEvent::PressEnter {
                    secondary: false,
                    shift: false,
                } if f.read(c).focus_handle(c).is_focused(w) => s.confirm_story(w, c),
                _ => {}
            }
        });
        let filter = cx.subscribe_in(&search, w, |s, f, ev, w, c| {
            if f != &s.story_panel.search
                || !s.story_visible()
                || s.story_panel.picking().is_none()
                || f.read(c).is_composing()
            {
                return;
            }
            match ev {
                InputEvent::Change => {
                    s.story_panel.bump();
                    s.story_panel.cursor = 0;
                    s.story_panel.picker.set_offset(Point::default());
                    c.notify();
                }
                InputEvent::PressEnter {
                    secondary: false,
                    shift: false,
                } if f.read(c).focus_handle(c).is_focused(w) => s.choose_story_cursor(w, c),
                _ => {}
            }
        });
        Self {
            open: false,
            sheet: None,
            project: None,
            collapsed: false,
            detail: false,
            epoch: 0,
            cursor: 0,
            rows: Vec::new(),
            message: None,
            idea,
            prompt,
            caption,
            title,
            search,
            body: ScrollHandle::new(),
            rail: ScrollHandle::new(),
            picker: ScrollHandle::new(),
            _subscriptions: [idea_edit, prompt_edit, caption_edit, rename, filter],
        }
    }

    pub(in crate::desk) fn is_open(&self) -> bool {
        self.open
    }

    fn picking(&self) -> Option<Picker> {
        if let Some(Sheet::Pick(p)) = self.sheet {
            Some(p)
        } else {
            None
        }
    }

    fn renaming(&self) -> bool {
        matches!(&self.sheet,Some(Sheet::Review(r)) if r.renaming())
    }

    pub(in crate::desk) fn composing(&self, cx: &App) -> bool {
        self.open
            && match &self.sheet {
                Some(Sheet::Pick(_)) => self.search.read(cx).is_composing(),
                Some(Sheet::Import(_)) => false,
                Some(Sheet::Review(_)) => self.renaming() && self.title.read(cx).is_composing(),
                None => {
                    self.idea.read(cx).is_composing()
                        || self.prompt.read(cx).is_composing()
                        || self.caption.read(cx).is_composing()
                }
            }
    }

    pub(in crate::desk) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.open
            && match &self.sheet {
                Some(Sheet::Pick(_)) => self.search.read(cx).focus_handle(cx).is_focused(w),
                Some(Sheet::Import(_)) => false,
                Some(Sheet::Review(_)) => {
                    self.renaming() && self.title.read(cx).focus_handle(cx).is_focused(w)
                }
                None => {
                    self.idea.read(cx).focus_handle(cx).is_focused(w)
                        || self.prompt.read(cx).focus_handle(cx).is_focused(w)
                        || self.caption.read(cx).focus_handle(cx).is_focused(w)
                }
            }
    }

    fn bump(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
    }
    fn set_sheet(&mut self, sheet: Option<Sheet>) {
        self.bump();
        self.sheet = sheet;
        self.rows.clear();
        self.cursor = 0;
        self.picker.set_offset(Point::default());
    }
}

impl Desk {
    fn story_visible(&self) -> bool {
        self.entry == Entry::Workspace
            && self.nav.page() == Page::Create
            && self.story_panel.open
            && self.storyboard.visible
            && !self.drawer
            && self.command.active.is_none()
            && self.story_current(&self.storyboard.stamp)
    }

    fn story_ready(&self) -> bool {
        self.story_visible()
            && self.storyboard.supported()
            && !self.storyboard.busy()
            && self.story_panel.sheet.is_none()
            && self.storyboard.item.is_some()
    }

    fn story_button(
        &self,
        p: Palette,
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        handler: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + Copy + 'static,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        // A queued click may outlive its account, selection or confirmation.
        let binding = self.story_panel.idea.entity_id();
        let epoch = self.story_panel.epoch;
        let busy = self.storyboard.busy();
        p.button(
            id,
            label,
            move |s, w, c| {
                if s.story_visible()
                    && !s.story_panel.composing(c)
                    && s.story_panel.idea.entity_id() == binding
                    && s.story_panel.epoch == epoch
                    && busy == s.storyboard.busy()
                {
                    s.story_panel.bump();
                    handler(s, w, c);
                    c.notify();
                }
            },
            cx,
        )
    }

    pub(in crate::desk) fn open_story(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.nav.page() != Page::Create || self.composing(cx) || self.story_panel.open {
            return;
        }
        self.leave_creation(w, cx);
        self.story_panel.open = true;
        self.story_active(true, w, cx);
        w.focus(&self.focus, cx);
        cx.notify();
    }

    pub(in crate::desk) fn leave_story(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.story_panel.open {
            return;
        }
        self.story_panel.set_sheet(None);
        self.story_panel.open = false;
        self.story_active(false, w, cx);
        w.focus(&self.focus, cx);
        cx.notify();
    }

    pub(in crate::desk) fn reset_story_inputs(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let open = self.story_panel.open;
        self.story_panel = Panel::new(w, cx);
        self.story_panel.open = open;
        if open {
            w.focus(&self.focus, cx);
        }
        cx.notify();
    }

    pub(in crate::desk) fn sync_story_inputs(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let session = &self.storyboard;
        let item = session.item.as_ref();
        let project = item.map(|it| it.id.clone());
        let p = session.project();
        let shot = p.and_then(|p| p.shots.get(session.selected?));
        let panel = &mut self.story_panel;
        let changed = panel.project != project;
        let was_empty = panel.detail && shot.is_none();
        panel.project = project;
        panel.message = None;
        panel.set_sheet(None);
        if changed || was_empty || p.is_none_or(|p| p.shots.is_empty()) {
            panel.detail = false;
            panel.collapsed = shot.is_some();
            panel.body.set_offset(Point::default());
            panel.rail.set_offset(Point::default());
        }
        // set_value drops undo history even for identical text. Never transfer
        // an earlier shot's edits or pending IME text to the selected shot.
        let idea = p.map(|p| p.settings.idea.clone()).unwrap_or_default();
        let prompt = shot.map(|s| s.prompt.clone()).unwrap_or_default();
        let caption = shot.map(|s| s.caption.clone()).unwrap_or_default();
        panel.idea.update(cx, |f, c| f.set_value(idea, w, c));
        panel.prompt.update(cx, |f, c| f.set_value(prompt, w, c));
        panel.caption.update(cx, |f, c| f.set_value(caption, w, c));
        if panel.open
            && self.nav.page() == Page::Create
            && !self.drawer
            && self.command.active.is_none()
        {
            w.focus(&self.focus, cx);
        }
        cx.notify();
    }

    fn edit_story(
        &mut self,
        field: Field,
        value: SharedString,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.story_ready() || self.story_panel.composing(cx) {
            return;
        }
        let Some(project) = self.storyboard.project() else {
            return;
        };
        let selected = self.storyboard.selected;
        let (previous, limit) = match field {
            Field::Idea => (&project.settings.idea, story::MAX_IDEA_LENGTH),
            Field::Prompt | Field::Caption => {
                let Some(shot) = selected.and_then(|i| project.shots.get(i)) else {
                    return;
                };
                if matches!(field, Field::Prompt) {
                    (&shot.prompt, story::MAX_PROMPT_LENGTH)
                } else {
                    (&shot.caption, story::MAX_CAPTION_LENGTH)
                }
            }
        };
        if value.as_str() == previous {
            return;
        }
        self.story_panel.bump();
        self.story_panel.message = None;
        if !acceptable(value.as_str(), limit, !matches!(field, Field::Caption)) {
            // Textarea has no validator. Reject the entire edit, visibly, so
            // saving/generating cannot silently use an older draft.
            let old = previous.clone();
            match field {
                Field::Idea => self
                    .story_panel
                    .idea
                    .update(cx, |f, c| f.set_value(old, w, c)),
                Field::Prompt => self
                    .story_panel
                    .prompt
                    .update(cx, |f, c| f.set_value(old, w, c)),
                Field::Caption => self
                    .story_panel
                    .caption
                    .update(cx, |f, c| f.set_value(old, w, c)),
            }
            self.story_panel.message = Some(format!(
                "这次输入没有写入。请检查特殊字符，长度最多 {limit} 字。"
            ));
            cx.notify();
            return;
        }
        let action = match (field, selected) {
            (Field::Idea, _) => Action::Idea(value.to_string()),
            (Field::Prompt, Some(i)) => Action::Prompt(i, value.to_string()),
            (Field::Caption, Some(i)) => Action::Caption(i, value.to_string()),
            _ => return,
        };
        self.story_action(action, w, cx);
        // If a model/asset change invalidates this edit, render exactly the
        // accepted text. A later paid action must not send an unseen value.
        if let Some(p) = self.storyboard.project() {
            let shot = selected.and_then(|i| p.shots.get(i));
            let accepted = match field {
                Field::Idea => Some(&p.settings.idea),
                Field::Prompt => shot.map(|s| &s.prompt),
                Field::Caption => shot.map(|s| &s.caption),
            };
            if accepted.is_none_or(|text| text.as_str() != value.as_str()) {
                self.sync_story_inputs(w, cx);
            }
        }
        cx.notify();
    }

    fn close_story_sheet(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.story_panel.set_sheet(None);
        w.focus(&self.focus, cx);
        cx.notify();
    }

    fn show_story_list(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.story_panel.detail = false;
        self.story_panel.body.set_offset(Point::default());
        w.focus(&self.focus, cx);
        cx.notify();
    }

    pub(in crate::desk) fn story_key(
        &mut self,
        e: &KeyDownEvent,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.story_visible() || self.story_panel.composing(cx) {
            return false;
        }
        let mods = e.keystroke.modifiers;
        let key = e.keystroke.key.as_str();
        if key == "s"
            && (mods.control || mods.platform)
            && !mods.shift
            && !mods.alt
            && self.story_ready()
        {
            self.story_action(Action::Save, w, cx);
            return true;
        }
        if mods != Modifiers::default() {
            return false;
        }
        match key {
            "escape" => {
                if matches!(self.story_panel.sheet, Some(Sheet::Import(_))) {
                    self.finish_story_import(false, w, cx)
                } else if self.story_panel.sheet.is_some() {
                    self.cancel_story_sheet(w, cx)
                } else if self.story_panel.editing(w, cx) {
                    w.focus(&self.focus, cx)
                } else if self.story_panel.detail {
                    self.show_story_list(w, cx)
                } else {
                    self.leave_story(w, cx)
                }
            }
            "up" | "down"
                if self.story_panel.picking().is_some() && self.story_panel.editing(w, cx) =>
            {
                self.move_story_cursor(key == "down", cx);
            }
            "up" | "down" if self.story_ready() && !self.story_panel.editing(w, cx) => {
                let Some(index) = self.storyboard.selected else {
                    return false;
                };
                let next = if key == "up" {
                    index.saturating_sub(1)
                } else {
                    index + 1
                };
                if self
                    .storyboard
                    .project()
                    .is_some_and(|p| next < p.shots.len() && next != index)
                {
                    self.select_story_shot(next, self.story_panel.detail, w, cx);
                }
            }
            _ => return false,
        }
        cx.notify();
        true
    }
}
