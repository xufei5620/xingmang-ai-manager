//! Adapted from the AGY code, statistics and invitee cards. The existing
//! account theme supplies the palette, surface shadows and action buttons.
use super::*;

#[cfg(target_os = "windows")]
const CODE_FONT: &str = "Cascadia Mono";
#[cfg(target_os = "macos")]
const CODE_FONT: &str = "SF Mono";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
const CODE_FONT: &str = "DejaVu Sans Mono";

impl Surface<'_, '_> {
    pub(super) fn summary(&self, page: &InvitePage) -> Div {
        let cards = div()
            .flex()
            .w_full()
            .min_w_0()
            .gap(px(self.layout.section_gap))
            .when(!self.layout.two_columns, |d| d.flex_col())
            .child(
                self.share(page)
                    .when(self.layout.two_columns, |d| d.flex_1()),
            )
            .child(
                self.rebates(page)
                    .when(self.layout.two_columns, |d| d.flex_1()),
            );
        #[cfg(feature = "ui-tests")]
        let cards = super::super::probe::observe_cards(cards);
        cards
    }

    fn share(&self, page: &InvitePage) -> Div {
        let s = self.style;
        let code = page
            .code
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let link = code.is_some() && page.link.as_deref().is_some_and(|s| !s.is_empty());
        s.amount_card()
            .p(px(self.layout.card_padding))
            .gap(px(12.))
            .child(
                row()
                    .gap(px(8.))
                    .child(glyph(I::Link, 16.).text_color(rgb(s.accent)))
                    .child(s.title("我的邀请码")),
            )
            .child(
                div()
                    .w_full()
                    .min_w_0()
                    .font_family(CODE_FONT)
                    .truncate()
                    .text_size(px(if code.is_some_and(|v| v.chars().count() > 14) {
                        18.
                    } else {
                        self.layout.code_font_size
                    }))
                    .line_height(px(self.layout.code_font_size + 8.))
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(s.number))
                    .child(code.unwrap_or("—").to_owned()),
            )
            .child(
                s.note(rule_text(page.rate_percent.as_deref()))
                    .line_height(px(20.))
                    .text_color(rgb(s.detail)),
            )
            .when(self.layout.two_columns, |d| d.child(gap()))
            .child(s.divider())
            .child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .when(self.layout.stack_actions, |r| r.flex_col().items_start())
                    .child(self.button(
                        "account-invite-code-copy",
                        Action::CopyCode(self.stamp),
                        I::Copy,
                        "复制邀请码",
                        false,
                        code.is_some(),
                    ))
                    .child(self.button(
                        "account-invite-link",
                        Action::CopyLink(self.stamp),
                        I::Link,
                        "复制邀请链接",
                        true,
                        link,
                    )),
            )
    }

    fn rebates(&self, page: &InvitePage) -> Div {
        let s = self.style;
        let practice = self.state.practice(self.desk.account.online);
        let metric = |label: &'static str, value: String, focus: bool| {
            row()
                .w_full()
                .min_w_0()
                .min_h(px(26.))
                .gap(px(8.))
                .flex_wrap()
                .child(s.note(label).text_size(px(13.)).text_color(rgb(s.detail)))
                .child(gap())
                .child(
                    s.title(value)
                        .font_family(CODE_FONT)
                        .text_right()
                        .when(focus, |d| {
                            d.text_size(px(20.))
                                .line_height(px(26.))
                                .text_color(rgb(s.number))
                        }),
                )
        };
        panel(s)
            .p(px(self.layout.card_padding))
            .gap(px(8.))
            .child(
                row()
                    .gap(px(8.))
                    .flex_wrap()
                    .child(s.title("邀请成绩"))
                    .child(gap())
                    .when(page.whole_only(), |r| {
                        r.child(badge("仅支持全额转入", s.info))
                    })
                    .when(!page.whole_only(), |r| {
                        r.child(glyph(I::Coins, 16.).text_color(rgb(s.accent)))
                    }),
            )
            .child(metric("已邀请", format!("{} 人", page.count), false))
            .child(s.divider())
            .child(metric("可转入余额", money(&page.available), true))
            .child(s.divider())
            .child(metric("累计获得返利", money(&page.history), false))
            .when(self.layout.two_columns, |d| d.child(gap()))
            .child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(s.note(if practice {
                        "只更新练习余额"
                    } else {
                        "联网账号仅供查看"
                    }))
                    .child(gap())
                    .child(self.button(
                        "account-invite-transfer",
                        Action::Transfer(self.stamp),
                        I::Zap,
                        page.transfer_label(),
                        page.can_transfer() && practice,
                        practice && page.can_transfer(),
                    )),
            )
    }

    pub(super) fn rules(&self, page: &InvitePage) -> Div {
        let s = self.style;
        let how = valid_rate(page.rate_percent.as_deref()).map_or_else(
            || "好友每笔充值到账后，按当前账号的返利比例计入返利。".to_owned(),
            |rate| format!("好友每笔充值到账后，按 {rate}% 计入返利。"),
        );
        let steps = [
            (
                "01",
                "分享邀请码或链接",
                "好友通过链接注册，或在注册时填写您的邀请码，即可绑定。",
            ),
            ("02", "好友充值计入返利", how.as_str()),
            ("03", "转入账户余额", "转入余额后，可用于调用模型和工具。"),
        ];
        stack()
            .w_full()
            .min_w_0()
            .rounded(px(12.))
            .bg(rgb(s.well))
            .p(px(self.layout.card_padding))
            .gap(px(13.))
            .child(s.title("返利如何获得与使用"))
            .child(
                div()
                    .flex()
                    .w_full()
                    .gap(px(if self.layout.compact { 10. } else { 18. }))
                    .when(self.layout.compact, |d| d.flex_col())
                    .children(steps.into_iter().map(|(index, title, detail)| {
                        row()
                            .items_start()
                            .min_w_0()
                            .gap(px(8.))
                            .when(!self.layout.compact, |d| d.flex_1())
                            .child(badge(index, s.accent))
                            .child(
                                stack()
                                    .min_w_0()
                                    .flex_1()
                                    .gap(px(4.))
                                    .child(s.title(title).text_size(px(13.)))
                                    .child(s.note(detail.to_owned()).text_color(rgb(s.detail))),
                            )
                    })),
            )
    }

    pub(super) fn records(&self, page: &InvitePage) -> Div {
        let s = self.style;
        let year = jiff::Zoned::now().year();
        panel(s)
            .p(px(self.layout.card_padding))
            .gap(px(12.))
            .child(
                row()
                    .gap(px(8.))
                    .child(s.title("邀请记录"))
                    .child(gap())
                    .child(s.note(format!("{} 条记录", page.invitees.len()))),
            )
            .children(page.invitees.iter().map(|person| {
                let name = person
                    .email
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        person
                            .username
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    })
                    .unwrap_or("—");
                let joined = person
                    .created_at
                    .as_deref()
                    .and_then(|date| joined_label(date, year));
                stack()
                    .w_full()
                    .min_w_0()
                    .gap(px(10.))
                    .child(s.divider())
                    .child(
                        row()
                            .w_full()
                            .min_w_0()
                            .gap(px(10.))
                            .flex_wrap()
                            .child(
                                row()
                                    .size(px(30.))
                                    .flex_shrink_0()
                                    .justify_center()
                                    .rounded_full()
                                    .border_1()
                                    .border_color(rgb(s.line))
                                    .bg(rgb(s.well))
                                    .child(
                                        glyph(I::CircleUserRound, 15.).text_color(rgb(s.detail)),
                                    ),
                            )
                            .child(
                                stack()
                                    .flex_1()
                                    .min_w(px(120.))
                                    .gap(px(2.))
                                    .child(s.title(name.to_owned()).truncate())
                                    .when_some(joined, |d, date| d.child(s.note(date))),
                            )
                            .child(badge(
                                format!("已返利 {}", money(&person.total_rebate)),
                                s.ok,
                            )),
                    )
            }))
    }
}

fn joined_label(raw: &str, year: i16) -> Option<String> {
    let date = raw.parse::<jiff::civil::Date>().ok()?;
    let day = format!("{}月{}日注册", date.month(), date.day());
    Some(if date.year() == year {
        day
    } else {
        format!("{}年{day}", date.year())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invitation_breakpoints_use_the_workbench_content_width() {
        let narrow = Layout::new(670.);
        let wide = Layout::new(970.);
        assert!(narrow.compact && !narrow.two_columns);
        assert!(wide.two_columns && !wide.compact);
        assert!(narrow.card_padding < wide.card_padding);
        assert!(narrow.review_width < wide.review_width);
        assert!(Layout::new(320.).stack_actions);
        assert!(!Layout::new(780.).stack_actions);
    }

    #[test]
    fn join_dates_omit_only_the_current_year() {
        assert_eq!(
            joined_label("2026-07-10", 2026).as_deref(),
            Some("7月10日注册")
        );
        assert_eq!(
            joined_label("2026-07-10", 2027).as_deref(),
            Some("2026年7月10日注册")
        );
        assert_eq!(joined_label("2026-02-31", 2026), None);
    }
}
