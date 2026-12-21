//! Adapt the native pricing table to service-owned rows. Only the current
//! page gets GPUI elements; labels and amounts never enter a command.
use super::super::view::{AccountTheme, panel};
use super::*;

impl Desk {
    pub(in crate::desk::account) fn prices_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let state = &self.account.prices;
        let mut root = stack().min_w_0().gap(px(12.)).text_color(rgb(style.text));
        let title = style.title("价格表 · 美元 / 每百万 Token");
        let message = |text: &'static str| {
            panel(style)
                .p(px(26.))
                .items_center()
                .gap(px(12.))
                .child(style.note(text).text_size(px(14.)))
        };
        if matches!(state.load, Load::Pending(_)) {
            return root.child(title).child(message("正在读取价格表…"));
        }
        let (Some(data), Some(search)) = (state.data(), state.search.as_ref()) else {
            let reason = if matches!(state.load, Load::Ready(_)) {
                "价格表已过期，请重新读取。"
            } else {
                "价格表暂时无法获取，请稍后重试，不影响使用。"
            };
            let retry = style.button(
                self.account_action("prices-retry", Do::Prices(Action::Retry), cx),
                I::RefreshCw,
                "重试",
                false,
            );
            let calls = self
                .account_action("prices-calls", Do::Billing(billing::Action::List), cx)
                .h(px(34.))
                .px(px(10.))
                .gap(px(5.))
                .text_size(px(13.))
                .text_color(rgb(style.detail))
                .child(glyph(I::ChevronLeft, 15.))
                .child("返回调用明细");
            return root.child(title).child(
                message(reason).child(
                    row()
                        .flex_wrap()
                        .justify_center()
                        .gap(px(10.))
                        .child(retry)
                        .child(calls),
                ),
            );
        };
        let rows = state.filtered(data, cx);
        let pages = rows.len().div_ceil(PAGE_SIZE).max(1);
        let page = state.page.min(pages - 1);
        let mut caption = row()
            .flex_wrap()
            .gap(px(8.))
            .child(title)
            .child(gap())
            .child(style.note(format!("共 {} 条", rows.len())));
        if pages > 1 {
            let turn = |id: &'static str, target, label: &'static str, icon| {
                self.account_action(id, Do::Prices(Action::Page(target)), cx)
                    .size(px(28.))
                    .justify_center()
                    .aria_label(label)
                    .child(glyph(icon, 16.))
            };
            caption = caption
                .when(page > 0, |d| {
                    d.child(turn("prices-prev", page - 1, "上一页", I::ChevronLeft))
                })
                .child(style.note(format!("第 {} / {pages} 页", page + 1)))
                .when(page + 1 < pages, |d| {
                    d.child(turn("prices-next", page + 1, "下一页", I::ChevronRight))
                });
        }
        root = root
            .child(caption)
            .child(self.price_filters(data, search, width, cx));
        if rows.is_empty() {
            return root.child(message("未找到匹配的模型").child(style.button(
                self.account_action("prices-empty-clear", Do::Prices(Action::Clear), cx),
                I::X,
                "清除筛选",
                false,
            )));
        }
        let narrow = width < 760.;
        let cols = if width < 850. {
            (132., 145., 112.)
        } else {
            (172., 150., 116.)
        };
        let mut table = panel(style).overflow_hidden();
        if !narrow {
            table = table.child(
                line()
                    .h(px(36.))
                    .bg(rgb(style.well))
                    .child(style.note("模型").flex_1().min_w_0())
                    .child(style.note("分组与倍率").w(px(cols.0)).flex_shrink_0())
                    .child(
                        style
                            .note("输入")
                            .w(px(cols.1))
                            .flex_shrink_0()
                            .text_right(),
                    )
                    .child(
                        style
                            .note("输出")
                            .w(px(cols.2))
                            .flex_shrink_0()
                            .text_right(),
                    ),
            );
        }
        for (i, item) in rows
            .iter()
            .enumerate()
            .skip(page * PAGE_SIZE)
            .take(PAGE_SIZE)
        {
            if !narrow || i > page * PAGE_SIZE {
                table = table.child(style.divider());
            }
            table = table.child(price_row(style, item, i, narrow, cols));
        }
        let note = if data
            .rows()
            .iter()
            .any(|r| matches!(r.kind, PriceKind::Tiered))
        {
            "已经算上分组的倍数。实际扣多少以用量账单为准。分档计价的模型，可在调用明细中展开对应记录查看各档价格。"
        } else {
            "已经算上分组的倍数。实际扣多少以用量账单为准。"
        };
        root.child(table)
            .child(style.note(note).line_height(px(20.)))
    }
}

fn line() -> Div {
    row().w_full().min_w_0().px(px(14.)).gap(px(10.))
}

fn price_row(
    style: AccountTheme,
    item: &PriceRow,
    index: usize,
    narrow: bool,
    cols: (f32, f32, f32),
) -> Stateful<Div> {
    let (input, output) = format::cells(item.kind);
    let ratio = format!("×{}", item.ratio);
    let group = format!("{} · {ratio}", item.group);
    let tooltip = format!("{}  ·  {group}", item.model);
    let model = div()
        .flex_1()
        .min_w_0()
        .truncate()
        .font_family("monospace")
        .font_weight(FontWeight::MEDIUM)
        .child(item.model.clone());
    let amount = |text: String| {
        let color = if text == "—" {
            style.muted
        } else if matches!(item.kind, PriceKind::Tiered) {
            style.info
        } else {
            style.number
        };
        div().text_right().text_color(rgb(color)).child(text)
    };
    let body = if narrow {
        let mut prices = row().w_full().min_w_0().flex_wrap().gap(px(10.));
        if matches!(item.kind, PriceKind::Token { .. }) {
            prices = prices
                .child(
                    row()
                        .gap(px(5.))
                        .child(style.note("输入"))
                        .child(amount(input)),
                )
                .child(
                    row()
                        .gap(px(5.))
                        .child(style.note("输出"))
                        .child(amount(output)),
                );
        } else {
            prices = prices.child(amount(input));
        }
        stack()
            .w_full()
            .min_w_0()
            .px(px(14.))
            .py(px(10.))
            .gap(px(6.))
            .child(
                row()
                    .w_full()
                    .min_w_0()
                    .gap(px(8.))
                    .child(model)
                    .child(badge(group, style.info).max_w(px(160.)).truncate()),
            )
            .child(prices)
    } else {
        let group = row()
            .w(px(cols.0))
            .flex_shrink_0()
            .min_w_0()
            .gap(px(6.))
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_color(rgb(style.detail))
                    .child(item.group.clone()),
            )
            .child(badge(ratio, style.accent).max_w(px(80.)).truncate());
        line()
            .py(px(8.))
            .min_h(px(42.))
            .child(model)
            .child(group)
            .child(amount(input).w(px(cols.1)).flex_shrink_0())
            .child(amount(output).w(px(cols.2)).flex_shrink_0())
    };
    body.id(("prices-row", index))
        .text_size(px(13.))
        .hover(move |d| d.bg(rgb(style.well)))
        .tooltip(move |w, c| Tooltip::new(tooltip.clone()).build(w, c))
}
