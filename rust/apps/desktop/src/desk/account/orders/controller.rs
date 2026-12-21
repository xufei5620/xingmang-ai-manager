use super::*;

pub(super) enum Reply {
    List(Box<OrderPage>),
    Detail(Option<Box<Order>>),
}

impl Desk {
    pub(super) fn orders_visible(&self) -> bool {
        self.nav.page() == Page::Account
            && self.account.page == Screen::Wallet
            && self.account.wallet_tab == WalletTab::Orders
            && !self.account.closing
    }

    pub(in crate::desk::account) fn orders_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        if !self.orders_visible() {
            return Ok(());
        }
        let a = &mut self.account;
        let Some(login) = Login::of(a) else {
            self.orders_session_lost(w, cx);
            return Ok(());
        };
        let state = &mut a.orders;
        if action == Action::Open {
            if !state.active_for(&login) {
                self.orders_return(None, w, cx);
            }
            return Ok(());
        }
        if !state.active_for(&login) || state.composing(cx) {
            return Ok(());
        }
        if action == Action::Close {
            state.dismiss();
            return Ok(());
        }
        if action == Action::Clear && !state.nested() {
            self.orders_return(None, w, cx);
            return Ok(());
        }
        if state.delayed() || state.pending.is_some() {
            return Ok(());
        }
        let session = a.session.as_ref().ok_or(Failure::SessionLost)?;
        match action {
            Action::Retry if state.failed.is_some() => {}
            _ if state.failed.is_some() => return Ok(()),
            Action::Refresh => {}
            Action::Copy(id) => {
                // A delayed click must resolve against the currently selected order.
                if let Some(order) = state.selected(session).filter(|o| o.id == id) {
                    cx.write_to_clipboard(ClipboardItem::new_string(order.trade_no.clone()));
                    a.notice = Some("已复制订单号。");
                }
                return Ok(());
            }
            _ if state.nested() => return Ok(()),
            Action::Filter(index) => {
                if state.page(session).is_some_and(|p| !p.orders.is_empty())
                    && state.filters.select(index)
                    && let Some(search) = &state.search
                {
                    w.focus(&search.controls[index], cx);
                }
                return Ok(());
            }
            Action::ResetFilters => {
                state.filters = Default::default();
                return Ok(());
            }
            Action::Detail(id) => {
                let Some(order) = state.page(session).and_then(|p| {
                    p.orders
                        .iter()
                        .find(|o| o.id == id && o.current(session) && state.filters.includes(o))
                }) else {
                    return Ok(());
                };
                let trade = order.trade_no.clone();
                let searchable = search::can_search(&trade);
                state.detail = Some(trade);
                if !searchable {
                    return Ok(());
                }
            }
            Action::Page(n) => {
                let Some(next) = state
                    .page(session)
                    .and_then(|p| state.query.turn(n, p.total))
                else {
                    return Ok(());
                };
                state.query = next;
                state.data = None;
            }
            _ => return Ok(()),
        }
        let detail = state.detail.clone().filter(|v| search::can_search(v));
        self.request_orders(detail, w, cx);
        Ok(())
    }

    // Called only after the cashier has checked its session and order identity.
    // Opening or closing a window says nothing about settlement.
    pub(in crate::desk::account) fn orders_payment_changed(
        &mut self,
        open_trade_no: Option<&str>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(login) = Login::of(&self.account) else {
            return;
        };
        self.account.orders.open = open_trade_no
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(|v| (login.clone(), v.to_owned()));
        if self.orders_visible() && self.account.orders.active_for(&login) {
            // The window may belong to a different row than the one open
            // in the detail pane. Refresh the whole current result set.
            self.read_orders(w, cx);
        }
    }

    pub(in crate::desk::account) fn orders_return(
        &mut self,
        trade_no: Option<&str>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.orders_visible() {
            return;
        }
        let Some(login) = Login::of(&self.account) else {
            self.orders_session_lost(w, cx);
            return;
        };
        let trade = trade_no.unwrap_or_default().trim();
        let query = if search::valid_input(trade) {
            Query::first(trade)
        } else {
            // Checkout can return a 255-byte trade number but list only
            // accepts 128 UTF-16 units. Never search a shortened prefix.
            self.account.notice = Some("订单号过长，请在订单列表中核对完整单号。");
            Query::default()
        };
        let state = &mut self.account.orders;
        state.exit();
        state.search = Some(Search::new(login, &query.keyword, w, cx));
        state.query = query;
        self.scrolls[Page::Account as usize].scroll_to_item(0);
        self.read_orders(w, cx);
    }

    pub(super) fn read_orders(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.request_orders(None, w, cx);
    }

    fn request_orders(&mut self, detail: Option<String>, w: &mut Window, cx: &mut Context<Self>) {
        let a = &mut self.account;
        let Some(login) = Login::of(a) else {
            self.orders_session_lost(w, cx);
            return;
        };
        if !a.orders.active_for(&login) {
            return;
        }
        let ticket = Arc::new(());
        let state = &mut a.orders;
        state.failed = None;
        state.pending = Some(Pending {
            ticket: ticket.clone(),
            detail: detail.is_some(),
        });
        #[cfg(feature = "ui-tests")]
        {
            state.reads += 1;
        }
        let query = state.query.clone();
        let reader = a
            .session
            .as_ref()
            .ok_or(Failure::SessionLost)
            .and_then(Session::orders);
        let read = move || {
            let reader = reader?;
            if reader.account() != login.owner || !reader.current() {
                return Err(Failure::Stale);
            }
            if let Some(trade) = detail {
                reader
                    .detail(&trade)
                    .map(|row| Reply::Detail(row.map(Box::new)))
            } else {
                reader
                    .list(&query.keyword, query.page, PAGE_SIZE)
                    .map(|page| Reply::List(Box::new(page)))
            }
        };
        if a.online {
            cx.spawn_in(w, async move |this, cx| {
                let reply = cx.background_executor().spawn(async move { read() }).await;
                let _ = this.update_in(cx, |s, w, cx| {
                    s.finish_orders(&login, ticket, reply, w, cx);
                });
            })
            .detach();
            cx.notify();
        } else {
            self.finish_orders(&login, ticket, read(), w, cx);
        }
    }

    pub(super) fn finish_orders(
        &mut self,
        login: &Login,
        ticket: Arc<()>,
        result: Result<Reply, Failure>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let a = &self.account;
        if !self.orders_visible()
            || a.identity
                .as_ref()
                .is_none_or(|(_, marker)| !login.marker.ptr_eq(&Arc::downgrade(marker)))
            || !a.orders.active_for(login)
            || !a
                .orders
                .pending
                .as_ref()
                .is_some_and(|p| Arc::ptr_eq(&p.ticket, &ticket))
        {
            return;
        }
        let a = &mut self.account;
        let Some(session) = a.session.as_ref() else {
            self.orders_session_lost(w, cx);
            return;
        };
        if session.profile().account != login.owner {
            return;
        }
        if session.expired() || matches!(result, Err(Failure::SessionLost)) {
            self.orders_session_lost(w, cx);
            return;
        }
        a.orders.pending = None;
        a.orders.failed = result
            .and_then(|reply| a.orders.accept(reply, session))
            .err();
        cx.notify();
    }

    fn orders_session_lost(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let a = &mut self.account;
        a.session = None;
        a.flow.sign_out();
        a.reset_form(Screen::Login, w, cx);
        a.notice = Some(Failure::SessionLost.message());
        self.sync_after_account_switch(w, cx);
        cx.notify();
    }
}

impl State {
    pub(super) fn accept(&mut self, reply: Reply, session: &Session) -> Result<(), Failure> {
        match reply {
            Reply::List(page)
                if page.current(session)
                    && page.orders.iter().all(|row| row.current(session))
                    && self.query.accepts(&page, session.profile().account) =>
            {
                self.data = Some(page);
                if self.selected(session).is_none() {
                    self.detail = None;
                }
            }
            Reply::Detail(Some(order))
                if order.current(session)
                    && self.selected(session).is_some_and(|row| {
                        row.id == order.id && row.trade_no == order.trade_no
                    }) =>
            {
                let Some(row) = self.data.as_deref_mut().and_then(|p| {
                    p.orders
                        .iter_mut()
                        .find(|row| row.trade_no == order.trade_no)
                }) else {
                    return Err(Failure::Stale);
                };
                *row = *order;
            }
            _ => return Err(Failure::Stale),
        }
        Ok(())
    }
}
