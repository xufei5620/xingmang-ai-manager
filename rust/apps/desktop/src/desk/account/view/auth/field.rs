use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Field {
    Login,
    Email,
    Username,
    Password,
    Invite,
    Code,
    Factor,
    Backup,
}

#[derive(IntoElement)]
pub(super) struct FormField {
    kind: Field,
    label: &'static str,
    placeholder: &'static str,
    example: &'static str,
    style: Style,
    input: Entity<InputState>,
    first: Option<FocusHandle>,
    busy: bool,
    editable: bool,
    addon: Option<Stateful<Div>>,
}

impl FormField {
    pub(super) fn new(a: &Panel, kind: Field, style: Style, focus: &FocusHandle) -> Self {
        let f = &a.fields;
        let (input, label, placeholder, example) = match kind {
            Field::Login if a.realm == Realm::Legacy => {
                (&f.login, "注册邮箱", "输入历史账号的注册邮箱", SAMPLE_EMAIL)
            }
            Field::Login => (
                &f.login,
                "用户名或邮箱",
                "注册时填写的用户名或邮箱",
                SAMPLE_EMAIL,
            ),
            Field::Email => (&f.email, "邮箱", "常用邮箱（如 QQ 邮箱）", SAMPLE_EMAIL),
            Field::Username => (&f.username, "用户名", "最多 20 位", "preview"),
            Field::Password => (
                &f.password,
                "密码",
                if a.page == Screen::Register {
                    "8 至 20 位"
                } else {
                    "输入密码"
                },
                "••••••••",
            ),
            Field::Invite => (&f.invite, "邀请码", "邀请码或邀请链接", "未填写"),
            Field::Code => (&f.code, "验证码", "邮件里的 6 位验证码", "123456"),
            Field::Factor => (&f.factor, "验证码", "6 位数字", "123456"),
            Field::Backup => (&f.factor, "备用码", "备用码", "••••••••"),
        };
        Self {
            kind,
            label,
            placeholder,
            example,
            style,
            input: input.clone(),
            first: matches!(
                kind,
                Field::Login | Field::Email | Field::Factor | Field::Backup
            )
            .then(|| focus.clone()),
            busy: a.busy,
            editable: a.editable(),
            addon: None,
        }
    }

    pub(super) fn addon(mut self, addon: Stateful<Div>) -> Self {
        self.addon = Some(addon);
        self
    }

    fn invite_button(&self, expanded: Entity<bool>) -> Stateful<Div> {
        let input = self.input.clone();
        let editable = self.editable;
        let expand = move |w: &mut Window, c: &mut App| {
            expanded.update(c, |open, c| {
                *open = true;
                c.notify();
            });
            if editable {
                input.update(c, |f, c| f.focus(w, c));
            }
        };
        let button = row()
            .id("account-show-invite")
            .role(Role::Button)
            .rounded(px(4.))
            .when(!self.busy, |d| {
                let enter = expand.clone();
                d.tab_index(0)
                    .cursor_pointer()
                    .focus_visible(|d| d.shadow(self.style.ring()))
                    .on_key_down(move |e, w, c| {
                        if e.keystroke.modifiers == Modifiers::default()
                            && matches!(e.keystroke.key.as_str(), "space" | "enter")
                        {
                            enter(w, c);
                            c.stop_propagation();
                        }
                    })
                    .on_click(move |_, w, c| expand(w, c))
            });
        self.style.link(button, "有邀请码？")
    }

    // One native editor owns all edits (selection, IME, paste and Enter).
    // The slots only paint a masked representation, never a second copy of the code.
    fn slots(&self, focused: bool, cx: &App) -> Div {
        let style = self.style;
        let state = self.input.read(cx);
        let text = state.text();
        let count = if self.editable { text.len_chars() } else { 6 };
        let caret = text.byte_to_char_idx(state.cursor());
        let range = state.selected_range();
        let selected = text.byte_to_char_idx(range.start)..text.byte_to_char_idx(range.end);
        row()
            .w_full()
            .h(px(44.))
            .gap(px(8.))
            .children((0..6).map(|i| {
                let filled = i < count;
                let active = focused
                    && if selected.is_empty() {
                        i == caret.min(5)
                    } else {
                        selected.contains(&i)
                    };
                let mut slot = row()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .rounded(px(8.))
                    .border_1()
                    .justify_center()
                    .border_color(rgb(style.border()))
                    .bg(rgb(style.pick(0xf4f5f6, 0x292b31)))
                    .when(filled, |d| {
                        d.bg(rgb(style.pick(0xfcf7ed, 0x2a2720)))
                            .border_color(rgb(style.pick(0xaa8848, 0xbca06b)))
                            .text_size(px(18.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(if self.editable {
                                "•".to_owned()
                            } else {
                                (i + 1).to_string()
                            })
                    })
                    .when(active, |d| {
                        d.border_color(rgb(style.focus()))
                            .shadow(style.ring())
                            .when(!filled, |d| {
                                d.child(div().w(px(2.)).h(px(20.)).bg(rgb(style.focus())))
                            })
                    });
                if self.editable && !self.busy {
                    let input = self.input.clone();
                    slot = slot
                        .cursor_text()
                        .on_mouse_down(MouseButton::Left, move |_, w, c| {
                            w.prevent_default();
                            input.update(c, |f, c| {
                                f.focus(w, c);
                                let text = f.text();
                                let len = text.len_chars();
                                let from = text.char_to_byte_idx(i.min(len));
                                let to = text.char_to_byte_idx((i + 1).min(len));
                                f.set_selected_range(from..to, c);
                            });
                        });
                }
                slot
            }))
    }

    fn editor(&self) -> Input {
        use gpui_component::input::InputContentType;
        let mut input = Input::new(&self.input)
            .aria_label(self.label)
            .appearance(false)
            .disabled(self.busy)
            .tab_index(0);
        if self.kind == Field::Password {
            input = input.mask_toggle().content_type(InputContentType::Password);
        }
        Styled::h(input, px(34.))
            .w_full()
            .px(px(10.))
            .font_family(FONT)
            .text_size(px(14.))
            .text_color(rgb(self.style.text()))
    }
}

impl RenderOnce for FormField {
    fn render(self, w: &mut Window, cx: &mut App) -> impl IntoElement {
        let style = self.style;
        if self.kind == Field::Invite {
            let expanded =
                w.use_keyed_state(("account-invite", self.input.entity_id()), cx, |_, _| false);
            if !*expanded.read(cx) && self.input.read(cx).text().len_chars() == 0 {
                return row().child(self.invite_button(expanded));
            }
        }
        if self.editable {
            // Register once per field instance. A new form uses fresh inputs, and
            // waiting for registration policy can delay the first field's mount.
            let _watch = w.use_keyed_state(("auth-field", self.input.entity_id()), cx, |w, c| {
                self.input.update(c, |f, c| {
                    f.set_placeholder(self.placeholder, w, c);
                    if !self.busy && self.first.as_ref().is_some_and(|root| root.is_focused(w)) {
                        f.focus(w, c);
                    }
                });
                c.observe(&self.input, |_, _, c| c.notify())
            });
        }
        let state = self.input.read(cx);
        let focused = self.editable && !self.busy && state.focus_handle(cx).is_focused(w);
        let code = matches!(self.kind, Field::Code | Field::Factor);
        let label = row()
            .text_color(rgb(style.detail()))
            .text_size(px(12.5))
            .font_weight(FontWeight::MEDIUM)
            .line_height(px(18.))
            .child(self.label)
            .when(self.kind == Field::Invite, |d| {
                d.child(style.hint("选填").ml(px(8.)))
            })
            .when(code, |d| d.child(gap()).child(style.hint(self.placeholder)));
        let field = stack().w_full().gap(px(6.)).child(label);
        // A pasted overlong value must remain editable in full, never silently clipped.
        if code && state.text().len_chars() <= 6 && !state.is_composing() {
            let slots = self.slots(focused, cx);
            let control = div()
                .relative()
                .h(px(44.))
                .when(self.editable, |d| {
                    d.child(div().absolute().inset_0().opacity(0.).child(self.editor()))
                })
                .child(slots)
                .when(self.busy, |d| d.opacity(0.55));
            return field.child(control);
        }
        let body = if self.editable {
            div().flex_1().min_w_0().child(self.editor())
        } else {
            // The offline demo does not mount any editable credentials.
            div()
                .flex_1()
                .min_w_0()
                .px(px(10.))
                .text_size(px(14.))
                .text_color(rgb(style.muted()))
                .truncate()
                .child(self.example)
        };
        let control = row()
            .w_full()
            .h(px(36.))
            .rounded(px(8.))
            .border_1()
            .border_color(rgb(style.border()))
            .bg(rgb(style.pick(0xffffff, 0x13151a)))
            .when(self.busy, |d| d.opacity(0.55))
            .when(focused, |d| {
                d.border_color(rgb(style.focus())).shadow(style.ring())
            })
            .when(self.editable && !self.busy && !focused, |d| {
                d.hover(|d| d.border_color(rgb(style.pick(0x5a6779, 0x909095))))
            })
            .child(body)
            .when_some(self.addon, |d, button| d.child(button.mr(px(4.))));
        field.child(control)
    }
}
