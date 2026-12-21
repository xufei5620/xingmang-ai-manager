//! Native chat within the creation page. The session owns every conversation.
//! Adapts the workspace-ui design without keeping a second copy of the transcript.
use super::conversation::Action;
use super::*;
use gpui_component::input::{Textarea, TextareaState};
use std::collections::{BTreeMap, BTreeSet};
use theme::{Layout, Palette};
use xingmang_records::conversations::{
    ChatMessage, Conversation, CreationFilter, CreationRow, DeleteTarget, LocalDays,
    MAX_DRAFT_BYTES, MAX_FILES, MAX_PHRASE_LENGTH, MAX_PROMPT, ParameterDraft, Role as Speaker,
    Status, Workspace,
};

mod composer;
mod dialogs;
mod messages;
mod sidebar;
pub(super) mod theme;

#[cfg(feature = "ui-tests")]
mod proof;
#[cfg(feature = "ui-tests")]
pub(super) use proof::exercise;

#[derive(Clone, Copy, PartialEq, Eq)]
enum CopyTarget {
    Message(u64),
    Code(u64, usize, usize),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Transfer {
    Import,
    Export(u64),
}

enum Sheet {
    Transfer(Transfer),
    Manage(u64),
    Rename(u64, Entity<InputState>),
    Retry(u64, u64),
    Reload,
    Phrases,
    RemovePhrase(usize),
    Models,
    Options(Box<dialogs::Options>),
}

pub(super) struct Chat {
    open: bool,
    collapsed: bool,
    drawer: bool,
    sheet: Option<Sheet>,
    input: Entity<TextareaState>,
    search: Entity<InputState>,
    _subscriptions: [Subscription; 2],
    active: Option<u64>,
    scroll: ScrollHandle,
    list: ScrollHandle,
    shown: usize,
    pages: BTreeMap<(u64, bool), usize>,
    reasoning: BTreeSet<u64>,
    copied: Option<CopyTarget>,
    flash: Option<Task<()>>,
}

fn accepts_enter(composing: bool, shift: bool, secondary: bool) -> bool {
    !composing && !shift && !secondary
}

impl Chat {
    pub(super) fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let input = cx.new(|c| {
            TextareaState::new(w, c)
                .soft_wrap(true)
                .auto_grow(1, 4)
                .submit_on_enter(true)
                .placeholder("输入消息，Enter 发送，Shift + Enter 换行")
        });
        let search = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("搜索对话")
                .validate(|s, _| s.chars().count() <= 200)
        });
        let edits = cx.subscribe_in(&input, w, |desk, field, event, w, c| {
            if &desk.chat.input != field || !desk.chat_ready() || desk.conversation.read_only() {
                return;
            }
            let composing = field.read(c).is_composing();
            match event {
                InputEvent::Change if !composing => {
                    desk.update_chat_draft(w, c);
                    c.notify();
                }
                InputEvent::PressEnter { secondary, shift }
                    if accepts_enter(composing, *shift, *secondary)
                        && field.read(c).focus_handle(c).is_focused(w) =>
                {
                    desk.send_chat(w, c);
                }
                _ => {}
            }
        });
        let filter = cx.subscribe_in(&search, w, |desk, field, event, _, c| {
            if &desk.chat.search == field && matches!(event, InputEvent::Change) {
                desk.chat.list.scroll_to_item(0);
                c.notify();
            }
        });
        Self {
            open: false,
            collapsed: false,
            drawer: false,
            sheet: None,
            input,
            search,
            _subscriptions: [edits, filter],
            active: None,
            scroll: ScrollHandle::new(),
            list: ScrollHandle::new(),
            shown: messages::PAGE,
            pages: BTreeMap::new(),
            reasoning: BTreeSet::new(),
            copied: None,
            flash: None,
        }
    }

    pub(super) fn is_open(&self) -> bool {
        self.open
    }

    pub(super) fn composing(&self, cx: &App) -> bool {
        self.open
            && match &self.sheet {
                Some(Sheet::Rename(_, f)) => f.read(cx).is_composing(),
                Some(Sheet::Options(form)) => form.composing(cx),
                Some(_) => false,
                None => self.input.read(cx).is_composing() || self.search.read(cx).is_composing(),
            }
    }

    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.open
            && match &self.sheet {
                Some(Sheet::Rename(_, f)) => f.read(cx).focus_handle(cx).is_focused(w),
                Some(Sheet::Options(form)) => form.editing(w, cx),
                Some(_) => false,
                None => {
                    self.input.read(cx).focus_handle(cx).is_focused(w)
                        || self.search.read(cx).focus_handle(cx).is_focused(w)
                }
            }
    }

    fn reset_transcript(&mut self) {
        self.shown = messages::PAGE;
        self.pages.clear();
        self.reasoning.clear();
        self.copied = None;
        self.flash = None;
        self.scroll.scroll_to_bottom();
    }
}

impl Desk {
    fn chat_visible(&self) -> bool {
        self.entry == Entry::Workspace
            && self.nav.page() == Page::Create
            && self.chat.open
            && !self.drawer
            && self.command.active.is_none()
    }

    fn chat_ready(&self) -> bool {
        self.chat_visible()
            && !self.chat.drawer
            && self.chat.sheet.is_none()
            && self.conversation.delete_target().is_none()
            && self.conversation.import_preview().is_none()
    }

    pub(super) fn open_chat(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.nav.page() != Page::Create || self.composing(cx) || self.chat.open {
            return;
        }
        self.leave_images(w, cx);
        self.leave_movie(w, cx);
        self.leave_story(w, cx);
        self.leave_assets(w, cx);
        self.chat.open = true;
        self.conversation_active(true, w, cx);
        self.sync_chat_inputs(w, cx);
        self.focus_composer(w, cx);
        cx.notify();
    }

    pub(super) fn leave_chat(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.chat.open {
            return;
        }
        self.update_chat_draft(w, cx);
        self.chat.drawer = false;
        self.chat.sheet = None;
        self.chat.open = false;
        self.conversation_active(false, w, cx);
        w.focus(&self.focus, cx);
        cx.notify();
    }

    // Recreate every input, including undo state and filters, at account boundaries.
    pub(super) fn reset_chat_inputs(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let open = self.chat.open;
        self.chat = Chat::new(w, cx);
        self.chat.open = open;
        cx.notify();
    }

    pub(super) fn sync_chat_inputs(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(ws) = self.conversation.workspace() else {
            return;
        };
        let active = ws.active();
        let switched = self.chat.active != Some(active.id);
        let field = &self.chat.input;
        if switched
            || (!field.read(cx).is_composing()
                && field.read(cx).value().as_str() != active.draft
                && field.read(cx).value().len() <= MAX_DRAFT_BYTES)
        {
            field.update(cx, |f, c| {
                f.set_value(active.draft.clone(), w, c);
                let end = active.draft.len();
                f.set_selected_range(end..end, c);
            });
        }
        if switched {
            self.chat.active = Some(active.id);
            self.chat.sheet = None;
            self.chat.reset_transcript();
        }
        cx.notify();
    }

    fn focus_composer(&self, w: &mut Window, cx: &mut Context<Self>) {
        if self.chat_ready()
            && self.conversation.workspace().is_some()
            && !self.conversation.read_only()
        {
            w.focus(&self.chat.input.read(cx).focus_handle(cx), cx);
        } else {
            w.focus(&self.focus, cx);
        }
    }

    // Subscribe to Change for autosave. Also sample the editor on submit, before
    // moving to another thread or opening a sheet: input events can be deferred.
    fn update_chat_draft(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(ws) = self.conversation.workspace() else {
            return false;
        };
        if self.conversation.read_only() {
            return true;
        }
        let field = self.chat.input.read(cx);
        if field.is_composing() || self.chat.active != Some(ws.active().id) {
            return false;
        }
        let value = field.value();
        if value.as_str() != ws.active().draft {
            if value.len() > MAX_DRAFT_BYTES {
                return false;
            }
            self.chat_action(Action::Draft(value.to_string()), w, cx);
        }
        self.conversation.workspace().is_some_and(|ws| {
            self.chat.active == Some(ws.active().id) && ws.active().draft == value.as_str()
        })
    }

    fn send_chat(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.chat_ready()
            || self.chat.composing(cx)
            || self.conversation.read_only()
            || !self.update_chat_draft(w, cx)
            || !self.conversation.can_send()
        {
            return;
        }
        self.chat_action(Action::Send, w, cx);
        if self
            .conversation
            .workspace()
            .is_some_and(|ws| ws.active().is_busy())
        {
            self.chat.scroll.scroll_to_bottom();
            self.chat.search.update(cx, |f, c| f.set_value("", w, c));
        }
        self.focus_composer(w, cx);
        cx.notify();
    }

    fn select_chat(&mut self, id: Option<u64>, w: &mut Window, cx: &mut Context<Self>) {
        if self.chat.composing(cx) || !self.update_chat_draft(w, cx) {
            return;
        }
        self.chat.drawer = false;
        self.chat.sheet = None;
        self.chat_action(id.map_or(Action::New, Action::Select), w, cx);
        if id.is_none() {
            self.chat.search.update(cx, |f, c| f.set_value("", w, c));
        }
        self.focus_composer(w, cx);
        cx.notify();
    }

    fn show_sheet(&mut self, sheet: Sheet, w: &mut Window, cx: &mut Context<Self>) {
        if self.chat.composing(cx) {
            return;
        }
        if self.chat.sheet.is_none() && !self.update_chat_draft(w, cx) {
            return;
        }
        self.chat.sheet = Some(sheet);
        w.focus(&self.focus, cx);
        cx.notify();
    }

    fn close_sheet(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.conversation.delete_target().is_some() {
            self.chat_action(Action::CancelDelete, w, cx);
        }
        if self.conversation.import_preview().is_some() {
            self.chat_action(Action::CancelImport, w, cx);
        }
        self.chat.sheet = None;
        self.focus_composer(w, cx);
        cx.notify();
    }

    pub(super) fn chat_key(
        &mut self,
        e: &KeyDownEvent,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.chat_visible() || self.chat.composing(cx) {
            return false;
        }
        let key = e.keystroke.key.as_str();
        let mods = e.keystroke.modifiers;
        if mods == Modifiers::default()
            && key == "enter"
            && let Some(Sheet::Rename(_, field)) = &self.chat.sheet
            && field.read(cx).focus_handle(cx).is_focused(w)
        {
            self.rename_chat(w, cx);
            return true;
        }
        if mods == Modifiers::default() && key == "escape" {
            if self.chat.sheet.is_some()
                || self.conversation.delete_target().is_some()
                || self.conversation.import_preview().is_some()
            {
                self.close_sheet(w, cx);
            } else if self.chat.drawer {
                self.chat.drawer = false;
                self.focus_composer(w, cx);
            } else if self.chat.editing(w, cx) {
                w.focus(&self.focus, cx);
            } else {
                self.leave_chat(w, cx);
            }
            cx.notify();
            return true;
        }
        false
    }

    pub(super) fn chat_page(&self, width: f32, height: f32, cx: &Context<Self>) -> Stateful<Div> {
        let p = Palette::new(self.light);
        let layout = Layout::new(width, height, self.chat.collapsed, self.chat.drawer);
        let root = stack()
            .id("chat-page")
            .min_h_0()
            .flex_1()
            .w_full()
            .overflow_hidden()
            .bg(rgb(p.bg))
            .text_color(rgb(p.text));
        if self.chat.sheet.is_some()
            || self.conversation.delete_target().is_some()
            || self.conversation.import_preview().is_some()
        {
            return root.child(self.sheet_view(p, layout, cx));
        }
        if self.chat.drawer {
            return root.child(self.drawer_view(p, layout, cx));
        }
        let body = stack()
            .min_w_0()
            .min_h_0()
            .flex_1()
            .h_full()
            .child(self.chat_header(p, layout, cx));
        let body = if let Some(ws) = self.conversation.workspace() {
            body.child(self.message_list(ws, p, layout, cx))
                .child(self.composer(ws, p, layout, cx))
        } else {
            body.child(self.chat_status(p, cx))
        };
        root.child(
            div()
                .flex()
                .size_full()
                .min_h_0()
                .when(layout.docked, |v| {
                    v.child(self.conversation_list(p, layout, cx))
                })
                .child(body),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_plain_enter_outside_composition_submits() {
        for composing in [false, true] {
            for shift in [false, true] {
                for secondary in [false, true] {
                    assert_eq!(
                        accepts_enter(composing, shift, secondary),
                        !(composing || shift || secondary)
                    );
                }
            }
        }
    }
}
