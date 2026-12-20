use super::*;

impl HomeStyle {
    fn creation_card(self, view: Stateful<Div>) -> Stateful<Div> {
        view.role(Role::Button)
            .min_w_0()
            .rounded(px(13.))
            .bg(rgb(self.panel()))
            .border_1()
            .border_color(rgb(self.line()))
            .shadow(vec![
                BoxShadow::new(
                    px(0.),
                    px(1.),
                    rgba(self.pick(0x0d1f3a0a, 0x00000024)).into(),
                )
                .blur_radius(px(3.)),
            ])
            .hover(move |s| {
                s.bg(rgb(self.pick(0xfbf7ee, 0x232229)))
                    .border_color(rgb(self.pick(0xdfccaa, 0x67563a)))
            })
            .focus_visible(move |s| s.border_color(rgb(self.focus())))
    }
}

impl Desk {
    pub(in crate::desk) fn create(&self, width: f32, cx: &Context<Self>) -> Div {
        let theme = HomeStyle(self.light);
        // Keep the conversation and local canvas choices available together.
        let start = [
            (
                ElementId::from("create-blank"),
                I::FilePlus,
                "新建画布",
                "从空白画布开始",
                Some(Target::New),
            ),
            (
                ElementId::from(("create-entry", 0usize)),
                I::FolderOpen,
                "打开画布",
                "选择 .xmcanvas 文件",
                Some(Target::Open),
            ),
            (
                ElementId::from("create-chat"),
                I::MessagesSquare,
                "AI 对话",
                "发消息或继续对话",
                None,
            ),
        ];
        let advanced = [
            (
                ElementId::from("show-editor"),
                I::Layers,
                "创作工坊",
                "文字、图片和连线",
                "进入画布",
                Target::Canvas,
            ),
            (
                ElementId::from(("create-entry", 1usize)),
                I::FolderSearch,
                "项目文件夹",
                "浏览本机画布和备份",
                "按修改时间查看",
                Target::Projects,
            ),
            (
                ElementId::from(("create-entry", 2usize)),
                I::Import,
                "导入旧工程",
                ".xingcanvas 或工作流 JSON",
                "预览并打开副本",
                Target::Import,
            ),
        ];
        let modes_width = width.min(740.);
        let modes = if modes_width < 620. {
            stack()
        } else {
            div().flex()
        };
        let modes = modes
            .w(px(modes_width))
            .gap(px(10.))
            .children(start.into_iter().map(|(id, icon, title, body, target)| {
                let entry = bare_action(
                    id,
                    move |s, w, c| match target {
                        Some(target) => s.run(target, w, c),
                        None => s.open_chat(w, c),
                    },
                    cx,
                );
                theme
                    .creation_card(entry)
                    .aria_label(title)
                    .when(modes_width >= 620., |v| v.flex_1())
                    .px(px(14.))
                    .py(px(12.))
                    .gap(px(10.))
                    .child(theme.entry_icon(icon, 34.))
                    .child(
                        stack()
                            .gap(px(2.))
                            .min_w_0()
                            .child(theme.title(title, 14.))
                            .child(theme.note(body)),
                    )
            }));
        let cards_width = width.min(740.);
        let compact = cards_width < 620.;
        let cards = if compact { stack() } else { div().flex() };
        let cards = cards
            .w(px(cards_width))
            .gap(px(10.))
            .children(
                advanced
                    .into_iter()
                    .map(|(id, icon, title, body, note, target)| {
                        let text = stack()
                            .min_w_0()
                            .gap(px(4.))
                            .child(theme.title(title, 14.))
                            .child(theme.note(body).text_color(rgb(theme.detail())))
                            .child(theme.note(note));
                        let card = theme
                            .creation_card(bare_action(id, move |s, w, c| s.run(target, w, c), cx))
                            .aria_label(format!("{title}，{note}"))
                            .p(px(14.));
                        let arrow = glyph(I::ArrowUpRight, 15.).text_color(rgb(theme.muted()));
                        if compact {
                            card.gap(px(12.))
                                .child(theme.entry_icon(icon, 32.))
                                .child(text.flex_1())
                                .child(arrow)
                        } else {
                            card.flex_1()
                                .flex_col()
                                .items_start()
                                .gap(px(8.))
                                .child(
                                    row()
                                        .w_full()
                                        .justify_between()
                                        .child(theme.entry_icon(icon, 32.))
                                        .child(arrow),
                                )
                                .child(text)
                        }
                    }),
            );
        stack()
            .items_center()
            .text_color(rgb(theme.text()))
            .gap(px(18.))
            .pt(px(if compact { 4. } else { 24. }))
            .child(
                stack()
                    .items_center()
                    .gap(px(8.))
                    .child(branding::logo(44., !self.light))
                    .child(theme.title("今天想创作什么？", 18.).mt(px(4.)))
                    .child(
                        theme
                            .note("在这里对话，或在独立窗口中编辑无限画布。")
                            .text_size(px(13.)),
                    ),
            )
            .child(modes)
            .child(
                stack()
                    .items_center()
                    .gap(px(10.))
                    .mt(px(6.))
                    .child(theme.note("进阶创作"))
                    .child(cards),
            )
            .child(
                theme
                    .note("旧工程仅导入副本，部分工作流暂不支持。请保留原件。")
                    .max_w(px(cards_width)),
            )
    }
}
