//! Workspace-ui Dawn / Obsidian surfaces and chat column measurements.
use super::*;

#[derive(Clone, Copy)]
enum ButtonTone {
    Neutral,
    Primary,
    Danger,
}

#[derive(Clone, Copy)]
pub(in crate::desk) struct Palette {
    tone: ButtonTone,
    pub light: bool,
    pub bg: u32,
    pub rail: u32,
    pub panel: u32,
    pub input: u32,
    pub hover: u32,
    pub text: u32,
    pub detail: u32,
    pub muted: u32,
    pub line: u32,
    pub border: u32,
    pub focus: u32,
    pub accent: u32,
    pub soft: u32,
    pub primary: u32,
    pub ink: u32,
    pub user: u32,
    pub user_line: u32,
    pub warn: u32,
    pub bad: u32,
    pub error_bg: u32,
}

impl Palette {
    pub fn new(light: bool) -> Self {
        let pick = |day, night| if light { day } else { night };
        Self {
            light,
            tone: ButtonTone::Neutral,
            bg: pick(0xfbf9f6, 0x101116),
            rail: pick(0xf4f0e8, 0x15161c),
            panel: pick(0xffffff, 0x16181e),
            input: pick(0xffffff, 0x13151a),
            hover: pick(0xeee9e0, 0x252831),
            text: pick(0x0d1f3a, 0xecedf0),
            detail: pick(0x46566e, 0xa9afba),
            muted: pick(0x56647a, 0x969da8),
            line: pick(0xe6e8ed, 0x292b33),
            border: pick(0x7c8695, 0x707278),
            focus: pick(0x2d4c80, 0xe3c285),
            accent: pick(0x7f5a1c, 0xeacf98),
            soft: pick(0xf9f0df, 0x302d28),
            primary: pick(0x0d1f3a, 0xd8b06a),
            ink: pick(0xffffff, 0x17130b),
            user: pick(0xf6eee0, 0x2a261f),
            user_line: pick(0xdec79b, 0x5c4f39),
            warn: pick(0x8a3b0b, 0xf6b47c),
            bad: pick(0x9f2424, 0xff9e9e),
            error_bg: pick(0xfcecec, 0x331d1f),
        }
    }

    pub fn note(self, text: impl IntoElement) -> Div {
        small(text).text_color(rgb(self.muted)).line_height(px(18.))
    }

    pub fn input(self, field: &Entity<InputState>, label: &'static str) -> Input {
        Styled::h(Input::new(field).aria_label(label), px(34.))
            .w_full()
            .font_family(FONT)
            .text_size(px(13.))
            .text_color(rgb(self.text))
            .bg(rgb(self.input))
            .rounded(px(7.))
    }

    // Shared visual treatment. The owner supplies the page and input guards.
    pub fn button(
        self,
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        handler: impl Fn(&mut Desk, &mut Window, &mut Context<Desk>) + Copy + 'static,
        cx: &Context<Desk>,
    ) -> Stateful<Div> {
        // GPUI requires each interaction style to be registered only once.
        let button = bare_action(id, handler, cx)
            .role(Role::Button)
            .aria_label(label)
            .gap(px(5.))
            .h(px(30.))
            .px(px(8.))
            .text_size(px(12.5))
            .justify_center()
            .text_color(rgb(self.detail));
        let (button, bg, text, focus) = match self.tone {
            ButtonTone::Neutral => (button, self.hover, self.text, self.focus),
            ButtonTone::Primary => (
                button
                    .bg(rgb(self.primary))
                    .text_color(rgb(self.ink))
                    .px(px(13.))
                    .font_weight(FontWeight::SEMIBOLD),
                if self.light { 0x203d69 } else { 0xf0d7a1 },
                self.ink,
                self.ink,
            ),
            ButtonTone::Danger => (
                button
                    .bg(rgb(0xae2727))
                    .text_color(rgb(0xffffff))
                    .px(px(13.))
                    .font_weight(FontWeight::SEMIBOLD),
                0x8c1919,
                0xffffff,
                0xffffff,
            ),
        };
        button
            .hover(move |v| v.bg(rgb(bg)).text_color(rgb(text)))
            .focus_visible(move |v| v.border_1().border_color(rgb(focus)))
    }

    pub(super) fn action(
        self,
        id: impl Into<ElementId>,
        label: &'static str,
        handler: impl Fn(&mut Desk, &mut Window, &mut Context<Desk>) + Copy + 'static,
        cx: &Context<Desk>,
    ) -> Stateful<Div> {
        self.button(
            id,
            label,
            move |s, w, c| {
                if s.chat_visible() && !s.chat.composing(c) {
                    handler(s, w, c);
                }
            },
            cx,
        )
    }

    pub(super) fn icon(
        self,
        id: impl Into<ElementId>,
        icon: I,
        label: &'static str,
        handler: impl Fn(&mut Desk, &mut Window, &mut Context<Desk>) + Copy + 'static,
        cx: &Context<Desk>,
    ) -> Stateful<Div> {
        self.action(id, label, handler, cx)
            .px(px(0.))
            .w(px(30.))
            .tooltip(move |w, c| Tooltip::new(label).build(w, c))
            .child(glyph(icon, 16.))
    }

    pub fn primary(self) -> Self {
        Self {
            tone: ButtonTone::Primary,
            ..self
        }
    }

    pub fn danger(self) -> Self {
        Self {
            tone: ButtonTone::Danger,
            ..self
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Layout {
    pub narrow: bool,
    pub short: bool,
    pub docked: bool,
    pub side: f32,
    pub pad: f32,
    pub pane: f32,
    pub width: f32,
}

impl Layout {
    pub fn new(width: f32, height: f32, collapsed: bool, drawer: bool) -> Self {
        let narrow = width < 860.;
        let docked = !narrow && !collapsed && !drawer;
        let side = if narrow || drawer {
            (width - 48.).clamp(224., 278.)
        } else if width >= 1360. {
            252.
        } else {
            236.
        };
        let pane = width - if docked { side } else { 0. };
        Self {
            narrow,
            short: height < 640.,
            docked,
            side,
            pane,
            width,
            pad: if pane < 600. { 12. } else { 24. },
        }
    }

    pub fn messages(self) -> f32 {
        (self.pane - self.pad * 2.).min(684.)
    }

    pub fn composer(self) -> f32 {
        (self.pane - self.pad * 2.).min(740.)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn drawer_preserves_editor_width_on_small_windows() {
        let compact = Layout::new(696., 490., false, false);
        assert!(compact.narrow && compact.short && !compact.docked);
        assert_eq!(compact.pane, 696.);
        for width in [320., 696., 800., 859., 860., 1020., 1400.] {
            for collapsed in [false, true] {
                let layout = Layout::new(width, 720., collapsed, false);
                let used = if layout.docked { layout.side } else { 0. };
                assert!(used + layout.composer() + 2. * layout.pad <= width);
                assert!(layout.messages() <= layout.composer());
            }
        }
    }
}
