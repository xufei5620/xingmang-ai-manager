//! Adapt the handoff's RecoveryTextField to the workbench's editor and
//! palette. Offline previews paint fixed labels, never editable secrets.
use super::*;
use gpui_component::input::InputContentType;

#[derive(IntoElement)]
pub(super) struct Field {
    label: &'static str,
    example: &'static str,
    input: Entity<InputState>,
    password: bool,
    editable: bool,
    busy: bool,
    style: AccountTheme,
}

impl Field {
    pub(super) fn new(
        desk: &Desk,
        label: &'static str,
        input: &Entity<InputState>,
        example: &'static str,
    ) -> Self {
        Self {
            label,
            example,
            input: input.clone(),
            password: false,
            editable: desk.account.editable(),
            busy: desk.account.busy,
            style: AccountTheme::new(desk.light),
        }
    }
    pub(super) fn password(mut self) -> Self {
        self.password = true;
        self
    }
    fn editor(&self) -> Input {
        let mut input = Input::new(&self.input)
            .aria_label(self.label)
            .appearance(false)
            .disabled(self.busy)
            .tab_index(0);
        if self.password {
            input = input.mask_toggle().content_type(InputContentType::Password);
        }
        Styled::h(input, px(34.))
            .w_full()
            .px(px(10.))
            .font_family(FONT)
            .text_size(px(14.))
            .text_color(rgb(self.style.text))
    }
}

impl RenderOnce for Field {
    fn render(self, w: &mut Window, cx: &mut App) -> impl IntoElement {
        if self.editable {
            let _watch =
                w.use_keyed_state(("recovery-field", self.input.entity_id()), cx, |_, c| {
                    c.observe(&self.input, |_, _, c| c.notify())
                });
        }
        let focused =
            self.editable && !self.busy && self.input.read(cx).focus_handle(cx).is_focused(w);
        let style = self.style;
        let focus = style.pick(0x2d4c80, 0xe3c285);
        let body = if self.editable {
            div().flex_1().min_w_0().child(self.editor())
        } else {
            div()
                .flex_1()
                .min_w_0()
                .px(px(10.))
                .text_size(px(14.))
                .text_color(rgb(style.muted))
                .truncate()
                .child(self.example)
        };
        let control = row()
            .w_full()
            .h(px(36.))
            .rounded(px(8.))
            .border_1()
            .border_color(rgb(if focused { focus } else { style.border }))
            .bg(rgb(style.pick(0xffffff, 0x13151a)))
            .when(self.busy, |d| d.opacity(0.55))
            .when(focused, |d| {
                d.shadow(vec![BoxShadow {
                    color: rgba(style.pick(0x2d4c8038, 0xe3c28555)).into(),
                    offset: point(px(0.), px(0.)),
                    blur_radius: px(0.),
                    spread_radius: px(3.),
                    inset: false,
                }])
            })
            .when(self.editable && !self.busy && !focused, |d| {
                d.hover(|d| d.border_color(rgb(style.pick(0x5a6779, 0x909095))))
            })
            .child(body);
        stack()
            .min_w_0()
            .w_full()
            .gap(px(6.))
            .child(
                div()
                    .text_color(rgb(style.detail))
                    .text_size(px(12.5))
                    .font_weight(FontWeight::MEDIUM)
                    .line_height(px(18.))
                    .child(self.label),
            )
            .child(control)
    }
}
