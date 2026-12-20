use super::*;

const PRIMARY: [Page; 5] = [
    Page::Home,
    Page::Create,
    Page::History,
    Page::Remote,
    Page::Extensions,
];
const SECONDARY: [Page; 3] = [Page::Guide, Page::Inspect, Page::Help];

impl Desk {
    fn side_link(
        &self,
        page: Page,
        slim: bool,
        colors: Colors,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let active =
            page == self.nav.page() || (page == Page::Settings && self.nav.page() == Page::Manage);
        colors
            .quiet(bare_action(
                ("desk-tab", page as usize),
                move |s, w, c| s.run(Target::Page(page), w, c),
                cx,
            ))
            .h(px(34.))
            .w_full()
            .aria_label(page.title())
            .relative()
            .gap(px(10.))
            .px(px(if slim { 6. } else { 10. }))
            .text_size(px(13.))
            .text_color(rgb(if active { colors.text } else { colors.faint }))
            .when(active, |d| {
                d.bg(rgb(colors.panel))
                    .font_weight(FontWeight::SEMIBOLD)
                    .shadow_sm()
                    .child(
                        div()
                            .absolute()
                            .left(px(3.))
                            .top(px(10.))
                            .w(px(3.))
                            .h(px(14.))
                            .rounded(px(3.))
                            .bg(rgb(colors.accent)),
                    )
            })
            .child(glyph(page_icon(page), 16.).text_color(rgb(if active {
                colors.accent
            } else {
                colors.faint
            })))
            .when(!slim, |d| d.child(page.title()))
            .when(slim, |d| {
                d.justify_center()
                    .tooltip(move |w, c| Tooltip::new(page.title()).build(w, c))
            })
    }
    fn sidebar_toggle(&self, slim: bool, p: Colors, cx: &Context<Self>) -> Stateful<Div> {
        let drawer = self.drawer;
        let caption = if slim { "展开侧栏" } else { "收起侧栏" };
        p.quiet(bare_action(
            if drawer {
                "close-navigation"
            } else {
                "toggle-navigation"
            },
            move |s, w, c| {
                if f32::from(w.viewport_size().width) < COMPACT_AT {
                    s.drawer = !s.drawer;
                } else {
                    s.compact_sidebar = !s.compact_sidebar;
                    s.save_appearance(local_state::Change::Sidebar, w, c);
                }
                w.focus(&s.focus, c);
                c.notify();
            },
            cx,
        ))
        .aria_label(caption)
        .justify_center()
        .size(px(30.))
        .tooltip(move |w, c| Tooltip::new(caption).build(w, c))
        .child(glyph(
            if slim {
                I::PanelLeftOpen
            } else {
                I::PanelLeftClose
            },
            16.,
        ))
    }

    fn sidebar_account(&self, slim: bool, p: Colors, cx: &Context<Self>) -> Stateful<Div> {
        let display = self.home_display();
        let authed = self.account.profile().is_some();
        let title = if authed {
            if display.name.trim().is_empty() {
                "个人中心".into()
            } else {
                display.name
            }
        } else {
            "登录账号".into()
        };
        let mark = title
            .chars()
            .next()
            .unwrap_or('星')
            .to_uppercase()
            .to_string();
        let heading = row()
            .gap(px(10.))
            .w_full()
            .min_w_0()
            .when(slim, |d| d.justify_center())
            .child(
                row()
                    .justify_center()
                    .flex_shrink_0()
                    .size(px(34.))
                    .rounded(px(9.))
                    .bg(rgb(0x0d203a))
                    .text_color(rgb(0xf3c87a))
                    .font_weight(FontWeight::BOLD)
                    .when(authed, |d| d.child(mark))
                    .when(!authed, |d| d.child(glyph(I::CircleUserRound, 18.))),
            )
            .when(!slim, |d| {
                d.child(
                    stack()
                        .min_w_0()
                        .flex_1()
                        .gap(px(3.))
                        .child(
                            div()
                                .text_size(px(13.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgb(p.text))
                                .truncate()
                                .child(title.clone()),
                        )
                        .child(
                            div()
                                .text_size(px(11.))
                                .text_color(rgb(p.accent))
                                .truncate()
                                .child(if authed {
                                    if self.account.connected() {
                                        "已登录"
                                    } else {
                                        "示例账号"
                                    }
                                } else {
                                    "查看账号和余额"
                                }),
                        ),
                )
            });
        p.quiet(bare_action(
            if self.drawer {
                "drawer-user"
            } else {
                "sidebar-user"
            },
            |s, w, c| s.run(Target::Page(Page::Account), w, c),
            cx,
        ))
        .aria_label("个人中心")
        .flex_col()
        .w_full()
        .gap(px(10.))
        .rounded(px(11.))
        .when(!slim, |d| {
            d.bg(rgb(p.panel))
                .p(px(12.))
                .border_1()
                .border_color(rgb(p.line))
                .shadow_sm()
        })
        .when(slim, |d| {
            d.h(px(39.))
                .p(px(2.))
                .tooltip(move |w, c| Tooltip::new(title.clone()).build(w, c))
        })
        .child(heading)
        .when(authed && !slim, |d| {
            d.child(
                row()
                    .w_full()
                    .text_size(px(12.))
                    .child("余额")
                    .child(gap())
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .text_size(px(16.))
                            .text_color(rgb(p.text))
                            .child(display.balance.unwrap_or_else(|| "—".into())),
                    ),
            )
            .child(div().h(px(3.)).rounded(px(2.)).w_full().bg(rgb(p.accent)))
            .when_some(display.estimate, |d, e| {
                d.child(div().w_full().truncate().text_size(px(11.)).child(e))
            })
        })
    }

    pub(super) fn rail(&self, slim: bool, p: Colors, cx: &Context<Self>) -> Div {
        let tray = self.drawer && !slim;
        let nav = stack()
            .id(if tray {
                "drawer-items"
            } else {
                "sidebar-items"
            })
            .min_h_0()
            .flex_1()
            .overflow_y_scroll()
            .gap(px(1.))
            .pb(px(8.))
            .children(PRIMARY.map(|page| self.side_link(page, slim, p, cx)))
            .child(
                div()
                    .my(px(12.))
                    .mx(px(10.))
                    .h(px(1.))
                    .flex_shrink_0()
                    .bg(rgb(p.line)),
            )
            .children(SECONDARY.map(|page| self.side_link(page, slim, p, cx)));
        stack()
            .h_full()
            .flex_shrink_0()
            .w(px(if slim { STRIP } else { RAIL_WIDTH }))
            .bg(rgb(p.side))
            .border_r_1()
            .border_color(rgb(p.line))
            .px(px(if slim { 8. } else { 10. }))
            .pb(px(12.))
            .child(
                row()
                    .h(px(54.))
                    .flex_shrink_0()
                    .gap(px(10.))
                    .when(slim, |d| d.justify_center())
                    .when(!slim, |d| {
                        d.pl(px(8.))
                            .child(branding::logo(24., !self.light))
                            .child(branding::wordmark(16., !self.light))
                            .child(gap())
                    })
                    .child(self.sidebar_toggle(slim, p, cx)),
            )
            .child(nav)
            .child(
                stack()
                    .gap(px(1.))
                    .flex_shrink_0()
                    .when(
                        self.account.profile().is_some() && !cfg!(feature = "legacy-account"),
                        |d| {
                            d.child(
                                p.quiet(bare_action(
                                    if tray {
                                        "drawer-balance"
                                    } else {
                                        "sidebar-balance"
                                    },
                                    Self::open_top_up,
                                    cx,
                                ))
                                .h(px(34.))
                                .px(px(10.))
                                .gap(px(10.))
                                .aria_label("充值")
                                .text_size(px(13.))
                                .child(glyph(I::CreditCard, 16.))
                                .when(!slim, |d| d.child("充值"))
                                .when(slim, |d| {
                                    d.justify_center()
                                        .tooltip(|w, c| Tooltip::new("充值").build(w, c))
                                }),
                            )
                        },
                    )
                    .child(self.side_link(Page::Settings, slim, p, cx))
                    .child(
                        div()
                            .mt(px(9.))
                            .w_full()
                            .child(self.sidebar_account(slim, p, cx)),
                    ),
            )
    }

    pub(super) fn appearance_button(&self, p: Colors, cx: &Context<Self>) -> Stateful<Div> {
        let caption = if self.light {
            "切换到深色"
        } else {
            "切换到浅色"
        };
        p.quiet(bare_action("desk-appearance", Self::toggle_theme, cx))
            .size(px(30.))
            .justify_center()
            .aria_label(caption)
            .tooltip(move |w, c| Tooltip::new(caption).build(w, c))
            .child(glyph(if self.light { I::Moon } else { I::Sun }, 16.))
    }

    pub(super) fn bar(&self, width: f32, p: Colors, cx: &Context<Self>) -> Div {
        let search_width = (width - 366.).clamp(128., 300.);
        let profile = self.account.profile().is_some();
        row()
            .h(px(44.))
            .px(px(18.))
            .gap(px(6.))
            .flex_shrink_0()
            .border_b_1()
            .border_color(rgb(p.line))
            .text_color(rgb(p.text))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_size(px(13.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .truncate()
                    .child(self.nav.page().title()),
            )
            .child(
                p.quiet(bare_action("desk-global", Self::show_palette, cx))
                    .h(px(30.))
                    .px(px(10.))
                    .gap(px(7.))
                    .w(px(search_width))
                    .border_1()
                    .border_color(rgb(p.line))
                    .bg(rgb(p.side))
                    .text_size(px(12.))
                    .child(glyph(I::Search, 14.))
                    .child("搜索或跳转")
                    .child(gap())
                    .when(search_width > 180., |d| {
                        d.child(
                            div()
                                .text_size(px(11.))
                                .rounded(px(4.))
                                .px(px(6.))
                                .bg(rgb(p.panel))
                                .border_1()
                                .border_color(rgb(p.line))
                                .child(HOTKEY),
                        )
                    }),
            )
            .child(
                row()
                    .flex_1()
                    .justify_end()
                    .pr(px(if cfg!(windows) && width > 850. {
                        138.
                    } else {
                        0.
                    }))
                    .gap(px(2.))
                    .child(self.appearance_button(p, cx))
                    .when(profile, |d| {
                        d.child(
                            p.quiet(bare_action(
                                "desk-news",
                                |s, _, c| {
                                    s.notice = Some("此预览未连接公告服务。");
                                    c.notify();
                                },
                                cx,
                            ))
                            .aria_label("公告")
                            .justify_center()
                            .size(px(30.))
                            .tooltip(|w, c| Tooltip::new("公告").build(w, c))
                            .child(glyph(I::Bell, 16.)),
                        )
                    })
                    .child(
                        p.quiet(bare_action(
                            "desk-support",
                            |s, w, c| s.run(Target::Page(Page::Help), w, c),
                            cx,
                        ))
                        .size(px(30.))
                        .justify_center()
                        .aria_label("反馈与客服")
                        .tooltip(|w, c| Tooltip::new("反馈与客服").build(w, c))
                        .child(glyph(I::CircleQuestionMark, 16.)),
                    ),
            )
    }

    pub(super) fn footer(&self, width: f32, p: Colors, cx: &Context<Self>) -> Div {
        let count = self
            .tools
            .iter()
            .filter(|&&t| self.home_installed(t))
            .count();
        let status = if self.scanning() {
            "正在检查"
        } else if self.scan.is_some() {
            "已检查环境"
        } else {
            "环境待检测"
        };
        let signed = self.account.profile().is_some();
        let link = |id: &'static str, page: Page| {
            p.quiet(bare_action(
                id,
                move |s, w, c| s.run(Target::Page(page), w, c),
                cx,
            ))
            .px(px(5.))
            .h(px(21.))
            .gap(px(5.))
        };
        row()
            .h(px(27.))
            .px(px(10.))
            .gap(px(4.))
            .flex_shrink_0()
            .border_t_1()
            .border_color(rgb(p.line))
            .text_size(px(11.))
            .text_color(rgb(p.faint))
            .child(
                link("footer-check", Page::Inspect)
                    .child(dot(p.faint, 6.))
                    .child(status),
            )
            .child(link("footer-account", Page::Account).child(if signed {
                if self.account.connected() {
                    "已登录"
                } else {
                    "示例账号"
                }
            } else {
                "未登录"
            }))
            .when(width > 730., |d| {
                d.when_some(self.home_display().balance, |d, b| {
                    d.child(link("footer-balance", Page::Account).child(format!("余额 {b}")))
                })
            })
            .when(!signed && width > 520., |d| {
                d.child(
                    p.quiet(bare_action("back-to-start", Self::return_to_welcome, cx))
                        .px(px(5.))
                        .h(px(21.))
                        .child("返回欢迎页"),
                )
            })
            .child(gap())
            .when(width > 550., |d| {
                d.child(link("footer-home", Page::Home).child(format!("已装 {count} 个工具")))
            })
            .child(link("footer-version", Page::Settings).child("Rust 开发预览"))
    }
}
