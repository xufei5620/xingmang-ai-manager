//! Appearance and responsive layout shared by the installation and configuration views.
use super::*;

const COMPACT_MAX_WIDTH: f32 = 740.0;
const MEDIUM_MAX_WIDTH: f32 = 920.0;
const TWO_COLUMN_MIN_WIDTH: f32 = 820.0;
const SINGLE_TILE_MAX_WIDTH: f32 = 460.0;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Tone {
    Neutral,
    Accent,
    Info,
    Ok,
    Warn,
    Bad,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ButtonKind {
    Primary,
    Secondary,
    Danger,
    Ghost,
    Link,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum StepState {
    Done,
    Active,
    Pending,
    Cancelling,
    Reverting,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum LayoutSize {
    /// Narrow panes such as the 760x490 window (`available` ~= 668px).
    Compact,
    /// Intermediate widths (`740px..=920px`).
    Medium,
    /// Standard 1220x816 and larger windows (`available` ~= 1000px).
    Wide,
}

impl LayoutSize {
    pub(super) fn from_width(width: f32) -> Self {
        if width < COMPACT_MAX_WIDTH {
            Self::Compact
        } else if width <= MEDIUM_MAX_WIDTH {
            Self::Medium
        } else {
            Self::Wide
        }
    }

    pub(super) fn is_compact(self) -> bool {
        self == Self::Compact
    }

    pub(super) fn two_columns(width: f32) -> bool {
        width >= TWO_COLUMN_MIN_WIDTH
    }

    pub(super) fn tile_columns(width: f32, count: usize) -> usize {
        if count <= 1 || width < SINGLE_TILE_MAX_WIDTH {
            1
        } else if width < TWO_COLUMN_MIN_WIDTH {
            count.min(2)
        } else {
            count.min(4)
        }
    }

    pub(super) fn card_padding(self) -> f32 {
        match self {
            Self::Compact => 14.0,
            Self::Medium => 16.0,
            Self::Wide => 18.0,
        }
    }

    pub(super) fn section_gap(self) -> f32 {
        match self {
            Self::Compact => 12.0,
            Self::Medium => 14.0,
            Self::Wide => 16.0,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct ToolsTheme {
    pub(super) light: bool,
    pub(super) surface: u32,
    pub(super) panel: u32,
    pub(super) well: u32,
    pub(super) subtle: u32,
    pub(super) hover: u32,
    pub(super) active: u32,
    pub(super) input_bg: u32,
    pub(super) border: u32,
    pub(super) border_hover: u32,
    pub(super) line: u32,
    pub(super) focus: u32,
    pub(super) track: u32,
    pub(super) text: u32,
    pub(super) detail: u32,
    pub(super) muted: u32,
    pub(super) gold: u32,
    pub(super) accent: u32,
    pub(super) accent_soft: u32,
    pub(super) accent_border: u32,
    pub(super) ok: u32,
    pub(super) ok_soft: u32,
    pub(super) warn: u32,
    pub(super) warn_soft: u32,
    pub(super) bad: u32,
    pub(super) bad_soft: u32,
    pub(super) info: u32,
    pub(super) info_soft: u32,
    pub(super) primary_start: u32,
    pub(super) primary_end: u32,
    pub(super) primary_hover: u32,
    pub(super) primary_ink: u32,
    pub(super) secondary_end: u32,
}

impl ToolsTheme {
    pub(super) fn new(light: bool) -> Self {
        let pick = |day, night| if light { day } else { night };
        Self {
            light,
            surface: pick(0xfbfaf6, 0x101116),
            panel: pick(0xffffff, 0x16181e),
            well: pick(0xf4f2ec, 0x1f222a),
            subtle: pick(0xf7f5ef, 0x13151b),
            hover: pick(0xeeeae2, 0x272a33),
            active: pick(0xf8efdf, 0x302b22),
            input_bg: pick(0xffffff, 0x12141a),
            border: pick(0x7c8695, 0x686c75),
            border_hover: pick(0x5a6779, 0x8c9099),
            line: pick(0xe6e8ed, 0x292b33),
            focus: pick(0x2d4c80, 0xe3c285),
            track: pick(0xe3e7ed, 0x31343d),
            text: pick(0x0d1f3a, 0xecedf0),
            detail: pick(0x46566e, 0xa9afba),
            muted: pick(0x5c6a80, 0x969da8),
            gold: pick(0xb8862f, 0xe3c285),
            accent: pick(0x7f5a1c, 0xeacf98),
            accent_soft: pick(0xf9f0df, 0x302d28),
            accent_border: pick(0xd9b87c, 0x615137),
            ok: pick(0x11683e, 0x78e3b3),
            ok_soft: pick(0xe7f5ee, 0x1a3028),
            warn: pick(0x8a3b0b, 0xf6b47c),
            warn_soft: pick(0xfdf0e4, 0x34261a),
            bad: pick(0x9f2424, 0xff9e9e),
            bad_soft: pick(0xfceaea, 0x361e21),
            info: pick(0x2a4878, 0xaec6ee),
            info_soft: pick(0xeaf0f9, 0x1e2838),
            primary_start: pick(0x203d69, 0xf0d7a1),
            primary_end: pick(0x0d1f3a, 0xd8b06a),
            primary_hover: pick(0x264879, 0xf5dfb0),
            primary_ink: pick(0xffffff, 0x17130b),
            secondary_end: pick(0xf8f6f1, 0x25272f),
        }
    }

    pub(super) fn pick(self, day: u32, night: u32) -> u32 {
        if self.light { day } else { night }
    }

    pub(super) fn tone_colors(self, tone: Tone) -> (u32, u32, u32) {
        match tone {
            Tone::Neutral => (self.detail, self.well, self.line),
            Tone::Accent => (self.accent, self.accent_soft, self.accent_border),
            Tone::Info => (self.info, self.info_soft, self.pick(0xc6d6ee, 0x354866)),
            Tone::Ok => (self.ok, self.ok_soft, self.pick(0xb5dfc8, 0x2b5743)),
            Tone::Warn => (self.warn, self.warn_soft, self.pick(0xebc9a8, 0x5c3e24)),
            Tone::Bad => (self.bad, self.bad_soft, self.pick(0xebbcbc, 0x633036)),
        }
    }

    pub(super) fn focus_ring(self) -> Vec<BoxShadow> {
        vec![BoxShadow {
            color: rgba(self.pick(0x2d4c8040, 0xe3c28558)).into(),
            offset: point(px(0.), px(0.)),
            blur_radius: px(0.),
            spread_radius: px(2.5),
            inset: false,
        }]
    }

    pub(super) fn card_shadow(self) -> Vec<BoxShadow> {
        vec![
            BoxShadow::new(
                px(0.),
                px(1.),
                rgba(self.pick(0x0d1f3a0c, 0x00000045)).into(),
            )
            .blur_radius(px(2.)),
            BoxShadow::new(
                px(0.),
                px(6.),
                rgba(self.pick(0x3c2d0f10, 0x00000034)).into(),
            )
            .blur_radius(px(16.))
            .spread_radius(px(-6.)),
        ]
    }

    fn control_shadow(self) -> Vec<BoxShadow> {
        vec![
            BoxShadow::new(
                px(0.),
                px(1.),
                rgba(self.pick(0x0d1f3a1c, 0x0000004a)).into(),
            )
            .blur_radius(px(2.)),
        ]
    }
    pub(super) fn card(self) -> Div {
        home::frame()
            .w_full()
            .min_w_0()
            .p(px(18.))
            .gap(px(12.))
            .border_color(rgb(self.line))
            .bg(rgb(self.panel))
            .text_color(rgb(self.text))
            .shadow(self.card_shadow())
    }

    pub(super) fn card_for(self, width: f32) -> Div {
        let size = LayoutSize::from_width(width);
        self.card()
            .p(px(size.card_padding()))
            .gap(px(if size.is_compact() { 10. } else { 12. }))
    }

    pub(super) fn subcard(self) -> Div {
        stack()
            .w_full()
            .min_w_0()
            .p(px(12.))
            .gap(px(8.))
            .rounded(px(10.))
            .border_1()
            .border_color(rgb(self.line))
            .bg(rgb(self.well))
            .text_color(rgb(self.text))
    }

    pub(super) fn code_box(self) -> Div {
        stack()
            .w_full()
            .min_w_0()
            .px(px(12.))
            .py(px(9.))
            .gap(px(4.))
            .rounded(px(8.))
            .border_1()
            .border_color(rgb(self.line))
            .bg(rgb(self.subtle))
            .text_color(rgb(self.text))
    }

    pub(super) fn divider(self) -> Div {
        rule().bg(rgb(self.line))
    }

    pub(super) fn inline_wrap(space: f32) -> Div {
        row().min_w_0().flex_wrap().items_center().gap(px(space))
    }

    pub(super) fn wrap_row(space: f32) -> Div {
        Self::inline_wrap(space).w_full()
    }

    pub(super) fn page_title(self, text: impl IntoElement) -> Div {
        div()
            .text_size(px(20.))
            .line_height(px(26.))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(self.text))
            .child(text)
    }

    pub(super) fn heading(self, text: impl IntoElement) -> Div {
        div()
            .text_size(px(16.))
            .line_height(px(22.))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(self.text))
            .child(text)
    }

    pub(super) fn title(self, text: impl IntoElement) -> Div {
        div()
            .text_size(px(14.))
            .line_height(px(20.))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(self.text))
            .child(text)
    }

    pub(super) fn body(self, text: impl IntoElement) -> Div {
        div()
            .min_w_0()
            .text_size(px(13.5))
            .line_height(px(20.))
            .text_color(rgb(self.text))
            .child(text)
    }

    pub(super) fn detail_text(self, text: impl IntoElement) -> Div {
        div()
            .min_w_0()
            .text_size(px(12.5))
            .line_height(px(18.))
            .text_color(rgb(self.detail))
            .child(text)
    }

    pub(super) fn note(self, text: impl IntoElement) -> Div {
        div()
            .min_w_0()
            .text_size(px(12.))
            .line_height(px(18.))
            .text_color(rgb(self.muted))
            .child(text)
    }

    pub(super) fn badge(self, text: impl IntoElement, tone: Tone) -> Div {
        let (fg, bg, border) = self.tone_colors(tone);
        row()
            .flex_shrink_0()
            .px(px(8.))
            .py(px(2.5))
            .rounded(px(6.))
            .border_1()
            .border_color(rgb(border))
            .bg(rgb(bg))
            .text_size(px(11.5))
            .line_height(px(16.))
            .font_weight(FontWeight::MEDIUM)
            .text_color(rgb(fg))
            .whitespace_nowrap()
            .child(text)
    }

    pub(super) fn section_header(
        self,
        icon: I,
        title: impl IntoElement,
        tag: Option<(&'static str, Tone)>,
    ) -> Div {
        Self::wrap_row(8.)
            .child(
                row()
                    .size(px(28.))
                    .flex_shrink_0()
                    .justify_center()
                    .rounded(px(8.))
                    .bg(rgb(self.accent_soft))
                    .border_1()
                    .border_color(rgb(self.accent_border))
                    .child(glyph(icon, 15.).text_color(rgb(self.accent))),
            )
            .child(self.heading(title))
            .child(gap())
            .when_some(tag, |d, (label, tone)| d.child(self.badge(label, tone)))
    }

    pub(super) fn tool_logo(self, tool: Tool, size: f32) -> Div {
        row()
            .size(px(size))
            .flex_shrink_0()
            .justify_center()
            .rounded(px(8.))
            .bg(rgb(self.panel))
            .border_1()
            .border_color(rgb(self.pick(0xe3e6ec, 0x34363f)))
            .child(branding::tool_icon(
                tool,
                (size * 0.62).round(),
                !self.light,
            ))
    }

    pub(super) fn banner(self, icon: I, tone: Tone, message: impl IntoElement) -> Div {
        let (fg, bg, border) = self.tone_colors(tone);
        row()
            .w_full()
            .min_w_0()
            .items_start()
            .gap(px(9.))
            .px(px(13.))
            .py(px(10.))
            .rounded(px(9.))
            .border_1()
            .border_color(rgb(border))
            .bg(rgb(bg))
            .text_color(rgb(fg))
            .child(
                div()
                    .pt(px(2.))
                    .flex_shrink_0()
                    .child(glyph(icon, 15.).text_color(rgb(fg))),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_size(px(12.5))
                    .line_height(px(18.))
                    .child(message),
            )
    }
    pub(super) fn path_preview(self, path_text: impl Into<SharedString>) -> Div {
        let value: SharedString = path_text.into();
        self.code_box().child(
            div()
                .w_full()
                .min_w_0()
                .text_size(px(12.5))
                .line_height(px(18.))
                .text_color(rgb(self.text))
                .child(value),
        )
    }

    pub(super) fn action(
        self,
        id: impl Into<ElementId>,
        handler: impl Fn(&mut Desk, &mut Window, &mut Context<Desk>) + Copy + 'static,
        cx: &Context<Desk>,
    ) -> Stateful<Div> {
        bare_action(id, handler, cx)
            .role(Role::Button)
            .text_color(rgb(self.text))
            .hover(move |s| s.bg(rgb(self.hover)).text_color(rgb(self.text)))
            .active(|s| s.opacity(0.84))
            .focus_visible(move |s| {
                s.bg(rgb(self.accent_soft))
                    .text_color(rgb(self.accent))
                    .shadow(self.focus_ring())
            })
    }

    pub(super) fn button(
        self,
        view: Stateful<Div>,
        icon: Option<I>,
        caption: impl IntoElement,
        kind: ButtonKind,
    ) -> Stateful<Div> {
        let icon_size = match kind {
            ButtonKind::Primary | ButtonKind::Secondary | ButtonKind::Danger => 15.,
            ButtonKind::Ghost | ButtonKind::Link => 14.,
        };
        let styled = match kind {
            ButtonKind::Primary => view
                .h(px(34.))
                .px(px(14.))
                .gap(px(6.))
                .justify_center()
                .rounded(px(8.))
                .text_size(px(13.))
                .font_weight(FontWeight::SEMIBOLD)
                .bg(linear_gradient(
                    180.,
                    linear_color_stop(rgb(self.primary_start), 0.),
                    linear_color_stop(rgb(self.primary_end), 1.),
                ))
                .text_color(rgb(self.primary_ink))
                .shadow(self.control_shadow())
                .hover(move |s| {
                    s.bg(rgb(self.primary_hover))
                        .text_color(rgb(self.primary_ink))
                })
                .focus_visible(move |s| {
                    s.bg(rgb(self.primary_hover))
                        .text_color(rgb(self.primary_ink))
                        .shadow(self.focus_ring())
                }),
            ButtonKind::Secondary => view
                .h(px(34.))
                .px(px(13.))
                .gap(px(6.))
                .justify_center()
                .rounded(px(8.))
                .border_1()
                .border_color(rgb(self.border))
                .bg(linear_gradient(
                    180.,
                    linear_color_stop(rgb(self.panel), 0.),
                    linear_color_stop(rgb(self.secondary_end), 1.),
                ))
                .text_size(px(13.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(rgb(self.text))
                .shadow(self.control_shadow())
                .hover(move |s| {
                    s.bg(rgb(self.hover))
                        .border_color(rgb(self.border_hover))
                        .text_color(rgb(self.text))
                })
                .focus_visible(move |s| {
                    s.bg(rgb(self.hover))
                        .border_color(rgb(self.focus))
                        .text_color(rgb(self.text))
                        .shadow(self.focus_ring())
                }),
            ButtonKind::Danger => {
                let (fg, bg, border) = self.tone_colors(Tone::Bad);
                let hover_bg = self.pick(0xf8dada, 0x47262b);
                view.h(px(34.))
                    .px(px(13.))
                    .gap(px(6.))
                    .justify_center()
                    .rounded(px(8.))
                    .border_1()
                    .border_color(rgb(border))
                    .bg(rgb(bg))
                    .text_size(px(13.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(fg))
                    .hover(move |s| {
                        s.bg(rgb(hover_bg))
                            .border_color(rgb(fg))
                            .text_color(rgb(fg))
                    })
                    .focus_visible(move |s| {
                        s.bg(rgb(hover_bg))
                            .border_color(rgb(fg))
                            .text_color(rgb(fg))
                            .shadow(self.focus_ring())
                    })
            }
            ButtonKind::Ghost => view
                .h(px(30.))
                .px(px(10.))
                .gap(px(6.))
                .justify_center()
                .rounded(px(7.))
                .text_size(px(12.5))
                .font_weight(FontWeight::MEDIUM)
                .text_color(rgb(self.detail))
                .hover(move |s| s.bg(rgb(self.hover)).text_color(rgb(self.text)))
                .focus_visible(move |s| {
                    s.bg(rgb(self.accent_soft))
                        .text_color(rgb(self.accent))
                        .shadow(self.focus_ring())
                }),
            ButtonKind::Link => view
                .h(px(28.))
                .px(px(8.))
                .gap(px(5.))
                .justify_center()
                .rounded(px(6.))
                .text_size(px(12.5))
                .font_weight(FontWeight::MEDIUM)
                .text_color(rgb(self.info))
                .hover(move |s| s.bg(rgb(self.info_soft)).text_color(rgb(self.info)))
                .focus_visible(move |s| {
                    s.bg(rgb(self.info_soft))
                        .text_color(rgb(self.info))
                        .shadow(self.focus_ring())
                }),
        };
        styled
            .when_some(icon, |d, ic| d.child(glyph(ic, icon_size)))
            .child(caption)
    }

    pub(super) fn control(
        self,
        id: impl Into<ElementId>,
        handler: impl Fn(&mut Desk, &mut Window, &mut Context<Desk>) + Copy + 'static,
        icon: Option<I>,
        caption: impl IntoElement,
        kind: ButtonKind,
        cx: &Context<Desk>,
    ) -> Stateful<Div> {
        self.button(self.action(id, handler, cx), icon, caption, kind)
    }

    pub(super) fn segment_group(self) -> Div {
        row()
            .flex_wrap()
            .p(px(3.))
            .gap(px(3.))
            .rounded(px(9.))
            .border_1()
            .border_color(rgb(self.line))
            .bg(rgb(self.well))
    }

    pub(super) fn segment(self, view: Stateful<Div>, selected: bool) -> Stateful<Div> {
        let active_bg = self.pick(0xffffff, 0x353842);
        view.h(px(28.))
            .px(px(11.))
            .justify_center()
            .rounded(px(6.))
            .text_size(px(12.5))
            .aria_selected(selected)
            .when(selected, |d| {
                d.bg(rgb(active_bg))
                    .border_1()
                    .border_color(rgb(self.accent_border))
                    .text_color(rgb(self.text))
                    .font_weight(FontWeight::SEMIBOLD)
                    .shadow(self.control_shadow())
                    .hover(move |s| s.bg(rgb(active_bg)).text_color(rgb(self.text)))
                    .focus_visible(move |s| {
                        s.bg(rgb(active_bg))
                            .border_color(rgb(self.focus))
                            .text_color(rgb(self.text))
                            .shadow(self.focus_ring())
                    })
            })
            .when(!selected, |d| {
                d.text_color(rgb(self.detail))
                    .hover(move |s| s.bg(rgb(self.hover)).text_color(rgb(self.text)))
                    .focus_visible(move |s| {
                        s.bg(rgb(self.accent_soft))
                            .text_color(rgb(self.accent))
                            .shadow(self.focus_ring())
                    })
            })
    }

    pub(super) fn choice_row(self, view: Stateful<Div>, selected: bool) -> Stateful<Div> {
        let base_bg = if selected { self.active } else { self.subtle };
        let base_border = if selected {
            self.accent_border
        } else {
            self.line
        };
        let hover_bg = if selected {
            self.pick(0xf4e6cc, 0x3a3428)
        } else {
            self.hover
        };
        let hover_border = if selected { self.gold } else { self.border };
        view.w_full()
            .min_w_0()
            .px(px(12.))
            .py(px(10.))
            .gap(px(10.))
            .rounded(px(9.))
            .border_1()
            .border_color(rgb(base_border))
            .bg(rgb(base_bg))
            .text_color(rgb(self.text))
            .aria_selected(selected)
            .hover(move |s| {
                s.bg(rgb(hover_bg))
                    .border_color(rgb(hover_border))
                    .text_color(rgb(self.text))
            })
            .focus_visible(move |s| {
                s.bg(rgb(hover_bg))
                    .border_color(rgb(self.focus))
                    .text_color(rgb(self.text))
                    .shadow(self.focus_ring())
            })
    }

    pub(super) fn disabled_row(self) -> Div {
        row()
            .w_full()
            .min_w_0()
            .px(px(12.))
            .py(px(10.))
            .gap(px(10.))
            .rounded(px(9.))
            .border_1()
            .border_color(rgb(self.line))
            .bg(rgb(self.well))
            .text_color(rgb(self.muted))
    }

    pub(super) fn input_field(self, label: &'static str, state: &Entity<InputState>) -> InputField {
        InputField {
            label,
            state: state.clone(),
            theme: self,
        }
    }

    pub(super) fn field_shell(self, focused: bool) -> Div {
        row()
            .w_full()
            .min_w_0()
            .rounded(px(8.))
            .border_1()
            .border_color(rgb(if focused { self.focus } else { self.border }))
            .bg(rgb(self.input_bg))
            .when(focused, |d| d.shadow(self.focus_ring()))
            .when(!focused, |d| {
                d.hover(move |s| s.border_color(rgb(self.border_hover)))
            })
    }

    pub(super) fn progress_bar(self, ratio: f32, tone: Tone) -> Div {
        let clamped = ratio.clamp(0.0, 1.0);
        let fill_color = self.tone_colors(tone).0;
        div()
            .w_full()
            .h(px(6.))
            .rounded_full()
            .overflow_hidden()
            .bg(rgb(self.track))
            .when(clamped > 0.0, |bar| {
                bar.child(
                    div()
                        .h_full()
                        .w(relative(clamped))
                        .rounded_full()
                        .bg(rgb(fill_color)),
                )
            })
    }

    pub(super) fn progress_indeterminate(self, tone: Tone) -> Div {
        let (_, tint_bg, border) = self.tone_colors(tone);
        div()
            .w_full()
            .h(px(6.))
            .rounded_full()
            .overflow_hidden()
            .border_1()
            .border_color(rgb(border))
            .bg(rgb(tint_bg))
    }

    pub(super) fn step_bar(
        self,
        steps: impl IntoIterator<Item = (&'static str, StepState)>,
    ) -> Div {
        row()
            .w_full()
            .min_w_0()
            .flex_wrap()
            .gap(px(6.))
            .children(steps.into_iter().map(|(label, state)| {
                let (bar, text, strong) = match state {
                    StepState::Done => (self.ok, self.ok, false),
                    StepState::Active => (self.info, self.text, true),
                    StepState::Pending => (self.track, self.muted, false),
                    StepState::Cancelling => (self.warn, self.warn, true),
                    StepState::Reverting => (self.bad, self.bad, true),
                };
                stack()
                    .flex_1()
                    .min_w(px(60.))
                    .gap(px(4.))
                    .child(div().w_full().h(px(4.)).rounded_full().bg(rgb(bar)))
                    .child(
                        div()
                            .text_size(px(12.))
                            .line_height(px(16.))
                            .text_color(rgb(text))
                            .when(strong, |d| d.font_weight(FontWeight::SEMIBOLD))
                            .child(label),
                    )
            }))
    }
}
#[derive(IntoElement)]
pub(super) struct InputField {
    label: &'static str,
    state: Entity<InputState>,
    theme: ToolsTheme,
}

impl RenderOnce for InputField {
    fn render(self, w: &mut Window, cx: &mut App) -> impl IntoElement {
        let theme = self.theme;
        let _watch =
            w.use_keyed_state(("tools-input-field", self.state.entity_id()), cx, |_, c| {
                c.observe(&self.state, |_, _, c| c.notify())
            });
        let focused = self.state.read(cx).focus_handle(cx).is_focused(w);
        let editor = Styled::h(
            Input::new(&self.state)
                .aria_label(self.label)
                .appearance(false)
                .tab_index(0),
            px(34.),
        )
        .w_full()
        .px(px(10.))
        .font_family(FONT)
        .text_size(px(13.5))
        .text_color(rgb(theme.text));
        let shell = theme
            .field_shell(focused)
            .h(px(36.))
            .child(div().flex_1().min_w_0().child(editor));
        stack()
            .w_full()
            .min_w_0()
            .gap(px(6.))
            .when(!self.label.is_empty(), |d| {
                d.child(
                    theme
                        .detail_text(self.label)
                        .font_weight(FontWeight::MEDIUM),
                )
            })
            .child(shell)
    }
}
#[cfg(test)]
pub(super) fn luminance(hex: u32) -> f64 {
    let channel = |shift: u32| -> f64 {
        let srgb = ((hex >> shift) & 0xff) as f64 / 255.0;
        if srgb <= 0.03928 {
            srgb / 12.92
        } else {
            ((srgb + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0)
}

#[cfg(test)]
pub(super) fn contrast_ratio(a: u32, b: u32) -> f64 {
    let la = luminance(a);
    let lb = luminance(b);
    let (hi, lo) = if la >= lb { (la, lb) } else { (lb, la) };
    (hi + 0.05) / (lo + 0.05)
}

#[cfg(test)]
mod tests {
    use super::{
        ACTIVE, BORDER, CARD, LayoutSize, NIGHT, RAIL, ROLL, Tone, ToolsTheme, contrast_ratio,
        luminance,
    };

    #[test]
    fn light_and_dark_palettes_are_distinct_and_light_has_no_dark_surfaces() {
        let light = ToolsTheme::new(true);
        let dark = ToolsTheme::new(false);
        assert_ne!(light, dark);
        assert!(light.light && !dark.light);

        let legacy_dark = [NIGHT, CARD, RAIL, ACTIVE, ROLL, BORDER, 0x253044];
        let light_surfaces = [
            light.surface,
            light.panel,
            light.well,
            light.subtle,
            light.hover,
            light.active,
            light.input_bg,
            light.track,
            light.accent_soft,
            light.ok_soft,
            light.warn_soft,
            light.bad_soft,
            light.info_soft,
        ];
        for color in light_surfaces {
            assert!(
                !legacy_dark.contains(&color),
                "light surface matched legacy dark constant: {color:#08x}"
            );
            assert!(
                luminance(color) >= 0.72,
                "light surface is too dark: {color:#08x} (lum={:.3})",
                luminance(color)
            );
        }

        for color in [
            dark.surface,
            dark.panel,
            dark.well,
            dark.subtle,
            dark.input_bg,
        ] {
            assert!(
                luminance(color) <= 0.05,
                "dark surface is too bright: {color:#08x} (lum={:.3})",
                luminance(color)
            );
        }
    }

    #[test]
    fn text_controls_and_tones_meet_wcag_contrast_in_both_themes() {
        for light in [true, false] {
            let t = ToolsTheme::new(light);
            assert!(contrast_ratio(t.text, t.panel) >= 12.0);
            assert!(contrast_ratio(t.text, t.well) >= 10.0);
            assert!(contrast_ratio(t.text, t.subtle) >= 10.0);
            assert!(contrast_ratio(t.detail, t.panel) >= 4.5);
            assert!(contrast_ratio(t.muted, t.panel) >= 4.5);
            assert!(contrast_ratio(t.border, t.input_bg) >= 3.0);
            assert!(contrast_ratio(t.primary_ink, t.primary_start) >= 7.0);
            assert!(contrast_ratio(t.primary_ink, t.primary_end) >= 7.0);

            for tone in [
                Tone::Neutral,
                Tone::Accent,
                Tone::Info,
                Tone::Ok,
                Tone::Warn,
                Tone::Bad,
            ] {
                let (fg, bg, _) = t.tone_colors(tone);
                assert!(
                    contrast_ratio(fg, bg) >= 4.5,
                    "tone {tone:?} contrast too low in light={light}: {:.2}",
                    contrast_ratio(fg, bg)
                );
            }
        }
    }

    #[test]
    fn responsive_breakpoints_cover_narrow_medium_and_wide_windows() {
        // 760x490 window -> available width 668px
        let compact = LayoutSize::from_width(668.0);
        assert_eq!(compact, LayoutSize::Compact);
        assert!(!LayoutSize::two_columns(668.0));
        assert_eq!(LayoutSize::tile_columns(668.0, 4), 2);
        assert_eq!(LayoutSize::tile_columns(400.0, 4), 1);

        let medium = LayoutSize::from_width(844.0);
        assert_eq!(medium, LayoutSize::Medium);
        assert!(LayoutSize::two_columns(844.0));
        assert_eq!(LayoutSize::tile_columns(844.0, 4), 4);

        // 1220x816 and large windows -> available width clamped to 1000px
        let wide = LayoutSize::from_width(1000.0);
        assert_eq!(wide, LayoutSize::Wide);
        assert!(LayoutSize::two_columns(1000.0));
        assert_eq!(LayoutSize::tile_columns(1000.0, 4), 4);
        assert!(compact.card_padding() < wide.card_padding());
    }
}
