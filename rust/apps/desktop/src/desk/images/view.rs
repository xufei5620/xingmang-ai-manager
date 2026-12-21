//! Image workbench. Keep editor widgets and textures local to the current
//! login. Only the host owns requests, file access, recovery and credentials.
use super::{Action, Session};
use crate::desk::{chat::theme::Palette, *};
use gpui_component::input::{Textarea, TextareaState};
use std::collections::HashMap;
use xingmang_account_service::image::{
    Asset, Capability, Quality, Request, Resolution, SizePolicy, Stage, capability,
};

mod composer;
mod gallery;
mod options;
mod review;
#[cfg(test)]
mod tests;

const MAX_REFERENCES: usize = 4;
const MAX_PROMPT: usize = 40_000;

enum Sheet {
    Models,
    Preview { source: bool, id: String },
    Stop { id: String, acknowledged: bool },
    Repeat { acknowledged: bool },
}

pub(in crate::desk) struct Panel {
    open: bool,
    sheet: Option<Sheet>,
    pub(super) prompt: Entity<TextareaState>,
    pub(super) width: Entity<InputState>,
    pub(super) height: Entity<InputState>,
    custom: bool,
    search: Entity<InputState>,
    scroll: ScrollHandle,
    list: ScrollHandle,
    model_page: usize,
    previews: HashMap<String, Arc<RenderImage>>,
    last: Option<Request>,
    _subscriptions: [Subscription; 4],
}

impl Panel {
    pub(in crate::desk) fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let prompt = cx.new(|c| {
            TextareaState::new(w, c)
                .soft_wrap(true)
                .auto_grow(3, 6)
                .submit_on_enter(true)
                .placeholder("描述画面、光线与构图，或说明想怎样修改参考图")
        });
        let axis = |placeholder: &'static str, w: &mut Window, cx: &mut Context<Desk>| {
            cx.new(|c| {
                InputState::new(w, c)
                    .placeholder(placeholder)
                    .validate(|s, _| s.len() <= 4 && s.bytes().all(|n| n.is_ascii_digit()))
            })
        };
        let width = axis("宽", w, cx);
        let height = axis("高", w, cx);
        let search = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("搜索模型或分组")
                .validate(|s, _| s.chars().count() <= 128)
        });
        let edits = cx.subscribe_in(&prompt, w, |s, input, event, w, c| {
            if &s.image_panel.prompt != input || !s.image_ready() || s.image_panel.composing(c) {
                return;
            }
            match event {
                InputEvent::Change => {
                    s.image_draft(w, c);
                    c.notify();
                }
                InputEvent::PressEnter {
                    secondary: false,
                    shift: false,
                } if input.read(c).focus_handle(c).is_focused(w) => {
                    s.submit_image(w, c);
                }
                _ => {}
            }
        });
        let axis_change = |field: &Entity<InputState>, w: &mut Window, cx: &mut Context<Desk>| {
            cx.subscribe_in(field, w, |s, field, event, w, c| {
                let p = &s.image_panel;
                if (&p.width == field || &p.height == field)
                    && s.image_ready()
                    && p.custom
                    && !p.composing(c)
                    && matches!(event, InputEvent::Change | InputEvent::PressEnter { .. })
                {
                    s.apply_image_size(w, c);
                    c.notify();
                }
            })
        };
        let axes = [axis_change(&width, w, cx), axis_change(&height, w, cx)];
        let filter = cx.subscribe_in(&search, w, |s, field, event, _, c| {
            if &s.image_panel.search == field && matches!(event, InputEvent::Change) {
                s.image_panel.model_page = 0;
                s.image_panel.list.scroll_to_item(0);
                c.notify();
            }
        });
        let [x, y] = axes;
        Self {
            open: false,
            sheet: None,
            prompt,
            width,
            height,
            search,
            custom: false,
            scroll: ScrollHandle::new(),
            list: ScrollHandle::new(),
            model_page: 0,
            previews: HashMap::new(),
            last: None,
            _subscriptions: [edits, x, y, filter],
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
                None => {
                    self.prompt.read(cx).is_composing()
                        || self.custom
                            && (self.width.read(cx).is_composing()
                                || self.height.read(cx).is_composing())
                }
            }
    }

    pub(in crate::desk) fn editing(&self, w: &Window, cx: &App) -> bool {
        let focused = |f: &Entity<InputState>| f.read(cx).focus_handle(cx).is_focused(w);
        self.open
            && match self.sheet {
                Some(Sheet::Models) => focused(&self.search),
                Some(_) => false,
                None => {
                    self.prompt.read(cx).focus_handle(cx).is_focused(w)
                        || self.custom && (focused(&self.width) || focused(&self.height))
                }
            }
    }

    fn clear_textures(&mut self, w: &mut Window) {
        for (_, texture) in self.previews.drain() {
            let _ = w.drop_image(texture);
        }
    }
}

impl Desk {
    fn image_visible(&self) -> bool {
        self.entry == Entry::Workspace
            && self.nav.page() == Page::Create
            && self.image_panel.open
            && !self.drawer
            && self.command.active.is_none()
    }

    fn image_ready(&self) -> bool {
        self.image_visible() && self.image_panel.sheet.is_none()
    }

    fn image_button(
        &self,
        p: Palette,
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        handler: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + Copy + 'static,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let field = self.image_panel.prompt.entity_id();
        let sheet = self.image_panel.sheet.as_ref().map(std::mem::discriminant);
        p.button(
            id,
            label,
            move |s, w, c| {
                let panel = &s.image_panel;
                if s.image_visible()
                    && !panel.composing(c)
                    && panel.prompt.entity_id() == field
                    && panel.sheet.as_ref().map(std::mem::discriminant) == sheet
                {
                    handler(s, w, c);
                }
            },
            cx,
        )
    }

    pub(in crate::desk) fn open_images(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.nav.page() != Page::Create || self.composing(cx) || self.image_panel.open {
            return;
        }
        self.leave_creation(w, cx);
        self.image_panel.open = true;
        self.images_active(true, w, cx);
        self.sync_image_previews(w);
        self.focus_image_prompt(w, cx);
        cx.notify();
    }

    pub(in crate::desk) fn leave_images(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.image_panel.open {
            return;
        }
        if self.image_panel.sheet.is_none() {
            self.image_draft(w, cx);
        }
        self.image_panel.sheet = None;
        self.image_panel.open = false;
        self.images_active(false, w, cx);
        self.image_panel.clear_textures(w);
        w.focus(&self.focus, cx);
        cx.notify();
    }

    pub(in crate::desk) fn reset_image_inputs(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let open = self.image_panel.open;
        self.image_panel.clear_textures(w);
        self.image_panel = Panel::new(w, cx);
        self.image_panel.open = open;
        cx.notify();
    }

    fn focus_image_prompt(&self, w: &mut Window, cx: &mut Context<Self>) {
        if self.image_ready() && !self.images.busy() {
            w.focus(&self.image_panel.prompt.read(cx).focus_handle(cx), cx);
        } else {
            w.focus(&self.focus, cx);
        }
    }

    fn close_image_sheet(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.image_panel.sheet = None;
        self.image_panel.list.set_offset(Point::default());
        self.focus_image_prompt(w, cx);
        cx.notify();
    }

    pub(in crate::desk) fn images_key(
        &mut self,
        e: &KeyDownEvent,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.image_visible()
            || self.image_panel.composing(cx)
            || e.keystroke.modifiers != Modifiers::default()
        {
            return false;
        }
        match e.keystroke.key.as_str() {
            "escape" => {
                if self.image_panel.sheet.is_some() {
                    self.close_image_sheet(w, cx);
                } else if self.image_panel.editing(w, cx) {
                    w.focus(&self.focus, cx);
                } else {
                    self.leave_images(w, cx);
                }
            }
            key @ ("left" | "right")
                if matches!(self.image_panel.sheet, Some(Sheet::Preview { .. })) =>
            {
                self.step_image_preview(key == "right", cx);
            }
            _ => return false,
        }
        cx.notify();
        true
    }
}
