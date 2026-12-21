use super::*;

impl Desk {
    pub(in crate::desk::account) fn dismiss_topup(
        &mut self,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let dismissed = self.account.topup.dismiss();
        if dismissed {
            self.next_topup_quote(w, cx);
        }
        dismissed
    }

    pub(in crate::desk::account) fn topup_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        if a.page != Screen::Wallet || a.wallet_tab != WalletTab::Topup || a.checkout.active() {
            return Ok(());
        }
        let Some(owner) = a.profile().map(|p| p.account) else {
            self.topup_expired(w, cx);
            return Ok(());
        };
        if matches!(
            action,
            Action::Open | Action::Shortfall(_) | Action::Promotion(_)
        ) {
            let prefill = match action {
                Action::Shortfall(amount) if a.realm == Realm::Xingmang && amount > 0 => {
                    Some(Prefill::Shortfall(amount))
                }
                Action::Promotion(amount) if a.realm == Realm::Xingmang && amount > 0 => {
                    Some(Prefill::Promotion(amount))
                }
                Action::Shortfall(_) | Action::Promotion(_) => return Ok(()),
                _ => None,
            };
            if a.topup.owner != Some(owner) || !a.topup.service.as_ref().is_some_and(Topup::current)
            {
                a.topup.exit();
                a.topup = State {
                    owner: Some(owner),
                    service: Some(a.session.as_ref().ok_or(Failure::SessionLost)?.topup()?),
                    fields: Some(Fields::new(w, cx)),
                    ..Default::default()
                };
            }
            let state = &mut a.topup;
            if state.active && state.loading() {
                // A campaign can open an amount while the wallet is loading.
                // Use the latest requested amount when that read completes.
                if prefill.is_some() {
                    state.prefill = prefill;
                }
                return Ok(());
            }
            if state.active && prefill.is_none() && state.nested() {
                return Ok(());
            }
            state.active = true;
            if prefill.is_some() {
                state.cancel();
                state.message = None;
                state.checkout = None;
                state.prefill = prefill;
            }
            if state.stale() || (prefill.is_some() && state.info.is_none()) {
                state.message = None;
                self.topup_reload(false, w, cx);
            } else {
                state.apply_prefill(w, cx);
                self.next_topup_quote(w, cx);
            }
            return Ok(());
        }
        let state = &mut a.topup;
        if !state.active || state.owner != Some(owner) || state.loading() {
            return Ok(());
        }
        if !state.service.as_ref().is_some_and(Topup::current) {
            self.topup_expired(w, cx);
            return Ok(());
        }
        if action == Action::Cancel {
            self.dismiss_topup(w, cx);
            return Ok(());
        }
        if !matches!(state.mode, Mode::Form) {
            if !a.online && state.practice() {
                match action {
                    Action::Confirm(login, attempt)
                        if login == a.generation && attempt == state.attempt =>
                    {
                        self.confirm_practice_topup(w, cx)?
                    }
                    Action::Redeem(login, attempt)
                        if login == a.generation && attempt == state.attempt =>
                    {
                        self.redeem_practice_code(w, cx)
                    }
                    _ => {}
                }
            }
            return Ok(());
        }
        state.checkout = None;
        if action == Action::Refresh && !state.checking() {
            state.message = None;
            self.topup_reload(true, w, cx);
            return Ok(());
        }
        let Some(info) = state.info.as_ref() else {
            return Ok(());
        };
        match action {
            Action::Method(index) => {
                let Some(method) = info.methods().get(index) else {
                    return Ok(());
                };
                let minimum = method.minimum;
                state.method = Some(method.id.clone());
                state.cancel();
                state.message = None;
                if matches!(state.prefill, Some(Prefill::Promotion(_))) {
                    state.apply_prefill(w, cx);
                } else if state.selection(cx).is_none() {
                    state.set_amount(minimum, w, cx);
                }
            }
            Action::Preset(value) | Action::Incentive(value) => {
                // Campaign discounts need not be listed as quick amounts.
                // Confirm this is still the next offer for the current amount.
                let offered = if matches!(action, Action::Incentive(_)) {
                    state
                        .selection(cx)
                        .and_then(|s| info.incentive(s.amount))
                        .is_some_and(|next| next.target == value)
                } else {
                    info.presets().contains(&value)
                };
                if !offered || state.current_method().is_none_or(|m| value < m.minimum) {
                    return Ok(());
                }
                state.cancel();
                state.message = None;
                state.prefill = None;
                state.set_amount(value, w, cx);
            }
            Action::RetryQuote if !state.checking() => {
                let Some(selected) = state.selection(cx) else {
                    return Ok(());
                };
                if !matches!(state.estimate(&selected), Some(None)) {
                    return Ok(());
                }
                state.cancel();
                state.quotes.retain(|(key, _)| *key != selected);
                state.message = None;
            }
            Action::Review if !a.online && state.practice() && !state.checking() => {
                let Some(selected) = state.selection(cx) else {
                    return Ok(());
                };
                let shown = state.estimate(&selected).cloned().flatten();
                state.cancel();
                state.message = None;
                let Some((service, info)) = state.service.as_ref().zip(state.info.as_ref()) else {
                    return Ok(());
                };
                match service.choose(info, &selected.method, selected.amount) {
                    Ok(choice) => self.run_topup_read(
                        Read::Review(Box::new((selected, choice, shown))),
                        w,
                        cx,
                    ),
                    Err(problem) => self.topup_problem(problem, w, cx),
                }
                return Ok(());
            }
            Action::OpenRedeem
                if !a.online && state.practice() && info.redeem_enabled() && !state.checking() =>
            {
                state.cancel();
                state.message = None;
                let field = cx.new(|c| {
                    InputState::new(w, c)
                        .placeholder("输入示例充值码")
                        .masked(true)
                        .validate(|s, _| s.len() <= 256 && !s.chars().any(char::is_control))
                });
                field.update(cx, |f, c| f.focus(w, c));
                state.mode = Mode::Redeem(field);
                return Ok(());
            }
            _ => return Ok(()),
        }
        self.next_topup_quote(w, cx);
        Ok(())
    }

    pub(super) fn topup_custom_edited(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.topup_visible() || self.account.checkout.active() {
            return;
        }
        let state = &mut self.account.topup;
        if state.loading() || !matches!(state.mode, Mode::Form) {
            return;
        }
        let current = state.custom(cx);
        if current == state.committed_amount {
            return;
        }
        state.committed_amount = current;
        state.prefill = None;
        state.cancel();
        state.message = None;
        state.checkout = None;
        if let Some(info) = &state.info {
            state.quotes.retain(|(s, _)| {
                info.presets()
                    .iter()
                    .take(PRESET_LIMIT)
                    .any(|&v| s.amount == v)
            });
        }
        if self.account.online && !state.custom(cx).is_empty() {
            let generation = self.account.generation;
            let attempt = state.attempt;
            state.debounce = Some(cx.spawn_in(w, async move |this, c| {
                c.background_executor()
                    .timer(Duration::from_millis(500))
                    .await;
                let _ = this.update_in(c, |desk, w, c| {
                    if desk.topup_visible()
                        && desk.account.generation == generation
                        && desk.account.topup.attempt == attempt
                    {
                        desk.account.topup.debounce = None;
                        desk.next_topup_quote(w, c);
                        c.notify();
                    }
                });
            }));
        } else {
            self.next_topup_quote(w, cx);
        }
        cx.notify();
    }

    // This is the only ticket-producing path. It is reached by a second,
    // explicit click in the practice-only review screen, never by a read.
    fn confirm_practice_topup(
        &mut self,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let state = &mut self.account.topup;
        if !matches!(state.mode, Mode::Review(_)) {
            return Ok(());
        }
        let Mode::Review(approval) = std::mem::take(&mut state.mode) else {
            return Ok(());
        };
        let Some(service) = state
            .service
            .as_ref()
            .filter(|s| s.current() && s.practice())
        else {
            return Err(Failure::Stale);
        };
        if state.selection(cx).as_ref() != Some(&approval.selection) {
            service.cancel();
            state.message = Some((false, "金额或支付方式已改变，请重新核对。".into()));
            return Ok(());
        }
        let Some(method) = state.current_method() else {
            return Err(Failure::Stale);
        };
        let quote = approval.review.quote();
        let summary = (
            quote::payable(quote.payable_cny()),
            quote::credited(quote.offer().credited_usd),
            view::method_label(method),
        );
        match service.order(approval.review, true) {
            Ok(ticket) => {
                state.checkout = Some(summary);
                self.present_checkout(ticket, w, cx)?;
                self.next_topup_quote(w, cx);
            }
            Err(problem) => self.topup_problem(problem, w, cx),
        }
        Ok(())
    }

    fn redeem_practice_code(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let a = &mut self.account;
        let state = &mut a.topup;
        let Mode::Redeem(input) = &state.mode else {
            return;
        };
        let Some(info) = state.info.as_ref().filter(|i| i.redeem_enabled()) else {
            return;
        };
        let Some(service) = state
            .service
            .as_ref()
            .filter(|s| s.current() && s.practice())
        else {
            return;
        };
        // Keep the code out of copyable commands, async jobs, messages and
        // captures. Recreate the masked editor on each fresh attempt.
        let value = Secret::new(input.read(cx).value().trim().to_owned());
        if value.is_empty() {
            state.message = Some((false, "请输入充值码。".into()));
            return;
        }
        let result = service.redeem(info, &value);
        drop(value);
        input.update(cx, |f, c| f.set_value("", w, c));
        match result {
            Ok(redemption) => {
                // Only the in-memory practice transport can reach this event.
                // An absent conversion rate yields a non-numeric message.
                let unit = service.quota_per_unit();
                let message = redemption.message(unit);
                state.cancel();
                state.message = Some((true, format!("演练结果 · {message}，不影响真实账号。")));
                self.wallet_changed(w, cx);
                if self.topup_visible() {
                    self.topup_reload(true, w, cx);
                }
            }
            Err(error) if error.failure() == Some(Failure::SessionLost) => {
                self.topup_expired(w, cx)
            }
            Err(error) => state.message = Some((false, error.message())),
        }
    }

    pub(super) fn topup_problem(
        &mut self,
        problem: Problem,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if problem.failure() == Some(Failure::SessionLost) {
            self.topup_expired(w, cx);
            return;
        }
        let state = &mut self.account.topup;
        state.cancel();
        state.info = None;
        state.quotes.clear();
        state.read_at = Some(Instant::now());
        state.message = Some((false, problem.message()));
    }
}
