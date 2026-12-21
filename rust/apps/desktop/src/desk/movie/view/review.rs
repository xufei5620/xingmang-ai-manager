use super::{composer::card, *};
use xingmang_account_core::video::Request;

// Keep the exact reviewed values. A price or account change between pointer
// down and dispatch must not authorize a different paid request.
pub(super) struct Confirmation {
    stamp: Arc<()>,
    history_ticket: Arc<()>,
    request: Request,
    aspect: Aspect,
    quote: String,
    repeat: bool,
    same: bool,
    no_estimate: bool,
    acknowledged: bool,
}

fn no_estimate(session: &Session) -> bool {
    let request = &session.request;
    !session.offline()
        && session
            .prices
            .as_ref()
            .and_then(|list| list.per_call_usd(&request.model, &request.group))
            .is_none()
}

impl Confirmation {
    pub(super) fn new(session: &Session, previous: Option<&Request>) -> Self {
        Self {
            stamp: session.stamp.clone(),
            history_ticket: session.history_ticket.clone(),
            request: session.request.clone(),
            aspect: session.aspect,
            quote: session.quote(),
            repeat: session.needs_confirmation(),
            same: previous.is_some_and(|last| session.payload("review").as_ref() == Ok(last)),
            no_estimate: no_estimate(session),
            acknowledged: false,
        }
    }

    pub(super) fn current(&self, session: &Session) -> bool {
        Arc::ptr_eq(&self.stamp, &session.stamp)
            && Arc::ptr_eq(&self.history_ticket, &session.history_ticket)
            && self.request == session.request
            && self.aspect == session.aspect
            && self.quote == session.quote()
            && self.repeat == session.needs_confirmation()
            && self.no_estimate == no_estimate(session)
    }

    fn needs_ack(&self) -> bool {
        self.repeat || self.same || self.no_estimate
    }

    fn action(&self, session: &Session) -> Option<Action> {
        if session.prices_busy() || !self.current(session) {
            return None;
        }
        if self.needs_ack() && !self.acknowledged {
            return None;
        }
        Some(if self.repeat {
            Action::ConfirmGenerate
        } else {
            Action::Generate
        })
    }
}

impl Desk {
    pub(super) fn review_movie(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.movie_ready() || self.movie_panel.composing(cx) {
            return;
        }
        self.save_movie_draft(w, cx);
        if !self.allow_movie_submit(cx) {
            cx.notify();
            return;
        }
        self.refresh_movie_prices(w, cx);
        let review = Confirmation::new(&self.movie, self.movie_panel.last_submit.as_ref());
        self.movie_panel
            .set_sheet(Some(Sheet::Confirm(Box::new(review))));
        w.focus(&self.focus, cx);
        cx.notify();
    }

    fn confirm_movie(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(Sheet::Confirm(check)) = &self.movie_panel.sheet else {
            return;
        };
        let Some(action) = check
            .action(&self.movie)
            .filter(|_| self.allow_movie_submit(cx))
        else {
            cx.notify();
            return;
        };
        // Remove the control before dispatch so duplicate clicks cannot send twice.
        self.movie_panel.set_sheet(None);
        self.movie_panel.scroll.set_offset(Point::default());
        self.movie_action(action, w, cx);
        if !self.movie.offline() && self.movie.can_stop() {
            // Normalize through the same payload builder, with a constant local
            // comparison key. The service always gets a fresh request ID.
            self.movie_panel.last_submit = self.movie.payload("review").ok();
        }
        self.focus_movie_prompt(w, cx);
        cx.notify();
    }

    fn movie_confirmation(&self, check: &Confirmation, p: Palette, cx: &Context<Self>) -> Div {
        if self.movie.prices_busy() {
            return stack().child(p.note("正在核对视频费用，请稍候…"));
        }
        if !check.current(&self.movie) || !self.allow_movie_submit(cx) {
            return stack()
                .gap(px(10.))
                .child(
                    p.note("模型、费用或任务状态已变化，请返回核对后再提交。")
                        .text_color(rgb(p.warn)),
                )
                .child(
                    self.movie_button(p, "movie-cancel", "返回核对", Self::close_movie_sheet, cx)
                        .child("返回核对"),
                );
        }
        let offline = self.movie.offline();
        let request = &check.request;
        let label = if offline {
            "开始练习"
        } else {
            "开始生成"
        };
        let setting = format!(
            "{} · {} 秒 · {}",
            check.aspect.label(),
            request.params.seconds,
            if request.image_asset_ids.is_empty() {
                "仅文字"
            } else {
                "含 1 张开头图"
            }
        );
        let mut body = stack()
            .w_full()
            .min_w_0()
            .gap(px(12.))
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(request.model.clone())
                    .truncate(),
            )
            .child(p.note(format!("{} · {setting}", request.group)))
            .when(!request.image_asset_ids.is_empty(), |v| {
                v.child(self.movie_frame(94., p))
            })
            .child(
                div()
                    .w_full()
                    .text_size(px(13.))
                    .line_height(px(21.))
                    .child(request.prompt.trim().to_owned()),
            )
            .child(
                div()
                    .w_full()
                    .rounded(px(8.))
                    .p(px(10.))
                    .bg(rgb(p.soft))
                    .text_color(rgb(p.accent))
                    .line_height(px(21.))
                    .child(check.quote.clone()),
            );
        if !offline {
            body =
                body.child(p.note("生成可能需要几分钟。停止等待后，服务端仍可能继续生成并计费。"));
        }
        let mut buttons = row().w_full().justify_end().flex_wrap().gap(px(8.)).child(
            self.movie_button(p, "movie-cancel", "取消", Self::close_movie_sheet, cx)
                .child("取消"),
        );
        if check.repeat {
            body = body.child(p.note("上次任务可能已受理。建议先查询原任务和用量账单。继续将另发一单，可能重复计费。").text_color(rgb(p.warn)));
        } else if check.same {
            body = body.child(
                p.note("描述和设置与上次相同。继续将提交新的付费请求。")
                    .text_color(rgb(p.warn)),
            );
        }
        if check.no_estimate {
            body = body.child(
                p.note("当前分组暂时无法估算费用。生成仍会计费，实际费用以账单为准。")
                    .text_color(rgb(p.warn)),
            );
        }
        if check.needs_ack() {
            let ack = check.acknowledged;
            let text = if check.repeat || check.same {
                "我已了解可能重复计费"
            } else {
                "我已了解费用暂时未知"
            };
            body = body.child(
                row().child(
                    self.movie_button(
                        p,
                        "movie-ack",
                        text,
                        |s, _, c| {
                            if let Some(Sheet::Confirm(check)) = &mut s.movie_panel.sheet {
                                check.acknowledged = !check.acknowledged;
                                c.notify();
                            }
                        },
                        cx,
                    )
                    .role(Role::CheckBox)
                    .aria_toggled(if ack { Toggled::True } else { Toggled::False })
                    .child(
                        row()
                            .size(px(16.))
                            .justify_center()
                            .rounded(px(4.))
                            .border_1()
                            .border_color(rgb(if ack { p.accent } else { p.border }))
                            .when(ack, |b| {
                                b.bg(rgb(p.soft))
                                    .child(glyph(I::Check, 13.).text_color(rgb(p.accent)))
                            }),
                    )
                    .child(text),
                ),
            );
        }
        if !check.needs_ack() || check.acknowledged {
            buttons = buttons.child(
                self.movie_button(p.primary(), "movie-confirm", label, Self::confirm_movie, cx)
                    .child(label),
            );
        } else {
            buttons = buttons.child(
                p.note(label)
                    .bg(rgb(p.hover))
                    .px(px(12.))
                    .py(px(6.))
                    .rounded(px(8.)),
            );
        }
        body.child(buttons)
    }

    pub(super) fn movie_sheet(
        &self,
        sheet: &Sheet,
        available: f32,
        height: f32,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let (title, width) = match sheet {
            Sheet::Models => ("选择视频模型", 560.),
            Sheet::Frame => ("开头图", 860.),
            Sheet::Confirm(_) if self.movie.offline() => ("确认离线练习", 510.),
            Sheet::Confirm(_) => ("生成 1 段视频？", 510.),
        };
        let width = available.min(width);
        let sheet_view = stack().flex_1().min_h_0().w_full().items_center().child(
            row()
                .flex_shrink_0()
                .w(px(width))
                .py(px(12.))
                .gap(px(8.))
                .child(heading(title).flex_1().min_w_0())
                .child(
                    self.movie_button(
                        p,
                        "movie-close",
                        "关闭并返回视频创作",
                        Self::close_movie_sheet,
                        cx,
                    )
                    .child(glyph(I::X, 15.))
                    .child("关闭"),
                ),
        );
        let content = match sheet {
            Sheet::Models => return sheet_view.child(self.movie_models(width, p, cx)),
            Sheet::Frame => self.movie_frame((height - 210.).clamp(150., 640.), p),
            Sheet::Confirm(check) => self.movie_confirmation(check, p, cx),
        };
        sheet_view.child(
            stack()
                .id("movie-sheet-scroll")
                .w_full()
                .min_h_0()
                .flex_1()
                .items_center()
                .overflow_y_scroll()
                .track_scroll(&self.movie_panel.list)
                .child(card(p).w(px(width)).mb(px(18.)).child(content)),
        )
    }
}

#[cfg(test)]
#[test]
fn a_changed_quote_or_an_unconfirmed_task_cannot_reuse_an_earlier_confirmation() {
    use crate::desk::movie::Scope;
    use xingmang_account_core::{AccountId, Realm};

    // A synthetic scope is sufficient to exercise paid copy. No service or
    // directory is attached, and the returned actions are never dispatched.
    let marker = Arc::new(());
    let mut session = Session {
        scope: Some(Scope {
            account: AccountId::new(Realm::Xingmang, 1),
            marker: Arc::downgrade(&marker),
            live: true,
        }),
        ..Default::default()
    };
    session.practice();
    session.request.prompt = "山谷中的薄雾".into();
    let mut first = Confirmation::new(&session, None);
    assert!(first.no_estimate && first.action(&session).is_none());
    first.acknowledged = true;
    assert!(matches!(first.action(&session), Some(Action::Generate)));
    session.prices_loading = true;
    assert!(first.action(&session).is_none());
    session.prices_loading = false;
    session.balance_usd = Some(0.78);
    assert!(first.action(&session).is_none());
    let earlier = session.payload("review").unwrap();
    let mut second = Confirmation::new(&session, Some(&earlier));
    assert!(second.same && second.action(&session).is_none());
    second.acknowledged = true;
    assert!(matches!(second.action(&session), Some(Action::Generate)));
    session.unconfirmed = 1;
    assert!(second.action(&session).is_none());
    let mut with_risk = Confirmation::new(&session, None);
    assert!(with_risk.action(&session).is_none());
    with_risk.acknowledged = true;
    assert!(matches!(
        with_risk.action(&session),
        Some(Action::ConfirmGenerate)
    ));
    session.history_ticket = Arc::new(());
    assert!(with_risk.action(&session).is_none());
    let next = Confirmation::new(&session, None);
    session.unconfirmed = 0;
    assert!(!next.current(&session));
}
