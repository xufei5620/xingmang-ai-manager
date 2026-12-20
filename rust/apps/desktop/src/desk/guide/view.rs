use super::*;
use gpui_component::text::TextView;
use model::Step;

fn marked(text: &'static str, words: &[String], colors: Colors) -> StyledText {
    let hit = HighlightStyle {
        color: Some(rgb(colors.pick(0x4c3108, 0xffe9af)).into()),
        background_color: Some(rgb(colors.pick(0xffe5a3, 0x66491a)).into()),
        font_weight: Some(FontWeight::SEMIBOLD),
        ..Default::default()
    };
    StyledText::new(text).with_highlights(
        model::hits(text, words)
            .into_iter()
            .map(|range| (range, hit)),
    )
}

fn tag(text: impl IntoElement, colors: Colors) -> Div {
    colors
        .note(text)
        .rounded(px(6.))
        .px(px(8.))
        .py(px(2.))
        .bg(rgb(colors.soft()))
        .text_color(rgb(colors.gold()))
}

fn button(view: Stateful<Div>, colors: Colors) -> Stateful<Div> {
    colors
        .interactive(view)
        .gap(px(6.))
        .px(px(10.))
        .py(px(7.))
        .min_w_0()
        .border_1()
        .border_color(rgb(colors.line()))
        .bg(rgb(colors.panel()))
        .focus_visible(move |s| s.border_color(rgb(colors.accent())))
}

fn icon(category: Category) -> I {
    match category {
        Category::All => I::BookOpen,
        Category::Start => I::Zap,
        Category::Tools => I::Layers,
        Category::Account => I::CircleUserRound,
        Category::Trouble => I::MessagesSquare,
    }
}

fn action_label(destination: Destination) -> &'static str {
    use Destination::*;
    match destination {
        Home => "前往首页",
        Account => "打开个人中心",
        Keys => "查看密钥管理",
        Usage => "查看用量账单",
        Inspect => "前往检查页",
        Create => "前往创作",
        Chat => "打开聊天",
        Canvas => "进入画布",
        Records => "查看记录",
        Extensions => "查看插件和技能",
        Remote => "查看遥控",
        Support => "联系客服",
        Backups => "查看配置备份",
        Version => "查看版本更新",
        Privacy => "查看隐私数据",
    }
}

impl Desk {
    pub(in crate::desk) fn guide(&self, width: f32, cx: &Context<Self>) -> Div {
        let c = Colors(self.light);
        let root = stack().gap(px(16.)).text_color(rgb(c.text())).min_w_0();
        if self.guide.practice || self.guide.article.is_some() {
            let back = button(
                bare_action(
                    "tutorial-back",
                    |s, w, c| {
                        s.guide_back(w, c);
                    },
                    cx,
                ),
                c,
            )
            .track_focus(&self.guide.back)
            .child(glyph(I::ChevronLeft, 15.))
            .child("全部教程");
            let root = root.child(row().gap(px(10.)).child(back).child(c.note("Esc 返回目录")));
            if let Some(article) = &self.guide.article {
                let top = -self.scrolls[Page::Guide as usize].offset().y;
                return root
                    .relative()
                    .child(self.article_view(article, width, cx))
                    .when(top > px(154.), |d| {
                        d.child(self.guide_progress(article, width, top, cx))
                    });
            }
            return root.child(self.practice_view(width, cx));
        }
        let list = &self.guide.directory;
        let title = row()
            .justify_between()
            .gap(px(8.))
            .child(heading("教程"))
            .child(
                button(
                    bare_action("tutorial-open-guide", |s, w, c| s.guide_practice(w, c), cx),
                    c,
                )
                .track_focus(&self.guide.start)
                .child(glyph(I::BookOpen, 15.))
                .child("打开新手引导"),
            );
        let input = Styled::h(
            Input::new(&self.guide.input)
                .aria_label("搜索教程")
                .cleanable(true)
                .prefix(glyph(I::Search, 15.).text_color(rgb(c.detail()))),
            px(36.),
        )
        .w_full()
        .font_family(FONT)
        .rounded(px(9.))
        .text_size(px(13.));
        let filters = row()
            .flex_wrap()
            .gap(px(5.))
            .children(Category::ALL.into_iter().map(|category| {
                let active = list.category == category;
                let label = format!("{}  {}", category.label(), list.counts[category as usize]);
                c.interactive(bare_action(
                    ("tutorial-group", category as usize),
                    move |s, w, c| s.guide_filter(category, w, c),
                    cx,
                ))
                .aria_label(if active {
                    format!("{label}，已选择")
                } else {
                    label.clone()
                })
                .rounded(px(18.))
                .px(px(10.))
                .py(px(7.))
                .text_color(rgb(if active { c.gold() } else { c.detail() }))
                .when(active, |d| {
                    d.font_weight(FontWeight::SEMIBOLD).bg(rgb(c.soft()))
                })
                .child(label)
            }));
        let controls = if width >= 812. {
            row()
                .justify_between()
                .gap(px(12.))
                .child(filters)
                .child(div().w(px(252.)).child(input))
        } else {
            stack().gap(px(10.)).child(input).child(filters)
        };
        let root = root.child(title).child(controls);
        if list.visible.is_empty() {
            return root.child(
                c.card()
                    .py(px(32.))
                    .px(px(12.))
                    .items_center()
                    .gap(px(10.))
                    .child(glyph(I::Search, 24.).text_color(rgb(c.gold())))
                    .child(heading("未找到相关教程"))
                    .child(c.note("请尝试其他关键词，或直接咨询客服。"))
                    .child(
                        row()
                            .flex_wrap()
                            .justify_center()
                            .gap(px(8.))
                            .child(
                                button(
                                    bare_action(
                                        "tutorial-clear",
                                        |s, w, c| {
                                            s.set_guide_query("", w, c);
                                            s.focus_guide_search(w, c);
                                        },
                                        cx,
                                    ),
                                    c,
                                )
                                .child("清除搜索"),
                            )
                            .child(
                                button(
                                    go("tutorial-contact-support", Target::Page(Page::Help), cx),
                                    c,
                                )
                                .child("联系客服"),
                            ),
                    ),
            );
        }
        let columns = if width >= 892. {
            3
        } else if width >= 584. {
            2
        } else {
            1
        };
        let cell_width = (width - 12. * (columns - 1) as f32) / columns as f32;
        let mut cards = &list.visible[..];
        let mut grid = stack().gap(px(12.));
        if list.category == Category::All && list.words.is_empty() {
            grid = grid.child(self.guide_card(cards[0], true, width, cx));
            cards = &cards[1..];
        }
        root.child(grid.children(cards.chunks(columns).map(|chunk| {
            div().flex().items_stretch().gap(px(12.)).children(
                chunk
                    .iter()
                    .map(|&i| self.guide_card(i, false, cell_width, cx)),
            )
        })))
    }

    fn guide_card(
        &self,
        index: usize,
        lead: bool,
        width: f32,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let c = Colors(self.light);
        let list = &self.guide.directory;
        let topic = &list.topics[index];
        let card = self.guide.progress.card(topic);
        let active = self.guide.progress.completed(topic);
        let label = format!("{}，{}，{}", topic.title, card.text, card.action);
        let compact = width < 342.;
        let text = |t| marked(t, &list.words, c);
        let header = row()
            .gap(px(8.))
            .text_size(px(12.5))
            .text_color(rgb(c.gold()))
            .child(glyph(icon(topic.category), 16.))
            .child(if lead {
                "新手入门"
            } else {
                topic.category.label()
            })
            .when(active == topic.steps.len(), |d| {
                d.child(glyph(I::CircleCheck, 15.))
            });
        let copy = stack()
            .gap(px(7.))
            .min_w_0()
            .flex_grow(1.)
            .child(header)
            .child(
                div()
                    .text_size(px(if lead { 18. } else { 15. }))
                    .line_height(px(23.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(text(topic.title)),
            )
            .child(c.note(text(topic.lead)).line_height(px(20.)));
        let progress = row().gap(px(4.)).children((0..topic.steps.len()).map(|i| {
            div()
                .flex_1()
                .h(px(3.))
                .rounded(px(2.))
                .bg(rgb(if i < active { c.accent() } else { c.line() }))
        }));
        let next = row()
            .gap(px(5.))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(c.gold()))
            .child(card.action)
            .child(glyph(I::ArrowRight, 14.));
        let footer = stack()
            .gap(px(9.))
            .when(lead && !compact, |d| d.w(px(170.)))
            .when(active > 0, |d| d.child(progress))
            .child(
                row()
                    .justify_between()
                    .gap(px(4.))
                    .child(c.note(card.text))
                    .child(next),
            );
        button(
            bare_action(
                format!("tutorial-topic-{}", topic.id),
                move |s, w, c| s.guide_open(index, true, w, c),
                cx,
            ),
            c,
        )
        .track_focus(&self.guide.cards[index])
        .aria_label(label)
        .w(px(width))
        .rounded(px(13.))
        .p(px(if compact { 14. } else { 18. }))
        .gap(px(14.))
        .when(!lead || compact, |d| d.flex_col().items_stretch())
        .when(lead, |d| {
            d.bg(rgb(c.pick(0xfff9ef, 0x25231e)))
                .border_color(rgb(c.pick(0xe8d6af, 0x564832)))
        })
        .when_some(
            self.guide.return_to.as_ref().filter(|(i, _)| *i == index),
            |d, (_, anchor)| d.anchor_scroll(Some(anchor.clone())),
        )
        .child(copy)
        .child(footer)
    }

    fn practice_view(&self, width: f32, cx: &Context<Self>) -> Div {
        let c = Colors(self.light);
        let back = if cfg!(target_os = "macos") {
            "⌘ + ["
        } else {
            "Alt + ←"
        };
        let steps = [
            (
                I::Layers,
                "编辑第一张画布",
                "进入画布后，按 T 插入文本、I 插入图像。拖动卡片右边的圆点可以连接下一步。再次连接可断开。",
                "进入画布",
                Target::Canvas,
            ),
            (
                I::ImagePlus,
                "裁剪一张图",
                "在画布中选中图片节点，载入示例原图，打开裁剪与宫格切片。拖动金色角点调整大小，完成后可撤销。",
                "进入画布",
                Target::Canvas,
            ),
            (
                I::FolderOpen,
                "保存与恢复",
                "先保存到新的 .xmcanvas 文件，再编辑并保存一次。项目文件夹里能找到上次的备份。打开备份后请另存。",
                "查看文件夹",
                Target::Projects,
            ),
            (
                I::Activity,
                "准备常用工具",
                "在首页选择命令行工具，在安装与配置页试装或练习填写设置。预览区独立保存。检查页只核对本机入口。",
                "查看检查页",
                Target::Page(Page::Inspect),
            ),
            (
                I::MessagesSquare,
                "查找对话",
                "在记录页打开内置示例，输入关键词。勾选正文搜索后，匹配范围会扩展到已载入的消息。",
                "查看记录",
                Target::Page(Page::History),
            ),
        ];
        stack()
            .gap(px(12.))
            .child(heading("上手指南"))
            .child(
                row().flex_wrap().gap(px(12.)).children(
                    [
                        (HOTKEY, "搜索工作台"),
                        (back, "返回上一页"),
                        ("/", "画布内查看快捷键"),
                    ]
                    .into_iter()
                    .map(|(key, tip)| row().gap(px(6.)).child(tag(key, c)).child(c.note(tip))),
                ),
            )
            .children(steps.into_iter().enumerate().map(
                |(i, (icon, title, desc, label, target))| {
                    c.card()
                        .p(px(16.))
                        .gap(px(12.))
                        .when(width > 526., |d| d.flex_row().items_center())
                        .when(width > 750., |d| {
                            d.child(glyph(icon, 22.).text_color(rgb(c.gold())))
                        })
                        .child(
                            stack()
                                .min_w_0()
                                .when(width > 526., |d| d.flex_1())
                                .gap(px(6.))
                                .child(settings::label(format!("{}   {title}", i + 1)))
                                .child(c.note(desc)),
                        )
                        .child(
                            button(go(("lesson", i), target, cx), c)
                                .child(glyph(I::ArrowUpRight, 15.))
                                .child(label),
                        )
                },
            ))
    }

    fn guide_progress(
        &self,
        article: &Article,
        width: f32,
        top: Pixels,
        cx: &Context<Self>,
    ) -> Div {
        let c = Colors(self.light);
        let topic = &self.guide.directory.topics[article.index];
        let count = format!("第 {} 步，共 {} 步", article.current + 1, topic.steps.len());
        row()
            .absolute()
            .top(top - px(16.))
            .w_full()
            .h(px(43.))
            .occlude()
            .rounded(px(10.))
            .px(px(5.))
            .gap(px(9.))
            .border_1()
            .border_color(rgb(c.line()))
            .bg(rgb(c.panel()))
            .child(
                button(
                    bare_action(
                        "tutorial-progress-back",
                        |s, w, c| {
                            s.guide_back(w, c);
                        },
                        cx,
                    ),
                    c,
                )
                .child(glyph(I::ChevronLeft, 14.))
                .child("返回目录"),
            )
            .child(c.note(count))
            .when(width >= 440., |d| {
                d.child(
                    c.note(topic.steps[article.current].title)
                        .flex_1()
                        .min_w_0()
                        .truncate(),
                )
            })
            .when(width >= 608., |d| {
                d.children(topic.steps.iter().enumerate().map(|(i, step)| {
                    c.interactive(bare_action(
                        ("tutorial-dot", i),
                        move |s, w, c| s.guide_jump(i, w, c),
                        cx,
                    ))
                    .aria_label(format!("第 {} 步，{}", i + 1, step.title))
                    .size(px(26.))
                    .justify_center()
                    .rounded(px(13.))
                    .when(i == article.current, |v| {
                        v.bg(rgb(c.soft())).text_color(rgb(c.gold()))
                    })
                    .child((i + 1).to_string())
                }))
            })
    }

    fn article_view(&self, article: &Article, width: f32, cx: &Context<Self>) -> Div {
        let c = Colors(self.light);
        let topic = &self.guide.directory.topics[article.index];
        let words = &self.guide.directory.words;
        let total = topic.steps.len();
        let done = self.guide.progress.completed(topic);
        let (previous, next) = self.guide.directory.neighbors(article.index);
        let header = stack()
            .gap(px(10.))
            .min_w_0()
            .child(
                row()
                    .gap(px(10.))
                    .flex_wrap()
                    .child(tag(topic.category.label(), c))
                    .child(c.note(format!("{total} 步，约 {} 分钟", topic.minutes))),
            )
            .child(heading(marked(topic.title, words, c)).line_height(px(26.)))
            .child(
                c.note(marked(topic.lead, words, c))
                    .text_size(px(14.))
                    .line_height(px(22.)),
            )
            .child(
                row()
                    .flex_wrap()
                    .gap(px(6.))
                    .children(topic.steps.iter().enumerate().map(|(i, step)| {
                        button(
                            bare_action(
                                ("tutorial-step", i),
                                move |s, w, c| s.guide_jump(i, w, c),
                                cx,
                            ),
                            c,
                        )
                        .max_w_full()
                        .aria_label(format!("第 {} 步，{}", i + 1, step.title))
                        .when(i == article.current, |d| {
                            d.bg(rgb(c.soft())).text_color(rgb(c.gold()))
                        })
                        .child(format!("{}", i + 1))
                        .child(div().min_w_0().child(step.title))
                    })),
            );
        let scroll = self.scrolls[Page::Guide as usize].clone();
        let tracking = article.tracking.clone();
        let weak = cx.weak_entity();
        let steps = stack()
            .gap(px(12.))
            .children(
                topic
                    .steps
                    .iter()
                    .enumerate()
                    .map(|(i, step)| self.step_view(article, step, i, width, cx)),
            )
            .on_children_prepainted(move |bounds, w, cx| {
                let current = Position {
                    top: f32::from(-scroll.offset().y),
                    extent: f32::from(scroll.max_offset().y),
                    height: f32::from(scroll.bounds().size.height),
                };
                let previous = tracking.last.replace(Some(current));
                let viewport = scroll.bounds().top();
                let tops = bounds
                    .iter()
                    .map(|b| f32::from(b.top() - viewport))
                    .collect::<Vec<_>>();
                let Some(movement) = current.movement(previous, tracking.requested.take(), &tops)
                else {
                    return;
                };
                let weak = weak.clone();
                let tracking = tracking.clone();
                w.defer(cx, move |w, cx| {
                    let _ = weak.update(cx, |s, c| {
                        if !s.in_guide(c) {
                            return;
                        }
                        let Some(a) = &mut s.guide.article else {
                            return;
                        };
                        if !Rc::ptr_eq(&tracking, &a.tracking) {
                            return;
                        }
                        match movement {
                            Movement::Seek(top) => {
                                tracking.last.set(None);
                                s.scrolls[Page::Guide as usize].set_offset(point(px(0.), -px(top)));
                                c.notify();
                            }
                            Movement::Read { step, completed } => {
                                if a.current != step {
                                    a.current = step;
                                    c.notify();
                                }
                                let index = a.index;
                                if let Some(done) = completed {
                                    s.guide_advance(index, done, w, c);
                                }
                            }
                        }
                    });
                });
            });
        let mut page = stack().gap(px(16.)).min_w_0().child(header).child(steps);
        if !topic.reminders.is_empty() {
            page = page.child(
                c.card()
                    .gap(px(6.))
                    .p(px(14.))
                    .child(settings::label("使用前请留意"))
                    .children(
                        topic
                            .reminders
                            .iter()
                            .map(|&text| c.note(marked(text, words, c))),
                    ),
            );
        }
        let end = row()
            .flex_wrap()
            .gap(px(8.))
            .justify_between()
            .child(
                button(
                    bare_action(
                        "tutorial-footer-back",
                        |s, w, c| {
                            s.guide_back(w, c);
                        },
                        cx,
                    ),
                    c,
                )
                .child(glyph(I::ChevronLeft, 14.))
                .child("返回目录"),
            )
            .when(done < total, |d| {
                let index = article.index;
                d.child(
                    button(
                        bare_action(
                            "tutorial-complete",
                            move |s, w, c| {
                                if s.in_guide(c)
                                    && s.guide.article.as_ref().is_some_and(|a| a.index == index)
                                {
                                    s.guide_advance(index, total, w, c);
                                }
                            },
                            cx,
                        ),
                        c,
                    )
                    .child(glyph(I::Check, 14.))
                    .child("标记为已读"),
                )
            })
            .when(done >= total, |d| d.child(tag("已全部完成", c)));
        let nav = if width < 680. { stack() } else { row() };
        page.child(end)
            .child(
                nav.gap(px(8.))
                    .when_some(previous, |d, i| {
                        d.child(self.guide_neighbor(i, false, width, cx))
                    })
                    .when_some(next, |d, i| {
                        d.child(self.guide_neighbor(i, true, width, cx))
                    }),
            )
            .child(
                row()
                    .gap(px(10.))
                    .flex_wrap()
                    .child(c.note("还有疑问？"))
                    .child(
                        button(go("tutorial-support", Target::Page(Page::Help), cx), c)
                            .child(glyph(I::MessagesSquare, 15.))
                            .child("联系客服"),
                    ),
            )
    }

    fn guide_neighbor(
        &self,
        index: usize,
        next: bool,
        width: f32,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let c = Colors(self.light);
        let (id, label, icon) = if next {
            ("tutorial-next", "下一篇", I::ArrowRight)
        } else {
            ("tutorial-prev", "上一篇", I::ArrowLeft)
        };
        let topic = &self.guide.directory.topics[index];
        button(
            bare_action(id, move |s, w, c| s.guide_open(index, false, w, c), cx),
            c,
        )
        .when(width >= 680., |d| d.flex_1())
        .px(px(14.))
        .py(px(10.))
        .child(glyph(icon, 15.).text_color(rgb(c.gold())))
        .child(
            stack()
                .min_w_0()
                .gap(px(3.))
                .child(c.note(label))
                .child(div().line_height(px(19.)).child(topic.title)),
        )
    }

    fn step_view(
        &self,
        article: &Article,
        step: &Step,
        i: usize,
        width: f32,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let c = Colors(self.light);
        let topic = &self.guide.directory.topics[article.index];
        let words = &self.guide.directory.words;
        let copy = |t| marked(t, words, c);
        let action = step.destination;
        let mut body = c
            .card()
            .gap(px(12.))
            .p(px(if width < 414. { 12. } else { 18. }))
            .when(article.current == i, |d| {
                d.border_color(rgb(c.pick(0xdfc897, 0x665339)))
            })
            .child(
                row()
                    .gap(px(9.))
                    .child(tag(format!("{}/{}", i + 1, topic.steps.len()), c))
                    .child(
                        settings::label(copy(step.title))
                            .flex_1()
                            .min_w_0()
                            .text_size(px(15.)),
                    ),
            )
            .child(
                div()
                    .text_size(px(14.))
                    .line_height(px(23.))
                    .child(copy(step.detail)),
            );
        if let Some(example) = step.example {
            let copied = article.copied == Some(i);
            body = body.child(
                stack()
                    .p(px(12.))
                    .gap(px(8.))
                    .rounded(px(9.))
                    .bg(rgb(c.pick(0xf6f5f1, 0x21242b)))
                    .child(
                        row()
                            .justify_between()
                            .flex_wrap()
                            .gap(px(5.))
                            .child(c.note(if topic.id == "start" {
                                "第一条消息"
                            } else {
                                "示例"
                            }))
                            .child(
                                button(
                                    bare_action(
                                        format!("tutorial-{}-copy-{i}", topic.id),
                                        move |s, _, c| s.guide_copy(i, c),
                                        cx,
                                    ),
                                    c,
                                )
                                .child(glyph(if copied { I::Check } else { I::Copy }, 14.))
                                .child(if copied {
                                    "已复制"
                                } else {
                                    "复制示例"
                                }),
                            ),
                    )
                    .child(
                        TextView::markdown(
                            format!("tutorial-{}-example-{i}", topic.id),
                            example.replace('\n', "  \n"),
                        )
                        .selectable(true)
                        .text_size(px(14.)),
                    )
                    .child(c.note("也可以选中示例文字，手动复制。")),
            );
        }
        let mut notes = stack().gap(px(6.));
        for (n, &(title, detail)) in step.extra.iter().enumerate() {
            let open = article.expanded.contains(&(i, n));
            let expand = c
                .interactive(bare_action(
                    format!("tutorial-{}-note-{i}-{n}", topic.id),
                    move |s, _, c| s.guide_toggle(i, n, c),
                    cx,
                ))
                .aria_label(format!(
                    "{}，{}",
                    title,
                    if open { "已展开" } else { "已收起" }
                ))
                .py(px(6.))
                .px(px(5.))
                .gap(px(6.))
                .min_w_0()
                .child(
                    glyph(
                        if open {
                            I::ChevronDown
                        } else {
                            I::ChevronRight
                        },
                        15.,
                    )
                    .text_color(rgb(c.gold())),
                )
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .line_height(px(20.))
                        .child(copy(title)),
                );
            notes = notes.child(expand);
            if open {
                notes = notes.child(
                    c.note(copy(detail))
                        .pl(px(26.))
                        .pr(px(6.))
                        .pb(px(4.))
                        .line_height(px(21.)),
                );
            }
        }
        if !step.extra.is_empty() {
            body = body.child(notes);
        }
        body.child(
            row().child(
                button(
                    bare_action(
                        format!("tutorial-{}-action-{i}", topic.id),
                        move |s, w, c| s.guide_action(action, w, c),
                        cx,
                    ),
                    c,
                )
                .child(action_label(action))
                .child(glyph(I::ArrowUpRight, 15.)),
            ),
        )
        .id(("tutorial-step-body", i))
    }
}
