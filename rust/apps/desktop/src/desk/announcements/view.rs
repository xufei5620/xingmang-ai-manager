//! Native GPUI adaptation of the notifications handoff. Search, the two
//! scroll positions and keyboard scope have the lifetime of one overlay.
use super::*;
use gpui_kit::base::FocusTrapElement;
mod detail;
mod text;

// Keep the handoff's compact/wide boundary and short-window spacing, with
// a narrower first view until the user explicitly opens a detail.
const WIDE_MIN_WIDTH: f32 = 840.;
const SHORT_MAX_HEIGHT: f32 = 560.;

#[derive(Clone, Copy)]
struct Colors {
    backdrop: u32,
    panel: u32,
    inset: u32,
    hover: u32,
    selected: u32,
    focus: u32,
    text: u32,
    muted: u32,
    edge: u32,
    accent: u32,
    tint: u32,
    dot: u32,
}

impl Colors {
    fn new(light: bool) -> Self {
        let pick = |day, night| if light { day } else { night };
        Self {
            backdrop: pick(0xfbfaf6, 0x101116),
            panel: pick(0xffffff, 0x16181e),
            inset: pick(0xf4f2ec, 0x1f222a),
            hover: pick(0xeeeae2, 0x272a33),
            selected: pick(0xf8efdf, 0x302b22),
            focus: pick(0x2d4c80, 0xe3c285),
            text: pick(0x0d1f3a, 0xecedf0),
            muted: pick(0x5c6a80, 0x969da8),
            edge: pick(0xe6e8ed, 0x292b33),
            accent: pick(0x7f5a1c, 0xeacf98),
            tint: pick(0xf9f0df, 0x302d28),
            dot: pick(0x9f2424, 0xff9e9e),
        }
    }
}

struct View<'a, 'window> {
    desk: &'a Desk,
    state: &'a Panel,
    cx: &'a Context<'window, Desk>,
    colors: Colors,
    now: i64,
}

impl<'a, 'window> View<'a, 'window> {
    fn new(desk: &'a Desk, cx: &'a Context<'window, Desk>) -> Self {
        Self {
            desk,
            state: &desk.announcements,
            cx,
            colors: Colors::new(desk.light),
            now: now_ms(),
        }
    }

    fn action(&self, id: impl Into<ElementId>, action: Action) -> Stateful<Div> {
        let revision = self.state.revision;
        let p = self.colors;
        bare_action(
            id,
            move |desk, w, cx| desk.announcement_action(revision, action, w, cx),
            self.cx,
        )
        .text_size(px(13.))
        .text_color(rgb(p.muted))
        .hover(move |s| s.bg(rgb(p.hover)).text_color(rgb(p.text)))
        .focus_visible(move |s| {
            s.border_1()
                .border_color(rgb(p.focus))
                .text_color(rgb(p.accent))
        })
    }

    fn link(&self, id: &'static str, label: &'static str, action: Action) -> Stateful<Div> {
        self.action(id, action)
            .px(px(9.))
            .h(px(29.))
            .justify_center()
            .aria_label(label)
            .child(label)
    }

    fn icon(
        &self,
        id: &'static str,
        label: &'static str,
        icon: I,
        action: Action,
    ) -> Stateful<Div> {
        self.action(id, action)
            .size(px(30.))
            .justify_center()
            .aria_label(label)
            .tooltip(move |w, c| Tooltip::new(label).build(w, c))
            .child(glyph(icon, 16.))
    }

    fn header(&self, overlay: &Overlay, compact: bool) -> Div {
        let p = self.colors;
        let unread = self
            .state
            .feed
            .iter()
            .flat_map(|feed| &feed.entries)
            .filter(|a| !a.read)
            .count();
        let detail = overlay.selected.is_some();
        let mut head = row()
            .w_full()
            .flex_shrink_0()
            .px(px(if compact { 13. } else { 21. }))
            .h(px(60.))
            .gap(px(7.))
            .border_b_1()
            .border_color(rgb(p.edge));
        if detail {
            head = head.child(
                self.action("announcement-back", Action::Back)
                    .px(px(7.))
                    .h(px(33.))
                    .aria_label("返回列表")
                    .child(glyph(I::ArrowLeft, 16.))
                    .child("返回列表"),
            );
        } else {
            head = head
                .child(glyph(I::Bell, 19.).text_color(rgb(p.accent)))
                .child(heading("公告"))
                .when(unread > 0, |d| {
                    d.child(badge(format!("{unread} 条未读"), p.accent))
                });
        }
        head.child(gap())
            .when(
                !detail && unread > 0 && self.state.marking.is_empty(),
                |d| {
                    d.child(
                        self.link("announcement-all", "全部已读", Action::ReadAll)
                            .text_color(rgb(p.accent)),
                    )
                },
            )
            .when(
                !detail
                    && !self.state.loading
                    && !self.state.failed
                    && self.state.marking.is_empty(),
                |d| {
                    d.child(self.icon(
                        "announcement-refresh",
                        "刷新公告",
                        I::RefreshCw,
                        Action::Reload,
                    ))
                },
            )
            .child(self.icon("announcement-close", "关闭公告", I::Close, Action::Close))
    }

    fn status(&self, text: &'static str, retry: bool) -> Div {
        let p = self.colors;
        stack()
            .w_full()
            .flex_1()
            .items_center()
            .justify_center()
            .gap(px(14.))
            .text_color(rgb(p.muted))
            .child(
                glyph(if retry { I::TriangleAlert } else { I::Bell }, 26.)
                    .text_color(rgb(p.accent)),
            )
            .child(text)
            .when(retry, |d| {
                d.child(
                    self.link("announcement-retry", "重新读取", Action::Reload)
                        .text_color(rgb(p.accent))
                        .bg(rgb(p.tint))
                        .h(px(34.))
                        .px(px(16.)),
                )
            })
    }

    fn list(&self, overlay: &Overlay, feed: &Feed, side_width: Option<f32>) -> Div {
        let p = self.colors;
        let split = side_width.is_some();
        let mut body = stack()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .when_some(side_width, |d, width| {
                d.flex_none()
                    .w(px(width))
                    .h_full()
                    .border_r_1()
                    .border_color(rgb(p.edge))
            });
        if !split {
            let filter = |id, label, selected| {
                self.link(id, label, Action::Filter(selected)).when(
                    overlay.filter.unread_only == selected,
                    |d| {
                        d.text_color(rgb(p.accent))
                            .font_weight(FontWeight::SEMIBOLD)
                            .bg(rgb(p.tint))
                    },
                )
            };
            body = body.child(
                row()
                    .gap(px(5.))
                    .w_full()
                    .flex_shrink_0()
                    .p(px(14.))
                    .child(
                        div().flex_1().min_w_0().mr(px(7.)).child(Styled::h(
                            Input::new(&overlay.search)
                                .aria_label("搜索公告标题或正文")
                                .cleanable(true),
                            px(34.),
                        )),
                    )
                    .child(filter("announcement-filter-all", "全部状态", false))
                    .child(filter("announcement-filter-unread", "仅看未读", true)),
            );
            let categories = filters::CATEGORIES
                .into_iter()
                .filter(|label| {
                    feed.entries
                        .iter()
                        .any(|entry| filters::category(entry) == *label)
                })
                .collect::<Vec<_>>();
            if categories.len() > 1 || overlay.filter.category.is_some() {
                let tabs = std::iter::once(None)
                    .chain(categories.into_iter().map(Some))
                    .enumerate()
                    .map(|(pos, category)| {
                        let label = category.unwrap_or("全部");
                        self.action(("announcement-category", pos), Action::Category(category))
                            .h(px(26.))
                            .px(px(10.))
                            .text_size(px(12.))
                            .aria_label(label)
                            .when(overlay.filter.category == category, |d| {
                                d.text_color(rgb(p.accent))
                                    .bg(rgb(p.tint))
                                    .font_weight(FontWeight::SEMIBOLD)
                            })
                            .child(label)
                    });
                body = body.child(
                    row()
                        .w_full()
                        .flex_wrap()
                        .flex_shrink_0()
                        .gap(px(5.))
                        .px(px(14.))
                        .pb(px(10.))
                        .children(tabs),
                );
            }
        }
        let entries = self.state.visible();
        if entries.is_empty() {
            return body.child(self.status(
                if !overlay.filter.tokens.is_empty() || overlay.filter.category.is_some() {
                    "没有匹配的公告"
                } else if overlay.filter.unread_only {
                    "没有未读公告"
                } else {
                    "暂无公告"
                },
                false,
            ));
        }
        let rows = entries.into_iter().enumerate().map(|(pos, index)| {
            let article = &feed.entries[index];
            let selected = overlay.selected == Some(index) || (!split && overlay.cursor == pos);
            let date = date_label(article.published_ms);
            let preview = article.preview().into_iter().next().unwrap_or_default();
            let label = if article.read { "已读" } else { "未读" };
            self.action(("announcement-item", index), Action::Detail(index))
                .w_full()
                .min_w_0()
                .gap(px(11.))
                .py(px(10.))
                .px(px(12.))
                .border_1()
                .border_color(rgb(p.edge))
                .when(selected, |d| {
                    d.bg(rgb(if split { p.selected } else { p.inset }))
                })
                .aria_label(format!("{}，{label}", article.title))
                .child(dot(if article.read { p.edge } else { p.dot }, 7.))
                .child(
                    stack()
                        .min_w_0()
                        .flex_1()
                        .gap(px(6.))
                        .child(
                            row()
                                .gap(px(9.))
                                .min_w_0()
                                .child(
                                    div()
                                        .min_w_0()
                                        .flex_1()
                                        .truncate()
                                        .text_size(px(14.))
                                        .text_color(rgb(p.text))
                                        .when(!article.read, |d| {
                                            d.font_weight(FontWeight::SEMIBOLD)
                                        })
                                        .child(article.title.clone()),
                                )
                                .when(!split && !date.is_empty(), |d| {
                                    d.child(
                                        div()
                                            .text_size(px(12.))
                                            .text_color(rgb(p.muted))
                                            .child(date.clone()),
                                    )
                                }),
                        )
                        .when(!preview.is_empty(), |d| {
                            d.child(div().truncate().text_color(rgb(p.muted)).child(preview))
                        })
                        .child(
                            row()
                                .gap(px(7.))
                                .text_size(px(11.))
                                .text_color(rgb(p.muted))
                                .when(!article.label.is_empty(), |d| {
                                    d.child(
                                        div()
                                            .text_color(rgb(p.accent))
                                            .child(article.label.clone()),
                                    )
                                })
                                .when(split, |d| d.child(date))
                                .when(self.state.mark_errors.contains(&index), |d| {
                                    d.child(div().text_color(rgb(p.dot)).child("已读未保存"))
                                })
                                .when(self.state.marking.contains(&index), |d| {
                                    d.child("正在保存已读状态")
                                }),
                        ),
                )
                .child(glyph(I::ChevronRight, 14.))
        });
        body.child(
            stack()
                .id("announcement-rows")
                .track_scroll(&overlay.list_scroll)
                .overflow_y_scroll()
                .min_h_0()
                .flex_1()
                .gap(px(4.))
                .px(px(10.))
                .pb(px(12.))
                .when(split, |d| d.pt(px(12.)))
                .children(rows),
        )
    }

    fn content(&self, overlay: &Overlay, width: f32) -> Div {
        if self.state.failed {
            return self.status("暂时读不到公告，请稍后再试。", true);
        }
        if self.state.loading || !self.desk.announcement_current() {
            return self.status("正在读取公告…", false);
        }
        let Some((feed, state)) = self.state.data() else {
            return self.status("暂无公告", false);
        };
        let Some((idx, article)) = overlay
            .selected
            .and_then(|i| feed.entries.get(i).map(|e| (i, e)))
        else {
            return self.list(overlay, feed, None);
        };
        let split = width >= WIDE_MIN_WIDTH && !overlay.filter.unread_only;
        let side = ((width - 32.) * 0.34).round().clamp(320., 420.);
        let detail_width = if split { width - side } else { width };
        row()
            .flex_1()
            .min_h_0()
            .w_full()
            .items_stretch()
            .when(split, |d| d.child(self.list(overlay, feed, Some(side))))
            .child(self.detail(overlay, article, idx, feed, state, detail_width))
    }
}

fn date_label(ms: Option<i64>) -> String {
    let Some(stamp) = ms.and_then(|ms| jiff::Timestamp::from_millisecond(ms).ok()) else {
        return String::new();
    };
    let date = stamp.to_zoned(jiff::tz::TimeZone::fixed(jiff::tz::offset(8)));
    format!("{}年{}月{}日", date.year(), date.month(), date.day())
}

fn panel_size(width: f32, height: f32, detail: bool) -> (f32, f32) {
    let margin = if width < 720. || height <= SHORT_MAX_HEIGHT + 60. {
        16.
    } else {
        36.
    };
    (
        (width - 2. * margin).clamp(280., if detail { 1070. } else { 742. }),
        (height - 2. * margin).clamp(240., 732.),
    )
}

impl Desk {
    pub(in crate::desk) fn announcement_bell(&self, cx: &Context<Self>) -> Option<Stateful<Div>> {
        self.account.announcement_session()?;
        let view = View::new(self, cx);
        let fresh = self.announcement_current() && self.announcements.unseen();
        let label = if fresh {
            "公告，有新消息"
        } else {
            "公告"
        };
        Some(
            view.icon("desk-announcements", label, I::Bell, Action::Open)
                .relative()
                .when(fresh, |b| {
                    b.child(
                        div()
                            .absolute()
                            .top(px(3.))
                            .right(px(3.))
                            .size(px(8.))
                            .rounded(px(4.))
                            .bg(rgb(view.colors.dot)),
                    )
                }),
        )
    }

    pub(in crate::desk) fn announcement_overlay(
        &self,
        width: f32,
        height: f32,
        cx: &Context<Self>,
    ) -> Div {
        let Some(overlay) = &self.announcements.overlay else {
            return div();
        };
        let view = View::new(self, cx);
        let p = view.colors;
        let (width, height) = panel_size(width, height, overlay.selected.is_some());
        let blocked = self
            .announcements
            .owner()
            .is_some_and(|id| self.announcements.records.blocked(id));
        let body = stack()
            .size_full()
            .min_h_0()
            .rounded(px(16.))
            .overflow_hidden()
            .bg(rgb(p.panel))
            .text_color(rgb(p.text))
            .border_1()
            .border_color(rgb(p.edge))
            .shadow_lg()
            .child(view.header(overlay, width < 610.))
            .when(blocked, |d| {
                d.child(
                    div()
                        .px(px(18.))
                        .py(px(7.))
                        .text_size(px(12.))
                        .text_color(rgb(p.accent))
                        .bg(rgb(p.tint))
                        .child("无法保存公告记录，本次仍可阅读。"),
                )
            })
            .child(view.content(overlay, width));
        let revision = self.announcements.revision;
        div()
            .absolute()
            .inset_0()
            .occlude()
            .flex()
            .items_center()
            .justify_center()
            .bg(rgb(p.backdrop))
            .child(
                div()
                    .w(px(width))
                    .h(px(height))
                    .child(body.focus_trap("announcement-overlay", &overlay.trap))
                    .on_mouse_down_out(cx.listener(move |s, _, w, c| {
                        s.announcement_action(revision, Action::Close, w, c)
                    })),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn panel_fits_short_and_wide_windows_and_uses_beijing_dates() {
        for (w, h) in [(640., 480.), (820., 620.), (1440., 900.)] {
            for detail in [false, true] {
                let (pw, ph) = panel_size(w, h, detail);
                assert!(pw < w && ph < h);
            }
        }
        assert_eq!(date_label(None), "");
        assert_eq!(date_label(Some(i64::MAX)), "");
        assert_eq!(date_label(Some(16 * 3_600_000)), "1970年1月2日");
    }
}
