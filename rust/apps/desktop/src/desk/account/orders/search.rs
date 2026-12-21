use super::*;

impl Search {
    pub(super) fn new(login: Login, text: &str, w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let field = cx.new(|c| {
            let mut input = InputState::new(w, c)
                .placeholder("搜索订单号")
                .validate(|text, _| valid_input(text));
            input.set_value(text.to_owned(), w, c);
            input
        });
        let listener = cx.subscribe_in(&field, w, |desk, input, event, w, c| {
            if !desk.orders_visible()
                || desk.account.busy
                || desk.account.orders.nested()
                || desk
                    .account
                    .orders
                    .search
                    .as_ref()
                    .is_none_or(|s| s.field != *input)
                || !matches!(event, InputEvent::Change | InputEvent::PressEnter { .. })
            {
                return;
            }
            desk.edit_orders(matches!(event, InputEvent::PressEnter { .. }), w, c);
        });
        Self {
            login,
            field,
            controls: std::array::from_fn(|_| cx.focus_handle()),
            delay: None,
            _listener: listener,
        }
    }
}

pub(super) fn can_search(value: &str) -> bool {
    !value.trim().is_empty() && valid_input(value)
}

pub(super) fn valid_input(value: &str) -> bool {
    value.len() <= 1024
        && !value.chars().any(char::is_control)
        && value.trim().encode_utf16().take(129).count() <= 128
}

impl Desk {
    pub(super) fn edit_orders(&mut self, submit: bool, w: &mut Window, cx: &mut Context<Self>) {
        let state = &mut self.account.orders;
        let Some(search) = &mut state.search else {
            return;
        };
        let previous = search.delay.take();
        let field = search.field.read(cx);
        if field.is_composing() {
            return;
        }
        let query = Query::first(&field.value());
        if query.keyword == state.query.keyword && !submit && previous.is_none() {
            return;
        }
        // Invalidate as soon as a user starts a new search, not when the
        // timer expires. Even an old expiry error must lose this race.
        state.pending = None;
        state.failed = None;
        state.filters = Default::default();
        if submit || query.keyword.is_empty() {
            state.query = query;
            state.data = None;
            self.read_orders(w, cx);
            return;
        }
        let ticket = Arc::new(());
        let delayed = ticket.clone();
        let timer = cx.spawn_in(w, async move |this, cx| {
            cx.background_executor().timer(SEARCH_DELAY).await;
            let _ = this.update_in(cx, |s, w, c| s.flush_orders(delayed, w, c));
        });
        search.delay = Some(Delayed {
            ticket,
            _timer: timer,
        });
        cx.notify();
    }

    pub(super) fn flush_orders(&mut self, ticket: Arc<()>, w: &mut Window, cx: &mut Context<Self>) {
        if !self.orders_visible() || self.account.orders.nested() {
            return;
        }
        let state = &mut self.account.orders;
        let Some(search) = &mut state.search else {
            return;
        };
        if !search
            .delay
            .as_ref()
            .is_some_and(|d| Arc::ptr_eq(&d.ticket, &ticket))
        {
            return;
        }
        search.delay = None;
        if search.field.read(cx).is_composing() {
            return;
        }
        state.query = Query::first(&search.field.read(cx).value());
        state.data = None;
        self.read_orders(w, cx);
    }
}
