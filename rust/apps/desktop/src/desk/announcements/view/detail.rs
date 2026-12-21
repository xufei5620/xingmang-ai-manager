use super::*;
use xingmang_account_service::announcements::Tier;

impl View<'_, '_> {
    fn home_offers(&self, index: usize, tiers: &[Tier], width: f32) -> Div {
        let p = self.colors;
        let available = (width - 32.).max(210.);
        let count = if available >= 630. {
            4
        } else if available >= 300. {
            2
        } else {
            1
        };
        let count = tiers.len().clamp(1, count) as f32;
        let cell = ((available - 8. * (count - 1.)) / count).floor();
        let allowed = self.desk.can_prefill_announcement();
        let cards = tiers.iter().enumerate().map(|(pos, tier)| {
            let label = format!(
                "充 {} 送 {}%，到账 {}",
                amount(tier.pay),
                tier.percent,
                tier.amount
            );
            let content = stack()
                .min_w_0()
                .w_full()
                .px(px(10.))
                .py(px(7.))
                .gap(px(2.))
                .child(
                    row()
                        .w_full()
                        .gap(px(5.))
                        .text_size(px(13.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(p.text))
                        .child(format!("充 {}", amount(tier.pay)))
                        .child(gap())
                        .child(
                            div()
                                .text_color(rgb(p.accent))
                                .child(format!("送 {}%", tier.percent)),
                        ),
                )
                .child(
                    row()
                        .w_full()
                        .gap(px(5.))
                        .text_size(px(11.))
                        .text_color(rgb(p.muted))
                        .child(format!("到账 {}", tier.amount))
                        .when(tier.best, |d| {
                            d.child(gap())
                                .child(div().text_color(rgb(p.accent)).child("赠送最多"))
                        }),
                );
            let wrap = div()
                .w(px(cell))
                .flex_shrink_0()
                .border_1()
                .rounded(px(8.))
                .border_color(rgb(if tier.best { p.accent } else { p.edge }))
                .bg(rgb(p.panel));
            if allowed && self.state.valid_home_tier(index, tier.amount, self.now) {
                wrap.child(
                    self.action(
                        ("announcement-home-tier", pos),
                        Action::HomeTier(index, tier.amount),
                    )
                    .w_full()
                    .aria_label(format!("{label}，前往充值并填好金额"))
                    .child(content),
                )
            } else {
                wrap.child(content)
            }
        });
        row()
            .w_full()
            .px(px(15.))
            .pb(px(10.))
            .flex_wrap()
            .gap(px(8.))
            .children(cards)
    }

    fn offers(&self, index: usize, tiers: &[Tier], width: f32) -> Div {
        let p = self.colors;
        let columns = if width >= 664. {
            4
        } else if width >= 330. {
            2
        } else {
            1
        };
        let available = (width - 10. * (columns - 1) as f32) / columns as f32;
        let can_select = self.desk.can_prefill_announcement();
        let cards = tiers.iter().enumerate().map(|(pos, &tier)| {
            let top = tier.best;
            let accent = if top { p.accent } else { p.text };
            let paid = amount(tier.pay);
            let text = stack()
                .w_full()
                .min_w_0()
                .gap(px(7.))
                .p(px(12.))
                .child(
                    row()
                        .gap(px(6.))
                        .flex_wrap()
                        .child(
                            div()
                                .text_color(rgb(p.accent))
                                .text_size(px(13.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(format!("送 {}%", tier.percent)),
                        )
                        .when(top, |d| {
                            d.child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(rgb(p.accent))
                                    .child("优惠最大"),
                            )
                        }),
                )
                .child(
                    div()
                        .text_color(rgb(accent))
                        .text_size(px(17.))
                        .font_weight(FontWeight::BOLD)
                        .child(format!("充 {paid}")),
                )
                .child(
                    div()
                        .text_size(px(12.))
                        .text_color(rgb(p.muted))
                        .child(format!("到账 {}", tier.amount)),
                );
            let card = div()
                .w(px(available.floor()))
                .flex_shrink_0()
                .border_1()
                .rounded(px(10.))
                .border_color(rgb(if top { p.accent } else { p.edge }))
                .bg(rgb(if top { p.tint } else { p.inset }));
            if can_select && self.state.valid_tier(index, tier.amount, self.now) {
                card.child(
                    self.action(
                        ("announcement-tier", pos),
                        Action::Prefill(index, tier.amount),
                    )
                    .aria_label(format!(
                        "充 {paid} 送 {}%，到账 {}，前往充值",
                        tier.percent, tier.amount
                    ))
                    .w_full()
                    .child(text),
                )
            } else {
                card.child(text)
            }
        });
        stack()
            .w_full()
            .gap(px(10.))
            .flex_shrink_0()
            .child(
                div()
                    .text_size(px(15.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("充值优惠"),
            )
            .child(
                row()
                    .w_full()
                    .flex_wrap()
                    .items_stretch()
                    .gap(px(10.))
                    .children(cards),
            )
            .when(
                can_select && self.state.feed.as_ref().is_some_and(|feed| feed.can_topup),
                |d| {
                    d.child(
                        div()
                            .text_color(rgb(p.muted))
                            .text_size(px(12.))
                            .line_height(px(18.))
                            .child("选择档位只会填好到账金额，请在充值页核对应付金额。"),
                    )
                },
            )
    }

    pub(super) fn detail(
        &self,
        overlay: &Overlay,
        article: &Article,
        index: usize,
        feed: &Feed,
        state: &ReadState,
        width: f32,
    ) -> Div {
        let p = self.colors;
        let padding = if width < 520. { 16. } else { 26. };
        let promo = article.promo.filter(|promo| promo.active(self.now));
        let deadline = promo.and_then(|promo| promo.deadline(self.now));
        let remindable = promo.is_some()
            && state
                .active_promos(feed, self.now)
                .iter()
                .any(|e| e.id == article.id);
        let date = date_label(article.published_ms);
        let title = stack()
            .gap(px(10.))
            .flex_shrink_0()
            .w_full()
            .child(
                div()
                    .text_color(rgb(p.text))
                    .text_size(px(21.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .line_height(px(30.))
                    .child(article.title.clone()),
            )
            .child(
                row()
                    .flex_wrap()
                    .gap(px(9.))
                    .text_size(px(12.))
                    .text_color(rgb(p.muted))
                    .when(!article.label.is_empty(), |d| {
                        d.child(badge(article.label.clone(), p.accent))
                    })
                    .when(!date.is_empty(), |d| d.child(date))
                    .when_some(deadline, |d, deadline| {
                        d.child(div().text_color(rgb(p.accent)).child(deadline))
                    })
                    .when(self.state.marking.contains(&index), |d| {
                        d.child("正在保存已读状态…")
                    }),
            )
            .when(self.state.mark_errors.contains(&index), |d| {
                d.child(
                    row()
                        .flex_wrap()
                        .gap(px(8.))
                        .text_size(px(13.))
                        .text_color(rgb(p.dot))
                        .child("未能保存已读状态。")
                        .child(
                            self.link(
                                "announcement-retry-mark",
                                "重试保存已读",
                                Action::RetryMark(index),
                            )
                            .bg(rgb(p.inset)),
                        ),
                )
            });
        // These are GPUI text nodes populated only by the service's plain-text
        // decoder. Nothing in the document can register a click or an image.
        let body = stack()
            .w_full()
            .min_w_0()
            .p(px(padding))
            .gap(px(18.))
            .flex_shrink_0()
            .child(title)
            .when(
                promo.is_some_and(|p| p.kind == PromoKind::Recharge) && !feed.tiers.is_empty(),
                |d| d.child(self.offers(index, &feed.tiers, width - padding * 2. - 4.)),
            )
            .when(
                !article.body.is_empty() && article.body != article.title,
                |d| {
                    d.child(
                        div()
                            .w_full()
                            .text_size(px(14.))
                            .line_height(px(24.))
                            .text_color(rgb(p.text))
                            .child(text::wrap(&article.body, width - 2. * padding)),
                    )
                },
            )
            .when(!article.extra.is_empty(), |d| {
                d.child(
                    div()
                        .w_full()
                        .text_size(px(13.))
                        .line_height(px(22.))
                        .text_color(rgb(p.muted))
                        .bg(rgb(p.inset))
                        .rounded(px(10.))
                        .p(px(13.))
                        .child(text::wrap(&article.extra, width - 2. * padding - 26.)),
                )
            })
            .when(remindable, |d| {
                d.child(
                    row()
                        .gap(px(8.))
                        .w_full()
                        .flex_wrap()
                        .pt(px(14.))
                        .border_t_1()
                        .border_color(rgb(p.edge))
                        .child(
                            self.link("announcement-today", "今天不再提醒", Action::Snooze(index))
                                .bg(rgb(p.inset)),
                        )
                        .child(self.link(
                            "announcement-never",
                            "不再提醒此活动",
                            Action::Dismiss(index),
                        )),
                )
            });
        div().flex().flex_1().min_w_0().min_h_0().h_full().child(
            stack()
                .id("announcement-detail")
                .w_full()
                .min_h_0()
                .overflow_y_scroll()
                .track_scroll(&overlay.detail_scroll)
                .child(body),
        )
    }
}

fn amount(value: f64) -> String {
    format!("{value:.2}")
        .trim_end_matches('0')
        .trim_end_matches('.')
        .to_owned()
}

impl Desk {
    pub(in crate::desk) fn announcement_bar(&self, width: f32, cx: &Context<Self>) -> Option<Div> {
        if self.entry != Entry::Workspace
            || self.nav.page() != Page::Home
            || self.announcements.open()
            || !self.announcement_current()
        {
            return None;
        }
        let v = View::new(self, cx);
        let (feed, state) = v.state.data()?;
        let p = v.colors;
        let promos = state.active_promos(feed, v.now);
        let featured = if state.bar_visible(v.now) {
            state
                .visible(feed, v.now)
                .or_else(|| promos.first().copied())
        } else {
            None
        };
        let entry = featured
            .or_else(|| {
                v.state
                    .reminder
                    .and_then(|index| feed.entries.get(index))
                    .filter(|entry| entry.promo.is_none())
            })
            .or_else(|| {
                v.state
                    .unseen()
                    .then(|| {
                        feed.entries
                            .iter()
                            .find(|entry| !entry.read && entry.promo.is_none())
                    })
                    .flatten()
            })?;
        let index = feed.entries.iter().position(|e| e.id == entry.id)?;
        let promo = featured.is_some();
        let label = if promo { "活动" } else { "公告" };
        let other = promos
            .iter()
            .find(|other| other.id != entry.id)
            .and_then(|e| feed.entries.iter().position(|entry| entry.id == e.id));
        let offers = featured.is_some_and(|item| {
            item.promo
                .is_some_and(|promo| promo.kind == PromoKind::Recharge)
        }) && !feed.tiers.is_empty();
        let heading = row()
            .w_full()
            .flex_shrink_0()
            .h(px(42.))
            .gap(px(8.))
            .px(px(15.))
            .bg(rgb(if promo { p.tint } else { p.inset }))
            .text_color(rgb(p.accent))
            .child(glyph(if promo { I::CreditCard } else { I::Bell }, 15.))
            .child(
                div()
                    .text_size(px(13.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(label),
            )
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .text_size(px(13.))
                    .text_color(rgb(p.text))
                    .child(entry.short_title()),
            )
            .when(width > 990., |d| {
                d.when_some(entry.promo.and_then(|a| a.deadline(v.now)), |d, time| {
                    d.child(
                        div()
                            .text_size(px(12.))
                            .text_color(rgb(p.muted))
                            .child(time),
                    )
                })
            })
            .when(promo && width > 800., |d| {
                d.when_some(other, |d, other| {
                    d.child(v.link("announcement-other", "其他活动", Action::Detail(other)))
                })
            })
            .child(
                v.link("announcement-see", "查看详情", Action::Detail(index))
                    .text_color(rgb(p.accent))
                    .bg(rgb(p.panel)),
            )
            .when(promo && width >= 600., |d| {
                d.child(v.link("announcement-snooze", "今天不再提醒", Action::Snooze(index)))
            })
            .child(if promo {
                v.icon(
                    "announcement-hide",
                    "今天关闭活动条",
                    I::Close,
                    Action::HideBar,
                )
            } else {
                v.icon("announcement-hide", "关闭公告提示", I::Close, Action::See)
            });
        Some(
            stack()
                .w_full()
                .flex_shrink_0()
                .bg(rgb(if promo { p.tint } else { p.inset }))
                .border_b_1()
                .border_color(rgb(p.edge))
                .child(heading)
                .when(offers, |d| {
                    d.child(v.home_offers(index, &feed.tiers, width))
                }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn amount_labels_keep_cents_without_stripping_significant_zeroes() {
        assert_eq!(amount(120.), "120");
        assert_eq!(amount(12.5), "12.5");
        assert_eq!(amount(10.01), "10.01");
    }
}
