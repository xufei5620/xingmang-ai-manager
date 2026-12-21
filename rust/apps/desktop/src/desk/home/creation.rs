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
        #[derive(Clone, Copy)]
        enum EntryAction {
            Go(Target),
            Chat,
            Images,
            Movie,
            Story,
            Library,
        }
        let start = [
            (
                ElementId::from("create-blank"),
                I::FilePlus,
                "新建画布",
                "从空白画布开始",
                EntryAction::Go(Target::New),
            ),
            (
                ElementId::from(("create-entry", 0usize)),
                I::FolderOpen,
                "打开画布",
                "选择 .xmcanvas 文件",
                EntryAction::Go(Target::Open),
            ),
            (
                ElementId::from("create-chat"),
                I::MessagesSquare,
                "AI 对话",
                "发消息或继续对话",
                EntryAction::Chat,
            ),
        ];
        let media = [
            (
                ElementId::from("create-images"),
                I::WandSparkles,
                "生成图片",
                "描述想法，或上传参考图",
                EntryAction::Images,
            ),
            (
                ElementId::from("create-movie"),
                I::Clapperboard,
                "生成视频",
                "用文字或图片生成短片",
                EntryAction::Movie,
            ),
        ];
        let projects = [
            (
                ElementId::from("create-story"),
                I::Clapperboard,
                "分镜工作台",
                "编排镜头，分段生成视频",
                EntryAction::Story,
            ),
            (
                ElementId::from("create-assets"),
                I::FolderOpen,
                "素材库",
                "查找图片，整理标签和收藏",
                EntryAction::Library,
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
        let quick_row = |cards: &[(ElementId, I, &'static str, &'static str, EntryAction)]| {
            let modes = if modes_width < 620. {
                stack()
            } else {
                div().flex()
            };
            modes
                .w(px(modes_width))
                .gap(px(10.))
                .children(
                    cards
                        .iter()
                        .cloned()
                        .map(|(id, icon, title, body, action)| {
                            let entry = bare_action(
                                id,
                                move |s, w, c| match action {
                                    EntryAction::Go(target) => s.run(target, w, c),
                                    EntryAction::Chat => s.open_chat(w, c),
                                    EntryAction::Images => s.open_images(w, c),
                                    EntryAction::Movie => s.open_movie(w, c),
                                    EntryAction::Story => s.open_story(w, c),
                                    EntryAction::Library => s.open_assets(w, c),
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
                        }),
                )
        };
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
                            .note("从对话、图片或画布开始创作。")
                            .text_size(px(13.)),
                    ),
            )
            .child(
                stack()
                    .gap(px(10.))
                    .child(quick_row(&start))
                    .child(quick_row(&media))
                    .child(quick_row(&projects)),
            )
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
