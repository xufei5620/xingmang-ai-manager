use super::*;

use xingmang_account_service::orders::Orders;

impl Desk {
    pub(in crate::desk::account) fn present_checkout(
        &mut self,
        ticket: CheckoutTicket,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        // No fallback to a web browser, clipboard or connected order reader.
        // This panel can only commit an in-memory practice order.
        if a.online || a.closing || self.nav.page() != Page::Account || a.page != Screen::Wallet {
            return Err(Failure::Stale);
        }
        let owner = ticket.account();
        let (watch, login) = a.identity.as_ref().ok_or(Failure::SessionLost)?;
        if watch.current() != Some(owner) || a.profile().is_none_or(|p| p.account != owner) {
            return Err(Failure::SessionLost);
        }
        let purpose = ticket.purpose();
        let summary = match (purpose, a.wallet_tab) {
            (Purpose::Topup, WalletTab::Topup) => a.topup.checkout_summary(),
            (Purpose::Subscription, WalletTab::Plans) => a.plans.checkout_summary(),
            _ => return Err(Failure::Stale),
        };
        let reader = a.session.as_ref().ok_or(Failure::SessionLost)?.orders()?;
        let state = &mut a.checkout;
        let id = state.start(ticket, watch, login, summary, now_ms())?;
        // The timer outlives the visible panel. It also runs while a worker
        // is reading an order, so a slow result cannot postpone expiry.
        state.timer = Some(cx.spawn_in(w, async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                let keep = this.update_in(cx, |desk, w, c| desk.checkout_step(id, &reader, w, c));
                if !matches!(keep, Ok(true)) {
                    break;
                }
            }
        }));
        let open = state.trade_no().map(str::to_owned);
        self.orders_payment_changed(open.as_deref(), w, cx);
        cx.notify();
        Ok(())
    }

    fn current_checkout(&mut self, id: WindowId, cx: &mut Context<Self>) -> bool {
        let a = &mut self.account;
        let Some(slip) = a.checkout.slip.as_ref().filter(|s| s.id == id) else {
            return false;
        };
        if !slip.current(a) {
            a.checkout = State::default();
            cx.notify();
            return false;
        }
        true
    }

    fn checkout_step(
        &mut self,
        id: WindowId,
        reader: &Orders,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.current_checkout(id, cx) {
            return false;
        }
        let now = now_ms();
        self.account.checkout.monitor.tick(now);
        self.checkout_events(w, cx);
        let state = &mut self.account.checkout;
        if !state.running() || state.slip.as_ref().is_none_or(|s| s.id != id) {
            return false;
        }
        if state.active() {
            cx.notify();
        }
        if let Some(poll) = state.monitor.begin_poll(now) {
            let source = reader.clone();
            state.pending = Some(cx.spawn_in(w, async move |this, cx| {
                let receipt = cx
                    .background_executor()
                    .spawn(async move { poll.read(&source) })
                    .await;
                let _ = this.update_in(cx, |desk, w, c| {
                    desk.checkout_reply(id, receipt, w, c);
                });
            }));
        }
        true
    }

    fn checkout_reply(
        &mut self,
        id: WindowId,
        receipt: Receipt,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.current_checkout(id, cx) {
            return;
        }
        self.account.checkout.monitor.finish_poll(receipt, now_ms());
        self.checkout_events(w, cx);
    }

    fn checkout_events(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        while let Some(event) = self.account.checkout.monitor.take_event() {
            let a = &mut self.account;
            let Some(slip) = &a.checkout.slip else { return };
            if !slip.current(a) || !slip.accepts(&event) {
                continue;
            }
            let refresh = event.refresh();
            a.checkout.notice = Some(event.status);
            if let Some(purpose) = refresh {
                if purpose == Purpose::Subscription {
                    a.plans.refresh_after_checkout();
                }
                self.wallet_changed(w, cx);
            }
            self.orders_payment_changed(None, w, cx);
            cx.notify();
        }
    }

    pub(in crate::desk::account) fn checkout_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        if a.page != Screen::Wallet || !a.checkout.permits(action) {
            return Ok(());
        }
        let Some(slip) = a.checkout.slip.as_ref().filter(|s| s.current(a)) else {
            a.checkout = State::default();
            return Err(Failure::SessionLost);
        };
        match action.command {
            Command::Close => self.checkout_leave(w, cx),
            Command::Orders => {
                let trade = slip.trade_no.clone();
                self.wallet_return_to_order(trade.as_deref(), w, cx);
            }
            Command::Hide { .. } => a.checkout.notice = None,
        }
        Ok(())
    }

    pub(in crate::desk::account) fn checkout_leave(
        &mut self,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let a = &mut self.account;
        if let Some(action) = a.checkout.close_action() {
            if a.checkout.slip.as_ref().is_none_or(|s| !s.current(a)) {
                a.checkout = State::default();
                return;
            }
            a.checkout.monitor.close(action.id, now_ms());
            self.checkout_events(w, cx);
            if !self.account.checkout.running() {
                self.account.checkout.timer = None;
            }
        }
    }
}
