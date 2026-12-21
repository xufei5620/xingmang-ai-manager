use super::*;
use xingmang_account_service::checkout::Ticket as CheckoutTicket;

pub(super) enum Effect {
    None,
    Saved,
    Purchased,
    Shortfall(u64),
    Checkout(Box<CheckoutTicket>),
}

impl Desk {
    pub(in crate::desk::account) fn plans_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        if a.page != Screen::Wallet
            || a.wallet_tab != WalletTab::Plans
            || a.checkout.active()
            || a.closing
        {
            return Ok(());
        }
        let owner = a.profile().ok_or(Failure::SessionLost)?.account;
        let state = &mut a.plans;
        if action == Action::Open {
            state.exit();
            state.active = true;
        } else if !state.active {
            return Ok(());
        }
        // Desktop checkout is an offline exercise. Never even acquire an
        // account service for a connected session on this tab.
        if a.online {
            state.problem = Some("当前版本仅支持在练习账号中体验套餐与续费。");
            return Ok(());
        }
        if state.service.is_none() {
            state.service = Some(a.session.as_ref().ok_or(Failure::SessionLost)?.plans()?);
        }
        if !state.service.as_ref().is_some_and(Plans::practice) {
            state.problem = Some("仅可在练习账号中查看和模拟购买套餐。");
            return Ok(());
        }
        let result = state.act(owner, action);
        match result {
            Ok(Effect::None) => {}
            Ok(Effect::Saved) => {
                self.wallet_changed(w, cx);
                self.account.notice = Some("已保存练习账号的扣费顺序。");
            }
            Ok(Effect::Purchased) => {
                self.wallet_changed(w, cx);
                self.account.notice = Some("模拟购买成功，未扣除真实余额。");
            }
            Ok(Effect::Shortfall(amount)) => {
                self.account_do(Do::Topup(topup::Action::Shortfall(amount)), w, cx);
            }
            Ok(Effect::Checkout(ticket)) => self.present_checkout(*ticket, w, cx)?,
            Err(Problem::Service(Failure::SessionLost)) => {
                a.session = None;
                a.flow.sign_out();
                a.reset_form(Screen::Login, w, cx);
                a.notice = Some(Failure::SessionLost.message());
                self.sync_after_account_switch(w, cx);
            }
            Err(problem) => {
                if matches!(
                    problem,
                    Problem::Unconfirmed | Problem::Service(Failure::Stale)
                ) {
                    a.plans.decision = None;
                    a.plans.page = None;
                    a.plans.problem = Some(problem.message());
                } else {
                    a.notice = Some(problem.message());
                }
            }
        }
        Ok(())
    }
}

impl State {
    pub(in crate::desk::account) fn refresh_after_checkout(&mut self) {
        if self.active {
            self.reload();
        }
    }

    fn reload(&mut self) {
        self.decision = None;
        self.checkout = None;
        self.expanded = None;
        self.serial = self.serial.wrapping_add(1);
        let Some(service) = self.service.as_ref().filter(|s| s.practice()) else {
            return;
        };
        match service.load() {
            Ok(data) if service.owns(&data) => {
                self.page = Some(data);
                self.problem = None;
            }
            Ok(_) => {
                self.page = None;
                self.problem = Some(Failure::Stale.message());
            }
            Err(problem) => {
                self.page = None;
                self.problem = Some(problem.message());
            }
        }
    }

    pub(super) fn act(&mut self, owner: AccountId, action: Action) -> Result<Effect, Problem> {
        let Some(service) = self
            .service
            .as_ref()
            .filter(|s| s.practice() && s.account() == owner)
        else {
            self.exit();
            return Err(Problem::Service(Failure::Stale));
        };
        if matches!(action, Action::Open | Action::Refresh) && self.decision.is_none() {
            self.reload();
            return Ok(Effect::None);
        }
        if action == Action::Restore {
            if let Some(id) = self.simulated {
                service.simulate(id, SampleChange::Restore)?;
                self.simulated = None;
                self.reload();
            }
            return Ok(Effect::None);
        }
        if action == Action::Cancel {
            self.dismiss();
            return Ok(Effect::None);
        }
        let Some(page) = self
            .page
            .as_ref()
            .filter(|p| service.owns(p) && p.account() == owner)
        else {
            return Err(Problem::Service(Failure::Stale));
        };
        match (&mut self.decision, action) {
            (None, Action::Cycle(cycle)) => {
                self.expanded = None;
                self.cycle = cycle;
            }
            (None, Action::Expand(id))
                if plan_by_id(page, id)
                    .is_some_and(|plan| self.cycle.accepts(plan.duration_unit())) =>
            {
                self.expanded = (self.expanded != Some(id)).then_some(id);
            }
            (None, Action::Preference(pref))
                if page.show_preference()
                    && owner.realm() == Realm::Xingmang
                    && page.preference != Some(pref) =>
            {
                self.decision = Some(Decision::Preference(pref));
            }
            (None, Action::Select(id) | Action::Renew(id)) => {
                let Some(plan) = plan_by_id(page, id).filter(|p| match action {
                    Action::Renew(_) => page.renewal(id).is_some(),
                    _ => self.cycle.accepts(p.duration_unit()),
                }) else {
                    return Ok(Effect::None);
                };
                let renewing = owner.realm() == Realm::Xingmang && page.renewal(id).is_some();
                let purchase = Purchase::prepare(service, page, plan, renewing, None)?;
                self.decision = Some(Decision::Purchase(Box::new(purchase)));
            }
            (Some(Decision::Purchase(order)), Action::Method(index, serial))
                if self.serial == serial && !order.gone && !order.simulated =>
            {
                let Some(plan) = plan_by_id(page, order.id) else {
                    return Ok(Effect::None);
                };
                let Some(method) = methods(page, plan).into_iter().nth(index) else {
                    return Ok(Effect::None);
                };
                if order.method.as_ref() == Some(&method) {
                    return Ok(Effect::None);
                }
                let mut fresh =
                    Purchase::prepare(service, page, plan, order.renewing, Some(&method))?;
                fresh.warning = order.warning.take();
                **order = fresh;
            }
            (Some(Decision::Purchase(order)), Action::Shortfall(serial))
                if self.serial == serial && !order.gone && !order.simulated =>
            {
                if let Some(amount) = plan_by_id(page, order.id).and_then(|p| shortfall(page, p)) {
                    self.dismiss();
                    return Ok(Effect::Shortfall(amount));
                }
            }
            (Some(Decision::Purchase(order)), Action::Simulate(index, serial))
                if self.serial == serial =>
            {
                let Some((_, change)) = CHANGES.into_iter().nth(index) else {
                    return Ok(Effect::None);
                };
                if order.gone
                    || order.proof.is_none()
                    || order.simulated
                    || self.simulated.is_some()
                    || (change == SampleChange::BalanceOff && order.method != Some(Method::Balance))
                {
                    return Ok(Effect::None);
                }
                service.simulate(order.id, change)?;
                order.simulated = true;
                self.simulated = Some(order.id);
            }
            (Some(_), Action::Confirm(serial)) if self.serial == serial => return self.confirm(),
            _ => return Ok(Effect::None),
        }
        self.serial = self.serial.wrapping_add(1);
        Ok(Effect::None)
    }

    fn confirm(&mut self) -> Result<Effect, Problem> {
        let Some(service) = &self.service else {
            return Ok(Effect::None);
        };
        let Some(page) = &self.page else {
            return Ok(Effect::None);
        };
        let Some(decision) = self.decision.take() else {
            return Ok(Effect::None);
        };
        // A replayed Enter/click may not confirm a revised price or reuse
        // the original one-shot proof, even when the plan id is unchanged.
        self.serial = self.serial.wrapping_add(1);
        match decision {
            Decision::Preference(preference) => {
                if !page.show_preference() || page.account().realm() != Realm::Xingmang {
                    return Ok(Effect::None);
                }
                let updated = service.set_preference(page, preference, true)?;
                if !service.owns(&updated) || updated.preference != Some(preference) {
                    self.reload();
                    return Err(Problem::Service(Failure::Stale));
                }
                self.page = Some(updated);
                Ok(Effect::Saved)
            }
            Decision::Purchase(mut order) => {
                let Some(proof) = order.proof.take() else {
                    self.decision = Some(Decision::Purchase(order));
                    return Ok(Effect::None);
                };
                let summary = (
                    proof.plan().price_text(),
                    proof.plan().title.clone(),
                    proof.method().label().to_owned(),
                );
                let result = service.confirm(proof)?;
                match result {
                    Outcome::Changed(latest) | Outcome::Gone(latest) => {
                        if !service.owns(&latest) {
                            return Err(Problem::Service(Failure::Stale));
                        }
                        let previous = plan_by_id(page, order.id);
                        if let Some(plan) = plan_by_id(&latest, order.id) {
                            let warning = change_notice(previous, plan, order.method.as_ref());
                            let fresh = Purchase::prepare(
                                service,
                                &latest,
                                plan,
                                order.renewing,
                                order.method.as_ref(),
                            );
                            self.page = Some(latest);
                            *order = fresh?;
                            order.warning = Some(warning);
                        } else {
                            order.gone = true;
                            order.simulated = false;
                            order.warning =
                                Some("此套餐已下架，无法继续。请返回查看其他套餐。".to_owned());
                            self.page = Some(latest);
                        }
                        self.decision = Some(Decision::Purchase(order));
                        Ok(Effect::None)
                    }
                    Outcome::Purchased(updated) => {
                        if let Some(data) = updated.filter(|p| service.owns(p)) {
                            self.page = Some(data);
                        } else {
                            self.reload();
                        }
                        Ok(Effect::Purchased)
                    }
                    Outcome::Checkout(ticket) => {
                        // The consumed proof invalidates its page. Refresh
                        // eligibility before returning from a closed ticket.
                        self.reload();
                        self.checkout = Some(summary);
                        Ok(Effect::Checkout(Box::new(ticket)))
                    }
                }
            }
        }
    }
}

fn change_notice(previous: Option<&Plan>, plan: &Plan, selected: Option<&Method>) -> String {
    if let Some(old) = previous
        && (old.price_micros != plan.price_micros || old.currency != plan.currency)
    {
        return format!(
            "价格已从 {} 调整为 {}，请核对后重新确认。",
            old.price_text(),
            plan.price_text()
        );
    }
    if selected == Some(&Method::Balance) && !plan.allow_balance_pay {
        return "当前套餐已关闭余额支付，请重新选择支付方式。".into();
    }
    "套餐内容或支付方式已更新，请核对后重新确认。".into()
}
