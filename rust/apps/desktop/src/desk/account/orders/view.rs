use super::super::view::{AccountTheme, panel};
use super::*;
use xingmang_account_service::orders::Kind;
use xingmang_billing_core::calendar::Calendar;

impl Desk {
    pub(in crate::desk::account) fn orders_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let state = &a.orders;
        let style = AccountTheme::new(self.light);
        let (Some(login), Some(session), Some(search)) = (Login::of(a), &a.session, &state.search)
        else {
            return message(style, "暂时无法查询订单", "请重新登录后再试。");
        };
        if login != search.login {
            return message(style, "账号已切换", "请重新打开我的订单。");
        }
        let calendar = Calendar::local(jiff::Timestamp::now().as_second()).ok();
        let open = state.open_trade(&login);
        let page = state.page(session);
        let detail = state.nested();
        let header = if detail {
            row()
                .flex_wrap()
                .gap(px(10.))
                .child(style.title("订单详情"))
                .child(gap())
                .when(state.pending.is_none() && state.failed.is_none(), |h| {
                    h.child(style.button(
                        self.account_action("orders-check", Do::Orders(Action::Refresh), cx),
                        I::RefreshCw,
                        "刷新状态",
                        false,
                    ))
                })
                .child(style.button(
                    self.account_action("orders-close", Do::Orders(Action::Close), cx),
                    I::ChevronLeft,
                    "返回列表",
                    false,
                ))
        } else {
            self.orders_header(search, page, width, cx)
        };
        let body = stack().w_full().min_w_0().gap(px(12.)).child(header);
        if let Some(error) = state.failed {
            let title = if detail {
                "订单详情未能读取"
            } else {
                "订单未能读取"
            };
            let reason = if detail && error == Failure::Stale {
                "暂时找不到与该订单号一致的记录，请稍后重试。"
            } else {
                error.message()
            };
            return body.child(
                message(style, title, reason).child(row().child(style.button(
                    self.account_action("orders-retry", Do::Orders(Action::Retry), cx),
                    I::RefreshCw,
                    "重新加载",
                    true,
                ))),
            );
        }
        if state.pending.is_some() || state.delayed() {
            return body.child(message(style, "正在查询订单…", ""));
        }
        let Some(page) = page else {
            return body.child(message(style, "暂无可显示的订单", "请刷新后再试。"));
        };
        if detail {
            if let Some(order) = state.selected(session) {
                return body.child(self.order_detail(order, open, calendar.as_ref(), width, cx));
            }
            return body.child(message(style, "未找到该订单", "请返回列表刷新。"));
        }
        let body = body.when(!page.orders.is_empty(), |d| {
            d.child(self.order_filters(search, cx))
        });
        let body = body.when(page.total > PAGE_SIZE || page.page > 1, |d| {
            d.child(self.order_pager(page, cx))
        });
        if page.orders.is_empty() {
            let (title, text) = if page.page > 1 {
                ("本页暂无订单", "请返回上一页查看。")
            } else {
                page.empty_text()
            };
            return body.child(message(style, title, text));
        }

        let mut visible = page
            .orders
            .iter()
            .filter(|o| state.filters.includes(o))
            .peekable();
        if visible.peek().is_none() {
            return body.child(
                message(
                    style,
                    "本页没有符合条件的订单",
                    "请调整本页筛选条件，或翻页查看其他订单。",
                )
                .child(row().child(style.button(
                    self.account_action(
                        "orders-reset-filters",
                        Do::Orders(Action::ResetFilters),
                        cx,
                    ),
                    I::X,
                    "清除本页筛选",
                    false,
                ))),
            );
        }
        let mut list = panel(style).overflow_hidden();
        for (index, order) in visible.enumerate() {
            if index != 0 {
                list = list.child(style.divider());
            }
            let title = order.title();
            let method = order.method_label();
            let paid = order.paid_text().map_or_else(String::new, |v| {
                format!("，{} {v}", amount_label(order.status))
            });
            let time = local_time(calendar.as_ref(), order.created_at);
            let hint = order.tail(open);
            let metadata = format!("{method}{paid}，{time}");
            let subtitle = format!("{}，{metadata}", order.trade_no);
            let (icon, tint) = match order.kind {
                Kind::Topup => (I::CreditCard, style.accent),
                Kind::Subscription => (I::Zap, style.info),
            };
            let compact = width < 770.;
            let split_metadata = width < 520. || (compact && subtitle.chars().count() > 54);
            let text = stack()
                .flex_1()
                .min_w_0()
                .gap(px(3.))
                .child(
                    row()
                        .min_w_0()
                        .gap(px(10.))
                        .child(style.title(title.clone()).truncate())
                        .when(!hint.is_empty() && !compact, |r| {
                            r.child(style.note(hint.trim_start_matches('，')).truncate())
                        }),
                )
                .when(!split_metadata, |d| {
                    d.child(style.note(subtitle.clone()).truncate())
                })
                .when(split_metadata, |d| {
                    d.child(style.note(order.trade_no.clone()).truncate())
                        .child(
                            style
                                .note(metadata)
                                .text_color(rgb(style.detail))
                                .truncate(),
                        )
                })
                .when(!hint.is_empty() && compact, |d| {
                    d.child(style.note(hint.trim_start_matches('，')))
                });
            list = list.child(
                self.account_action(
                    ("orders-row", index),
                    Do::Orders(Action::Detail(order.id)),
                    cx,
                )
                .aria_label(format!(
                    "{title}，{subtitle}{hint}，{}，查看详情",
                    order.status_label()
                ))
                .w_full()
                .gap(px(12.))
                .px(px(15.))
                .py(px(12.))
                .rounded_none()
                .when(width >= 490., |d| {
                    d.child(
                        row()
                            .size(px(32.))
                            .flex_shrink_0()
                            .justify_center()
                            .rounded(px(9.))
                            .bg(rgba((tint << 8) | 0x16))
                            .text_color(rgb(tint))
                            .child(glyph(icon, 16.)),
                    )
                })
                .child(text)
                .child(status(style, order))
                .child(glyph(I::ChevronRight, 15.).text_color(rgb(style.muted))),
            );
        }
        body.child(list)
    }

    fn orders_header(
        &self,
        search: &Search,
        page: Option<&OrderPage>,
        width: f32,
        cx: &Context<Self>,
    ) -> Div {
        let style = AccountTheme::new(self.light);
        let state = &self.account.orders;
        let busy = state.pending.is_some() || state.delayed();
        let field = Styled::h(
            Input::new(&search.field)
                .aria_label("搜索订单号")
                .prefix(glyph(I::Search, 15.).text_color(rgb(style.detail))),
            px(34.),
        )
        .font_family(FONT)
        .text_size(px(13.))
        .rounded(px(7.))
        .text_color(rgb(style.text))
        .border_1()
        .border_color(rgb(style.border))
        .bg(rgb(style.pick(0xffffff, 0x101116)))
        .w(px(if width < 600. { 185. } else { 250. }));
        row()
            .flex_wrap()
            .min_w_0()
            .gap(px(9.))
            .child(style.title("我的订单"))
            .when_some(page.filter(|_| !busy && state.failed.is_none()), |d, p| {
                d.child(style.note(format!("共 {} 笔", p.total)))
            })
            .child(gap())
            .child(field)
            .when(!search.field.read(cx).value().is_empty(), |r| {
                r.child(
                    self.account_action("orders-clear", Do::Orders(Action::Clear), cx)
                        .h(px(34.))
                        .px(px(6.))
                        .text_size(px(13.))
                        .text_color(rgb(style.accent))
                        .aria_label("清空搜索，查看全部订单")
                        .child("清空"),
                )
            })
            .when(!busy && state.failed.is_none(), |r| {
                r.child(style.button(
                    self.account_action("orders-refresh", Do::Orders(Action::Refresh), cx),
                    I::RefreshCw,
                    "刷新",
                    false,
                ))
            })
    }

    fn order_pager(&self, page: &OrderPage, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let last = page.total.div_ceil(PAGE_SIZE).clamp(1, LAST_PAGE);
        let turn = |id: &'static str, n, label: &'static str, icon| {
            self.account_action(id, Do::Orders(Action::Page(n)), cx)
                .size(px(28.))
                .justify_center()
                .aria_label(label)
                .child(glyph(icon, 16.))
        };
        row()
            .gap(px(7.))
            .child(style.note(format!("每页 {PAGE_SIZE} 笔")))
            .child(gap())
            .when(page.page > 1, |d| {
                d.child(turn("orders-prev", page.page - 1, "上一页", I::ChevronLeft))
            })
            .child(style.note(if page.page > last {
                format!("第 {} 页", page.page)
            } else {
                format!("{} / {last}", page.page)
            }))
            .when(page.page < last, |d| {
                d.child(turn(
                    "orders-next",
                    page.page + 1,
                    "下一页",
                    I::ChevronRight,
                ))
            })
    }

    fn order_detail(
        &self,
        order: &Order,
        open: Option<&str>,
        calendar: Option<&Calendar>,
        width: f32,
        cx: &Context<Self>,
    ) -> Div {
        let style = AccountTheme::new(self.light);
        let hint = order.tail(open).trim_start_matches('，');
        let mut card = panel(style)
            .p(px(18.))
            .gap(px(12.))
            .child(
                row()
                    .gap(px(10.))
                    .flex_wrap()
                    .child(
                        style
                            .title(order.title())
                            .text_size(px(17.))
                            .text_color(rgb(style.number)),
                    )
                    .child(status(style, order))
                    .child(gap())
                    .child(style.button(
                        self.account_action("orders-copy", Do::Orders(Action::Copy(order.id)), cx),
                        I::Copy,
                        "复制订单号",
                        false,
                    )),
            )
            .when_some(guidance(order.status, order.kind), |d, text| {
                d.child(
                    stack()
                        .min_w_0()
                        .p(px(11.))
                        .gap(px(4.))
                        .rounded(px(8.))
                        .bg(rgb(style.well))
                        .when(!hint.is_empty(), |block| block.child(style.title(hint)))
                        .child(style.note(text).text_color(rgb(style.detail))),
                )
            })
            .child(style.divider());
        let mut facts = vec![
            ("订单号", order.trade_no.clone()),
            (
                "订单类型",
                match order.kind {
                    Kind::Topup => "余额充值",
                    Kind::Subscription => "订阅套餐",
                }
                .to_owned(),
            ),
            ("支付渠道", order.method_label().to_owned()),
        ];
        if let Some(paid) = order.paid_text() {
            let label = match order.status {
                Status::Success => "实付金额",
                Status::Pending => "应付金额",
                _ => "订单金额",
            };
            facts.push((label, paid));
        }
        facts.push(("创建时间", local_time(calendar, order.created_at)));
        if order.completed_at.is_some() {
            facts.push(("完成时间", local_time(calendar, order.completed_at)));
        }
        for (label, value) in facts {
            let compact = width < 540.;
            let field = div()
                .min_w_0()
                .text_size(px(14.))
                .line_height(px(21.))
                .child(wrap(&value, width, compact));
            let fact = if compact {
                stack()
                    .min_w_0()
                    .gap(px(3.))
                    .child(style.note(label))
                    .child(field)
            } else {
                row()
                    .items_start()
                    .min_w_0()
                    .gap(px(10.))
                    .child(style.note(label).w(px(90.)).flex_shrink_0())
                    .child(field.flex_1())
            };
            card = card.child(fact);
        }
        card
    }
}

fn guidance(status: Status, kind: Kind) -> Option<&'static str> {
    match status {
        Status::Success => None,
        Status::Pending | Status::Unknown if kind == Kind::Subscription => Some(
            "如已付款，请稍后刷新状态，避免重复支付。超过 30 分钟仍未开通订阅，请提供订单号联系客服。",
        ),
        Status::Pending | Status::Unknown => Some(
            "如已付款，请稍后刷新状态，避免重复支付。超过 30 分钟仍未到账，请提供订单号联系客服。",
        ),
        Status::Failed | Status::Expired => Some(
            "若支付渠道显示已扣款，请刷新状态核对。超过 30 分钟仍未确认，请提供订单号联系客服。",
        ),
    }
}

fn amount_label(status: Status) -> &'static str {
    match status {
        Status::Success => "实付",
        Status::Pending => "应付",
        _ => "订单金额",
    }
}

fn status(style: AccountTheme, order: &Order) -> Div {
    let color = match order.status {
        Status::Success => style.ok,
        Status::Pending => style.warn,
        Status::Failed => style.bad,
        Status::Expired => style.muted,
        Status::Unknown => style.info,
    };
    badge(order.status_label(), color)
}

fn message(style: AccountTheme, title: &'static str, text: &'static str) -> Div {
    panel(style)
        .gap(px(7.))
        .p(px(22.))
        .child(style.title(title))
        .when(!text.is_empty(), |d| d.child(style.note(text)))
}

fn local_time(calendar: Option<&Calendar>, stamp: Option<i64>) -> String {
    calendar
        .and_then(|c| c.local_time(stamp?))
        .unwrap_or_else(|| "—".into())
}

fn wrap(value: &str, width: f32, compact: bool) -> String {
    let limit = ((width - if compact { 82. } else { 192. }) / 14.).max(12.) as usize;
    let mut text = String::with_capacity(value.len());
    for (index, ch) in value.chars().enumerate() {
        if index != 0 && index.is_multiple_of(limit) {
            text.push('\n');
        }
        text.push(ch);
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nonfinal_amounts_are_not_labeled_as_paid_and_long_trade_numbers_survive_layout() {
        assert_eq!(amount_label(Status::Pending), "应付");
        assert_eq!(amount_label(Status::Success), "实付");
        assert!(guidance(Status::Success, Kind::Topup).is_none());
        for status in [
            Status::Pending,
            Status::Failed,
            Status::Expired,
            Status::Unknown,
        ] {
            assert_ne!(amount_label(status), "实付");
            assert!(guidance(status, Kind::Topup).unwrap().contains("联系客服"));
        }
        assert!(
            guidance(Status::Pending, Kind::Subscription)
                .unwrap()
                .contains("订阅")
        );
        let trade = "A".repeat(255);
        for width in [320., 760., 1200.] {
            assert_eq!(wrap(&trade, width, width < 540.).replace('\n', ""), trade);
        }
    }
}
