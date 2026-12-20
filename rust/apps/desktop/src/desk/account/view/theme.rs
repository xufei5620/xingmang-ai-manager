//! Account surfaces follow the same two palettes as the signed-out dialogs.
//! Keep the independent canvas theme out of the bill and its read-only receipt.
use super::*;
use xingmang_account_service::details::UsageStatus;

#[derive(Clone, Copy)]
pub struct AccountTheme {
    pub text: u32,
    pub detail: u32,
    pub muted: u32,
    pub panel: u32,
    pub well: u32,
    pub line: u32,
    pub border: u32,
    pub track: u32,
    pub gold: u32,
    pub number: u32,
    pub accent: u32,
    pub soft: u32,
    pub ok: u32,
    pub warn: u32,
    pub bad: u32,
    pub info: u32,
    light: bool,
}

impl AccountTheme {
    pub fn new(light: bool) -> Self {
        let pick = |day, night| if light { day } else { night };
        Self {
            light,
            text: pick(0x0d1f3a, 0xecedf0),
            detail: pick(0x46566e, 0xa9afba),
            muted: pick(0x5c6a80, 0x969da8),
            panel: pick(0xffffff, 0x16181e),
            well: pick(0xf4f5f6, 0x22242b),
            line: pick(0xe8ebef, 0x292b32),
            border: pick(0x7c8695, 0x707278),
            track: pick(0xe3e7ed, 0x31343d),
            gold: pick(0xb8862f, 0xe3c285),
            number: pick(0x0d1f3a, 0xf3dfb4),
            accent: pick(0x7f5a1c, 0xeacf98),
            soft: pick(0xf9f0df, 0x302d28),
            ok: pick(0x11683e, 0x78e3b3),
            warn: pick(0x8a3b0b, 0xf6b47c),
            bad: pick(0x9f2424, 0xff9e9e),
            info: pick(0x2a4878, 0xaec6ee),
        }
    }

    pub fn pick(self, day: u32, night: u32) -> u32 {
        if self.light { day } else { night }
    }

    pub fn note(self, content: impl IntoElement) -> Div {
        small(content)
            .text_color(rgb(self.muted))
            .line_height(px(18.))
    }

    pub fn title(self, content: impl IntoElement) -> Div {
        div()
            .text_color(rgb(self.text))
            .text_size(px(14.))
            .line_height(px(20.))
            .font_weight(FontWeight::SEMIBOLD)
            .child(content)
    }

    pub fn divider(self) -> Div {
        rule().bg(rgb(self.line))
    }

    pub fn amount_card(self) -> Div {
        panel(self)
            .border_color(rgb(self.pick(0xe4d3b4, 0x534839)))
            .bg(linear_gradient(
                135.,
                linear_color_stop(rgb(self.pick(0xfcf6e9, 0x292620)), 0.),
                linear_color_stop(rgb(self.panel), 0.68),
            ))
    }

    pub fn button(
        self,
        button: Stateful<Div>,
        icon: I,
        label: &'static str,
        primary: bool,
    ) -> Stateful<Div> {
        button
            .gap(px(7.))
            .h(px(34.))
            .px(px(13.))
            .justify_center()
            .rounded(px(7.))
            .text_size(px(13.))
            .font_weight(FontWeight::MEDIUM)
            .when(primary, |d| {
                d.bg(linear_gradient(
                    180.,
                    linear_color_stop(rgb(self.pick(0x203d69, 0xf0d7a1)), 0.),
                    linear_color_stop(rgb(self.pick(0x0d1f3a, 0xd8b06a)), 1.),
                ))
                .text_color(rgb(self.pick(0xffffff, 0x17130b)))
            })
            .when(!primary, |d| {
                d.border_1()
                    .border_color(rgb(self.border))
                    .bg(linear_gradient(
                        180.,
                        linear_color_stop(rgb(self.panel), 0.),
                        linear_color_stop(rgb(self.pick(0xf8f6f1, 0x25272f)), 1.),
                    ))
                    .text_color(rgb(self.text))
            })
            .child(glyph(icon, 15.))
            .child(label)
    }

    pub fn segment(self, button: Stateful<Div>, selected: bool) -> Stateful<Div> {
        button
            .h(px(28.))
            .px(px(10.))
            .rounded(px(6.))
            .text_size(px(13.))
            .text_color(rgb(self.detail))
            .aria_selected(selected)
            .when(selected, |d| {
                d.bg(rgb(self.pick(0xffffff, 0x393b42)))
                    .text_color(rgb(self.text))
                    .font_weight(FontWeight::SEMIBOLD)
                    .shadow(vec![
                        BoxShadow::new(
                            px(0.),
                            px(1.),
                            rgba(self.pick(0x0d1f3a20, 0x00000060)).into(),
                        )
                        .blur_radius(px(3.)),
                    ])
            })
    }

    pub fn segments(self) -> Div {
        row()
            .p(px(3.))
            .gap(px(2.))
            .rounded(px(9.))
            .bg(rgb(self.well))
    }

    pub fn status(self, state: UsageStatus) -> u32 {
        match state {
            UsageStatus::Success => self.ok,
            UsageStatus::FailedCharged | UsageStatus::FailedFree | UsageStatus::FailedUnknown => {
                self.warn
            }
            _ => self.info,
        }
    }
}
