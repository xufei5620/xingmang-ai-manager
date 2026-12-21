//! Adapted from the movie-ui handoff for the desk's native session and theme.
//! Widgets own only the draft, temporary sheets and a decoded preview.
//! Paid work, task lookup and export stay with the account-scoped adapter.
use super::{Action, Session};
use crate::desk::{chat::theme::Palette, *};
use gpui_component::input::{Textarea, TextareaState};
use xingmang_account_core::video::{Aspect, chat_seconds_choices};

mod composer;
mod models;
mod results;
mod review;
#[cfg(test)]
mod tests;

enum Sheet {
    Models,
    Frame,
    Confirm(Box<review::Confirmation>),
}

pub(in crate::desk) struct Panel {
    open: bool,
    sheet: Option<Sheet>,
    pub(super) prompt: Entity<TextareaState>,
    search: Entity<InputState>,
    cursor: usize,
    action_token: u64,
    last_submit: Option<xingmang_account_core::video::Request>,
    scroll: ScrollHandle,
    list: ScrollHandle,
    preview: Option<(String, Arc<RenderImage>)>,
    _subscriptions: [Subscription; 2],
}

impl Panel {
    pub(in crate::desk) fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let prompt = cx.new(|c| {
            TextareaState::new(w, c)
                .soft_wrap(true)
                .auto_grow(3, 6)
                .submit_on_enter(true)
                .placeholder("描述画面、动作和镜头变化，例如让镜头缓慢推向海边的灯塔")
        });
        let search = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("搜索模型或分组")
                .validate(|s, _| s.chars().count() <= 128)
        });
        let edits = cx.subscribe_in(&prompt, w, |s, input, event, w, c| {
            if &s.movie_panel.prompt != input || !s.movie_ready() || s.movie_panel.composing(c) {
                return;
            }
            match event {
                InputEvent::Change => {
                    s.save_movie_draft(w, c);
                    c.notify();
                }
                InputEvent::PressEnter {
                    secondary: false,
                    shift: false,
                } if input.read(c).focus_handle(c).is_focused(w) => {
                    s.review_movie(w, c);
                }
                _ => {}
            }
        });
        let filter = cx.subscribe_in(&search, w, |s, input, event, w, c| {
            if &s.movie_panel.search != input
                || !s.movie_visible()
                || !matches!(s.movie_panel.sheet, Some(Sheet::Models))
                || input.read(c).is_composing()
            {
                return;
            }
            match event {
                InputEvent::Change => {
                    s.movie_panel.cursor = 0;
                    s.movie_panel.list.set_offset(Point::default());
                    c.notify();
                }
                InputEvent::PressEnter {
                    secondary: false,
                    shift: false,
                } if input.read(c).focus_handle(c).is_focused(w) => {
                    s.choose_movie_cursor(w, c);
                }
                _ => {}
            }
        });
        Self {
            open: false,
            sheet: None,
            prompt,
            search,
            cursor: 0,
            action_token: 0,
            last_submit: None,
            scroll: ScrollHandle::new(),
            list: ScrollHandle::new(),
            preview: None,
            _subscriptions: [edits, filter],
        }
    }

    pub(in crate::desk) fn is_open(&self) -> bool {
        self.open
    }

    pub(in crate::desk) fn composing(&self, cx: &App) -> bool {
        self.open
            && match self.sheet {
                Some(Sheet::Models) => self.search.read(cx).is_composing(),
                Some(_) => false,
                None => self.prompt.read(cx).is_composing(),
            }
    }

    pub(in crate::desk) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.open
            && match self.sheet {
                Some(Sheet::Models) => self.search.read(cx).focus_handle(cx).is_focused(w),
                Some(_) => false,
                None => self.prompt.read(cx).focus_handle(cx).is_focused(w),
            }
    }

    fn bump(&mut self) {
        self.action_token = self.action_token.wrapping_add(1);
    }

    fn set_sheet(&mut self, sheet: Option<Sheet>) {
        self.bump();
        self.sheet = sheet;
        self.list.set_offset(Point::default());
    }

    fn clear_preview(&mut self, w: &mut Window) {
        if let Some((_, texture)) = self.preview.take() {
            let _ = w.drop_image(texture);
        }
    }
}

impl Desk {
    fn movie_visible(&self) -> bool {
        self.entry == Entry::Workspace
            && self.nav.page() == Page::Create
            && self.movie_panel.open
            && !self.drawer
            && self.command.active.is_none()
            && self.movie_current(&self.movie.stamp)
    }

    fn movie_supported(&self) -> bool {
        self.movie
            .account()
            .is_none_or(|a| a.realm().supports_video())
    }

    fn movie_ready(&self) -> bool {
        self.movie_visible()
            && self.movie_supported()
            && self.movie_panel.sheet.is_none()
            && !self.movie.busy()
    }

    // A status lookup refers to a previous submission, which can have a
    // different model, prompt and first frame from the current editor.
    fn recovering_movie_request(&self) -> Option<&xingmang_storage::video_tasks::VideoRequest> {
        let pending = self.movie.pending.as_ref()?;
        self.movie
            .resumable
            .iter()
            .find(|task| task.request.request_id == pending.id)
            .map(|task| &task.request)
    }

    fn movie_button(
        &self,
        p: Palette,
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        handler: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + Copy + 'static,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        // A dispatch queued for a previous login or a dismissed sheet must not
        // operate on the newly visible form.
        let field = self.movie_panel.prompt.entity_id();
        let token = self.movie_panel.action_token;
        p.button(
            id,
            label,
            move |s, w, c| {
                let panel = &s.movie_panel;
                if s.movie_visible()
                    && !panel.composing(c)
                    && panel.prompt.entity_id() == field
                    && panel.action_token == token
                {
                    s.movie_panel.bump();
                    handler(s, w, c);
                    c.notify();
                }
            },
            cx,
        )
    }

    pub(in crate::desk) fn open_movie(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.nav.page() != Page::Create || self.composing(cx) || self.movie_panel.open {
            return;
        }
        self.leave_creation(w, cx);
        self.movie_panel.open = true;
        self.movie_active(true, w, cx);
        self.sync_movie_previews(w);
        self.focus_movie_prompt(w, cx);
        cx.notify();
    }

    pub(in crate::desk) fn leave_movie(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.movie_panel.open {
            return;
        }
        if self.movie_ready() {
            self.save_movie_draft(w, cx);
        }
        self.movie_panel.set_sheet(None);
        self.movie_panel.open = false;
        self.movie_active(false, w, cx);
        self.movie_panel.clear_preview(w);
        w.focus(&self.focus, cx);
        cx.notify();
    }

    pub(in crate::desk) fn reset_movie_inputs(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let open = self.movie_panel.open;
        self.movie_panel.clear_preview(w);
        self.movie_panel = Panel::new(w, cx);
        self.movie_panel.open = open;
        cx.notify();
    }

    pub(in crate::desk) fn sync_movie_previews(&mut self, w: &mut Window) {
        let panel = &mut self.movie_panel;
        let source = self.movie.sources.first().filter(|_| panel.open);
        if let Some(asset) = source
            && panel
                .preview
                .as_ref()
                .is_some_and(|(id, _)| id == asset.picture.id())
        {
            return;
        }
        panel.clear_preview(w);
        if let Some(asset) = source {
            panel.preview = Some((asset.picture.id().to_owned(), preview_image(&asset.picture)));
        }
    }

    fn focus_movie_prompt(&self, w: &mut Window, cx: &mut Context<Self>) {
        if self.movie_ready() {
            w.focus(&self.movie_panel.prompt.read(cx).focus_handle(cx), cx);
        } else {
            w.focus(&self.focus, cx);
        }
    }

    fn close_movie_sheet(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.movie_panel.set_sheet(None);
        self.focus_movie_prompt(w, cx);
        cx.notify();
    }

    pub(in crate::desk) fn movie_key(
        &mut self,
        event: &KeyDownEvent,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.movie_visible()
            || self.movie_panel.composing(cx)
            || event.keystroke.modifiers != Modifiers::default()
        {
            return false;
        }
        match event.keystroke.key.as_str() {
            "escape" => {
                if self.movie_panel.sheet.is_some() {
                    self.close_movie_sheet(w, cx);
                } else if self.movie_panel.editing(w, cx) {
                    w.focus(&self.focus, cx);
                } else {
                    self.leave_movie(w, cx);
                }
            }
            key @ ("up" | "down")
                if matches!(self.movie_panel.sheet, Some(Sheet::Models))
                    && self.movie_panel.editing(w, cx) =>
            {
                self.move_movie_cursor(key == "down", cx);
            }
            _ => return false,
        }
        cx.notify();
        true
    }
}
