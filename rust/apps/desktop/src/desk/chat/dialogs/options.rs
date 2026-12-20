use super::*;

const FIELDS: [(&str, &str); 6] = [
    ("温度", "0 至 2"),
    ("Top P", "0 至 1"),
    ("最大输出长度", "1 至 131072 的整数"),
    ("频率惩罚", "-2 至 2"),
    ("存在惩罚", "-2 至 2"),
    ("随机种子", "有符号整数"),
];

pub(in crate::desk::chat) struct Options {
    original: ParameterDraft,
    system: Entity<TextareaState>,
    numbers: [Entity<InputState>; 6],
    error: Option<&'static str>,
}

impl Options {
    fn new(original: ParameterDraft, w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let system = cx.new(|c| {
            TextareaState::new(w, c)
                .soft_wrap(true)
                .rows(3)
                .placeholder("可选，写下希望模型遵循的要求")
                .default_value(original.system_prompt.clone())
        });
        let values = [
            &original.temperature,
            &original.top_p,
            &original.max_tokens,
            &original.frequency_penalty,
            &original.presence_penalty,
            &original.seed,
        ];
        let numbers = std::array::from_fn(|i| {
            cx.new(|c| {
                InputState::new(w, c)
                    .placeholder(FIELDS[i].1)
                    .default_value(values[i].to_owned())
                    .validate(|s, _| s.len() <= 60)
            })
        });
        Self {
            original,
            system,
            numbers,
            error: None,
        }
    }

    pub(in crate::desk::chat) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.system.read(cx).focus_handle(cx).is_focused(w)
            || self
                .numbers
                .iter()
                .any(|f| f.read(cx).focus_handle(cx).is_focused(w))
    }

    pub(in crate::desk::chat) fn composing(&self, cx: &App) -> bool {
        self.system.read(cx).is_composing()
            || self.numbers.iter().any(|f| f.read(cx).is_composing())
    }

    fn draft(&self, cx: &App) -> ParameterDraft {
        // Preserve the workspace's page and conversation binding on the form.
        let mut result = self.original.clone();
        result.system_prompt = self.system.read(cx).value().to_string();
        [
            result.temperature,
            result.top_p,
            result.max_tokens,
            result.frequency_penalty,
            result.presence_penalty,
            result.seed,
        ] = self
            .numbers
            .each_ref()
            .map(|f| f.read(cx).value().to_string());
        result
    }

    pub(super) fn view(&self, p: Palette, cx: &Context<Desk>) -> Div {
        let editor = Textarea::new(&self.system)
            .aria_label("系统提示词")
            .w_full()
            .font_family(FONT)
            .text_size(px(13.))
            .text_color(rgb(p.text))
            .bg(rgb(p.input));
        stack()
            .w_full()
            .gap(px(9.))
            .child(heading("对话参数"))
            .child(p.note("留空使用模型默认值。参数只应用到当前对话。"))
            .child(p.note("系统提示词"))
            .child(editor)
            .children(self.numbers.iter().enumerate().map(|(i, field)| {
                row()
                    .w_full()
                    .gap(px(8.))
                    .flex_shrink_0()
                    .child(p.note(FIELDS[i].0).w(px(106.)))
                    .child(div().flex_1().min_w_0().child(p.input(field, FIELDS[i].0)))
            }))
            .when_some(self.error, |v, e| v.child(p.note(e).text_color(rgb(p.bad))))
            .child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(
                        p.action(
                            "chat-defaults",
                            "重置模型参数",
                            |s, w, c| {
                                if let Some(Sheet::Options(form)) = &mut s.chat.sheet {
                                    for field in &form.numbers {
                                        field.update(c, |f, c| f.set_value("", w, c));
                                    }
                                    form.error = None;
                                    c.notify();
                                }
                            },
                            cx,
                        )
                        .child("重置参数"),
                    )
                    .child(gap())
                    .child(Desk::cancel_button(p, cx))
                    .child(
                        p.primary()
                            .action("chat-apply", "应用参数", Desk::apply_options, cx)
                            .child("应用"),
                    ),
            )
    }
}

impl Desk {
    pub(in crate::desk::chat) fn show_options(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(ws) = self.conversation.workspace() else {
            return;
        };
        if self.conversation.offline() || ws.active().is_busy() || self.conversation.read_only() {
            return;
        }
        let options = Options::new(ws.parameter_draft(), w, cx);
        self.show_sheet(Sheet::Options(Box::new(options)), w, cx);
    }

    fn apply_options(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(Sheet::Options(form)) = &mut self.chat.sheet else {
            return;
        };
        let draft = form.draft(cx);
        if let Err(errors) = draft.parse() {
            form.error = errors.first().map(|e| e.message);
            cx.notify();
            return;
        }
        self.chat_action(Action::ApplyParameters(draft), w, cx);
        self.close_sheet(w, cx);
    }

    fn choose_chat_model(&mut self, name: &str, w: &mut Window, cx: &mut Context<Self>) {
        if self.chat_visible()
            && matches!(self.chat.sheet, Some(Sheet::Models))
            && !self.chat.composing(cx)
        {
            self.chat_action(Action::SetModel(name.to_owned()), w, cx);
            self.close_sheet(w, cx);
        }
    }

    pub(super) fn models_sheet(&self, p: Palette, cx: &Context<Self>) -> Div {
        let session = &self.conversation;
        let active = session.workspace().map(Workspace::active);
        let mut list = stack()
            .w_full()
            .gap(px(6.))
            .child(
                row()
                    .child(heading("选择模型"))
                    .child(gap())
                    .when(!session.models_busy(), |v| {
                        v.child(
                            p.action(
                                "chat-refresh-models",
                                "刷新模型",
                                |s, w, c| s.chat_action(Action::RefreshModels, w, c),
                                cx,
                            )
                            .child(glyph(I::RefreshCw, 14.))
                            .child("刷新模型"),
                        )
                    })
                    .when(session.models_busy(), |v| v.child(p.note("正在刷新…"))),
            )
            .when_some(session.model_hint(), |v, h| {
                v.child(p.note(h).text_color(rgb(p.warn)))
            });
        if session.models_busy() {
            return list;
        }
        for (section, group) in session.model_menu().into_iter().enumerate() {
            list = list.child(
                p.note(group.vendor)
                    .pt(px(9.))
                    .font_weight(FontWeight::SEMIBOLD),
            );
            for (index, item) in group.items.into_iter().enumerate() {
                // A late refresh can reorder the menu. Bind the name displayed
                // in this frame and have the session validate it again.
                let selected = active.is_some_and(|chat| chat.model == item.model);
                let click = item.model.to_owned();
                let key = click.clone();
                let option = row()
                    .id((SharedString::from(format!("chat-model-{section}")), index))
                    .focusable()
                    .tab_index(0)
                    .role(Role::Button)
                    .aria_label(item.label.to_owned())
                    .cursor_pointer()
                    .w_full()
                    .h(px(34.))
                    .px(px(10.))
                    .flex_shrink_0()
                    .rounded(px(7.))
                    .text_size(px(13.))
                    .when(selected, |v| v.bg(rgb(p.soft)).text_color(rgb(p.accent)))
                    .hover(move |s| s.bg(rgb(p.hover)))
                    .focus_visible(move |s| s.border_1().border_color(rgb(p.focus)))
                    .on_click(cx.listener(move |s, _, w, c| s.choose_chat_model(&click, w, c)))
                    .on_key_down(cx.listener(move |s, e: &KeyDownEvent, w, c| {
                        if e.keystroke.modifiers == Modifiers::default()
                            && matches!(e.keystroke.key.as_str(), "enter" | "space")
                        {
                            s.choose_chat_model(&key, w, c);
                            c.stop_propagation();
                        }
                    }))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .truncate()
                            .child(item.label.to_owned()),
                    )
                    .when(selected, |v| v.child(glyph(I::Check, 15.)));
                list = list.child(option);
            }
        }
        list
    }
}
