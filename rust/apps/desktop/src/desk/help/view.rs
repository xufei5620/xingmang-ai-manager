use super::*;

#[derive(Clone, Copy)]
struct Colors {
    page: u32,
    panel: u32,
    well: u32,
    field: u32,
    text: u32,
    detail: u32,
    line: u32,
    gold: u32,
    soft: u32,
    ok: u32,
    error: u32,
    primary: u32,
    primary_end: u32,
    ink: u32,
}

impl Colors {
    fn new(light: bool) -> Self {
        let pick = |day, night| if light { day } else { night };
        Self {
            page: pick(0xfbf9f6, 0x101116),
            panel: pick(0xffffff, 0x16181e),
            well: pick(0xf5f5f6, 0x212329),
            field: pick(0xffffff, 0x101116),
            text: pick(0x0d1f3a, 0xecedf0),
            detail: pick(0x46566e, 0xa9afba),
            line: pick(0xe5e7eb, 0x2a2b33),
            gold: pick(0x7f5a1c, 0xeacf98),
            soft: pick(0xf8efdf, 0x302c2a),
            ok: pick(0x11683e, 0x78e3b3),
            error: pick(0x9f2424, 0xff9e9e),
            primary: pick(0x203d69, 0xf0d7a1),
            primary_end: pick(0x0d1f3a, 0xd8b06a),
            ink: pick(0xffffff, 0x17130b),
        }
    }

    fn note(self, text: impl IntoElement) -> Div {
        small(text)
            .line_height(px(18.))
            .text_color(rgb(self.detail))
    }

    fn card(self) -> Div {
        stack()
            .min_w_0()
            .p(px(16.))
            .gap(px(12.))
            .rounded(px(14.))
            .bg(rgb(self.panel))
            .border_1()
            .border_color(rgb(self.line))
    }

    fn action(self, button: Stateful<Div>) -> Stateful<Div> {
        button
            .text_color(rgb(self.text))
            .hover(move |s| s.bg(rgb(self.well)).text_color(rgb(self.text)))
            .focus_visible(move |s| s.bg(rgb(self.soft)).text_color(rgb(self.gold)))
    }

    fn step(self, number: &'static str, title: &'static str) -> Div {
        row()
            .gap(px(8.))
            .child(
                row()
                    .size(px(22.))
                    .justify_center()
                    .rounded(px(11.))
                    .text_size(px(12.))
                    .font_weight(FontWeight::BOLD)
                    .bg(rgb(self.soft))
                    .text_color(rgb(self.gold))
                    .child(number),
            )
            .child(strong(title))
    }

    fn copy_button(
        self,
        button: Stateful<Div>,
        label: &'static str,
        copied: bool,
    ) -> Stateful<Div> {
        button
            .h(px(35.))
            .w(px(122.))
            .justify_center()
            .text_size(px(13.))
            .font_weight(FontWeight::SEMIBOLD)
            .bg(linear_gradient(
                180.,
                linear_color_stop(rgb(self.primary), 0.),
                linear_color_stop(rgb(self.primary_end), 1.),
            ))
            .text_color(rgb(self.ink))
            .hover(move |s| s.bg(rgb(self.primary)).text_color(rgb(self.ink)))
            .focus_visible(move |s| {
                s.bg(rgb(self.primary_end))
                    .text_color(rgb(self.ink))
                    .border_1()
                    .border_color(rgb(self.gold))
            })
            .when(copied, |v| v.bg(rgb(self.ok)))
            .child(glyph(if copied { I::Check } else { I::Copy }, 15.))
            .child(if copied { "已复制" } else { label })
    }
}

fn strong(text: &'static str) -> Div {
    div()
        .text_size(px(13.5))
        .font_weight(FontWeight::SEMIBOLD)
        .child(text)
}

impl Desk {
    pub(super) fn feedback_content(&self, width: f32, cx: &Context<Self>) -> Div {
        let colors = Colors::new(self.light);
        let tabs = row()
            .gap(px(6.))
            .border_b_1()
            .border_color(rgb(colors.line))
            .children([(false, "留言反馈"), (true, "检查摘要")].into_iter().map(
                |(preview, title)| {
                    let selected = self.help.preview == preview;
                    colors
                        .action(interactive(
                            ("feedback-tab", usize::from(preview)),
                            move |s, w, c| s.feedback_tab(preview, w, c),
                            cx,
                        ))
                        .px(px(10.))
                        .h(px(36.))
                        .rounded(px(4.))
                        .text_color(rgb(if selected { colors.gold } else { colors.detail }))
                        .when(selected, |v| {
                            v.border_b_1()
                                .border_color(rgb(colors.gold))
                                .font_weight(FontWeight::SEMIBOLD)
                        })
                        .child(title)
                },
            ));
        let main = if self.help.preview {
            self.report_preview(colors, cx)
        } else {
            self.feedback_form(colors, cx)
        };
        let side = self.feedback_side(colors, cx);
        let columns = if width >= 710. {
            row()
                .items_start()
                .gap(px(14.))
                .child(main.flex_1())
                .child(side.w(px(((width - 14.) * 0.4).max(260.))).flex_shrink_0())
        } else {
            stack()
                .gap(px(14.))
                .child(main.w_full())
                .child(side.w_full())
        };
        stack()
            .min_w_0()
            .gap(px(12.))
            .text_size(px(13.5))
            .text_color(rgb(colors.text))
            .bg(rgb(colors.page))
            .child(heading("反馈与客服").text_size(px(22.)))
            .child(tabs)
            .child(columns)
    }

    fn feedback_form(&self, colors: Colors, cx: &Context<Self>) -> Div {
        let form = &self.help;
        let kinds = row()
            .gap(px(2.))
            .p(px(3.))
            .rounded(px(8.))
            .bg(rgb(colors.well))
            .children(Kind::ALL.into_iter().enumerate().map(|(index, kind)| {
                let on = form.kind == kind;
                colors
                    .action(interactive(
                        ("feedback-type", index),
                        move |s, _, c| {
                            s.help.kind = kind;
                            s.help.reset_notice(c);
                        },
                        cx,
                    ))
                    .h(px(27.))
                    .px(px(10.))
                    .rounded(px(6.))
                    .text_size(px(13.))
                    .when(on, |v| {
                        v.bg(rgb(colors.panel)).font_weight(FontWeight::SEMIBOLD)
                    })
                    .child(kind.label())
            }));
        let description = Textarea::new(&form.description)
            .aria_label("问题描述")
            .w_full()
            .font_family(FONT)
            .text_size(px(14.))
            .text_color(rgb(colors.text))
            .bg(rgb(colors.field))
            .rounded(px(8.));
        let contact = Styled::h(
            Input::new(&form.contact).aria_label("联系方式（可选）"),
            px(34.),
        )
        .w_full()
        .font_family(FONT)
        .text_size(px(14.))
        .text_color(rgb(colors.text))
        .bg(rgb(colors.field))
        .rounded(px(8.));
        let fields = colors
            .card()
            .gap(px(8.))
            .p(px(12.))
            .child(
                row()
                    .gap(px(8.))
                    .flex_wrap()
                    .child(colors.step("1", "填写问题描述"))
                    .child(colors.note("请写明操作步骤和出现的现象")),
            )
            .child(row().flex_wrap().gap(px(10.)).child("类型").child(kinds))
            .child(
                row()
                    .justify_between()
                    .child("问题描述")
                    .child(colors.note("最多 2000 字")),
            )
            .child(description)
            .child("联系方式（可选）")
            .child(contact)
            .when_some(form.error, |d, msg| {
                d.child(colors.note(msg).text_color(rgb(colors.error)))
            });
        let attach = colors
            .action(interactive(
                "feedback-attach",
                |s, _, c| {
                    s.help.attach = !s.help.attach;
                    s.help.reset_notice(c);
                },
                cx,
            ))
            .aria_label(if form.attach {
                "取消附带检查摘要"
            } else {
                "附带检查摘要"
            })
            .gap(px(7.))
            .py(px(3.))
            .child(
                row()
                    .size(px(16.))
                    .justify_center()
                    .rounded(px(4.))
                    .border_1()
                    .border_color(rgb(colors.detail))
                    .when(form.attach, |v| {
                        v.bg(rgb(colors.primary_end))
                            .border_color(rgb(colors.primary_end))
                            .child(glyph(I::Check, 13.).text_color(rgb(colors.ink)))
                    }),
            )
            .child("附带检查摘要");
        let preview = colors
            .action(interactive(
                "feedback-preview",
                |s, w, c| s.feedback_tab(true, w, c),
                cx,
            ))
            .text_color(rgb(colors.gold))
            .text_size(px(12.))
            .child("预览检查摘要");
        let copied = form.copied == Some(CopyItem::Message);
        let button = colors.copy_button(
            interactive(
                "feedback-send",
                |s, w, c| s.copy_feedback(CopyItem::Message, w, c),
                cx,
            ),
            "复制给客服",
            copied,
        );
        let send = colors
            .card()
            .p(px(12.))
            .gap(px(9.))
            .bg(rgb(colors.well))
            .child(colors.step("2", "复制反馈内容并联系微信客服"))
            .child(row().flex_wrap().gap(px(12.)).child(attach).child(preview))
            .child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .justify_between()
                    .child(colors.note(if copied {
                        "已复制，请粘贴发送给微信客服。"
                    } else {
                        "复制后请在微信中粘贴发送。"
                    }))
                    .child(button),
            );
        colors
            .card()
            .child(
                stack()
                    .gap(px(4.))
                    .pb(px(9.))
                    .border_b_1()
                    .border_color(rgb(colors.line))
                    .child(strong("将问题反馈给微信客服").text_size(px(15.)))
                    .child(colors.note(
                        "留言只保留在当前窗口。复制时会隐藏常见密钥，请勿填写密码或个人路径。",
                    )),
            )
            .child(fields)
            .child(send)
    }

    fn report_preview(&self, colors: Colors, cx: &Context<Self>) -> Div {
        let content = colors.card()
            .child(strong("预览检查摘要").text_size(px(15.)))
            .child(colors.note("仅显示软件版本、系统平台和已有的入口检查结果。不会读取运行日志、账号资料或配置文件。"))
            .child(div().p(px(14.)).rounded(px(9.)).bg(rgb(colors.well))
                .line_height(px(22.)).child(self.feedback_report()))
            .when(!self.scanning() && self.scan.is_none(), |d| {
                d.child(row().gap(px(8.)).flex_wrap()
                    .child(colors.note("工具无法打开时，可先检查本机入口。"))
                    .child(colors.action(go("feedback-report-go-check", Target::Page(Page::Inspect), cx))
                        .text_color(rgb(colors.gold)).child("前往检查").child(glyph(I::ChevronRight, 14.))))
            });
        let back = colors
            .action(interactive(
                "feedback-back",
                |s, w, c| s.feedback_tab(false, w, c),
                cx,
            ))
            .px(px(8.))
            .h(px(34.))
            .child("返回留言");
        let copy = colors.copy_button(
            interactive(
                "feedback-copy-report",
                |s, w, c| s.copy_feedback(CopyItem::Report, w, c),
                cx,
            ),
            "复制摘要",
            self.help.copied == Some(CopyItem::Report),
        );
        content.child(
            row()
                .flex_wrap()
                .gap(px(8.))
                .justify_between()
                .child(back)
                .child(copy),
        )
    }

    fn feedback_side(&self, colors: Colors, cx: &Context<Self>) -> Div {
        let link = colors
            .action(interactive(
                "feedback-support-copy",
                |s, w, c| s.copy_feedback(CopyItem::Link, w, c),
                cx,
            ))
            .text_size(px(12.))
            .text_color(rgb(colors.gold))
            .child(if self.help.copied == Some(CopyItem::Link) {
                "已复制客服链接"
            } else {
                "复制客服链接"
            });
        let version = colors
            .action(interactive(
                "feedback-version-copy",
                |s, w, c| s.copy_feedback(CopyItem::Version, w, c),
                cx,
            ))
            .aria_label("复制版本信息")
            .text_size(px(12.))
            .px(px(9.))
            .h(px(28.))
            .border_1()
            .border_color(rgb(colors.line))
            .child(if self.help.copied == Some(CopyItem::Version) {
                "已复制"
            } else {
                "复制"
            });
        let support = colors
            .card()
            .when(self.help.copied == Some(CopyItem::Message), |d| {
                d.border_color(rgb(colors.gold))
            })
            .child(strong("联系客服").text_size(px(15.)))
            .child(
                row()
                    .items_start()
                    .gap(px(14.))
                    .child(branding::support_qr(76., !self.light))
                    .child(
                        stack()
                            .min_w_0()
                            .flex_1()
                            .items_start()
                            .gap(px(5.))
                            .child(strong("微信扫码添加客服"))
                            .child(colors.note("安装、充值到账等问题均可咨询。"))
                            .child(link),
                    ),
            )
            .child(
                stack()
                    .border_t_1()
                    .border_color(rgb(colors.line))
                    .pt(px(10.))
                    .gap(px(5.))
                    .child(colors.note("咨询时可一并提供版本信息"))
                    .child(
                        row()
                            .flex_wrap()
                            .gap(px(6.))
                            .justify_between()
                            .child(
                                colors
                                    .note(Self::support_version())
                                    .text_color(rgb(colors.text)),
                            )
                            .child(version),
                    ),
            );
        let shortcuts = [
            (
                "feedback-try-health",
                "工具无法安装或打开后闪退",
                "前往检查",
                Page::Inspect,
            ),
            (
                "feedback-try-account",
                "登录或余额有疑问",
                "前往账号",
                Page::Account,
            ),
            (
                "feedback-try-tutorial",
                "不清楚如何开始使用",
                "查看教程",
                Page::Guide,
            ),
            (
                "feedback-try-mcp",
                "需要将 AI 连接到浏览器或文件夹",
                "前往插件",
                Page::Extensions,
            ),
        ];
        let faq = colors
            .card()
            .p(px(8.))
            .gap(px(2.))
            .child(strong("常见解决方法").p(px(9.)).text_size(px(15.)))
            .children(shortcuts.into_iter().map(|(id, title, action, page)| {
                colors
                    .action(go(id, Target::Page(page), cx))
                    .aria_label(format!("{title}，{action}"))
                    .px(px(10.))
                    .py(px(9.))
                    .child(
                        stack()
                            .flex_1()
                            .min_w_0()
                            .gap(px(3.))
                            .child(title)
                            .child(colors.note(action)),
                    )
                    .child(glyph(I::ChevronRight, 14.).text_color(rgb(colors.detail)))
            }));
        stack().gap(px(14.)).min_w_0().child(support).child(faq)
    }
}
