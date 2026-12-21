//! Only the sample client is available to this hidden-window exercise.
use super::*;
use crate::{
    desk::checks::{Report, hit, key},
    probe::draw,
};
use xingmang_account_service::orders::Kind;

pub(in crate::desk::account) fn exercise(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let a = &desk.read(c).account;
    report.test(
        !a.online && a.page == Screen::Wallet && a.wallet_tab == WalletTab::Topup,
        "order controls run only in the offline wallet",
    )?;
    let login = Login::of(a).ok_or(Failure::SessionLost)?;
    hit("wallet-orders", w, c)?;
    let a = &desk.read(c).account;
    let first = a.orders.data.as_deref().ok_or(Failure::Stale)?;
    let pending = first
        .orders
        .iter()
        .find(|o| o.status == Status::Pending && o.trade_no.ends_with("-001"))
        .ok_or(Failure::Stale)?
        .trade_no
        .clone();
    let subscription = first
        .orders
        .iter()
        .find(|o| o.kind == Kind::Subscription && o.status == Status::Success)
        .ok_or(Failure::Stale)?;
    let trade = subscription.trade_no.clone();
    let title = if a.realm == Realm::Legacy {
        "充值 ¥70"
    } else {
        "充值 $10"
    };
    report.test(
        a.orders.active_for(&login)
            && first.page == 1
            && first.total > 20
            && first.orders.len() == 20
            && subscription.title() == "开通订阅"
            && subscription.paid_text().as_deref() == Some("¥29.90")
            && subscription.method_label() == "微信支付"
            && first
                .orders
                .iter()
                .any(|o| o.title() == title && o.paid_text().as_deref() == Some("¥70.00")),
        "the current realm distinguishes subscription, credited tier and payment currency",
    )?;
    let initial_reads = a.orders.reads;
    report.capture("wallet-orders", w, c)?;
    hit(("orders-filter", 2usize), w, c)?;
    hit(("orders-filter", 6usize), w, c)?;
    let state = &desk.read(c).account.orders;
    report.test(
        state.reads == initial_reads
            && state.data.as_ref().is_some_and(|p| {
                !p.orders.is_empty() && !p.orders.iter().any(|o| state.filters.includes(o))
            }),
        "page filtering keeps the underlying orders and does not fire a server search",
    )?;
    hit("orders-reset-filters", w, c)?;
    hit("orders-next", w, c)?;
    report.test(
        desk.read(c)
            .account
            .orders
            .data
            .as_ref()
            .is_some_and(|p| p.page == 2),
        "order pagination fetches the requested page",
    )?;
    hit("orders-prev", w, c)?;

    let state = &desk.read(c).account.orders;
    let field = state.search.as_ref().ok_or(Failure::Stale)?.field.clone();
    let reads = state.reads;
    field.update(c, |input, c| {
        input.focus(w, c);
        input.replace_and_mark_text_in_range(Some(0..0), "pinyin", Some(6..6), w, c);
    });
    draw(w, c);
    let state = &desk.read(c).account.orders;
    report.test(
        state.composing(c) && !state.delayed() && state.reads == reads,
        "order search never sends IME preedit text",
    )?;
    field.update(c, |input, c| input.replace_text_in_range(None, "sub", w, c));
    draw(w, c);
    report.test(
        !desk.read(c).account.orders.composing(c) && field.read(c).value().as_ref() == "sub",
        "the native order editor commits preedit before dispatch",
    )?;
    // The entire hidden-window walkthrough runs in one App update. Listener
    // effects are deferred until it returns. Drive the real change handler
    // here. The TestWindow test exercises delivery and the clock end-to-end.
    let change = |w: &mut Window, c: &mut App| {
        desk.update(c, |s, c| s.edit_orders(false, w, c));
        draw(w, c);
    };
    change(w, c);
    let timer = |c: &App| {
        desk.read(c)
            .account
            .orders
            .search
            .as_ref()
            .and_then(|s| s.delay.as_ref())
            .map(|d| d.ticket.clone())
            .ok_or_else(|| std::io::Error::other("order input failed to schedule a timer"))
    };
    let old = timer(c)?;
    field.update(c, |input, c| input.set_value(format!("　 {trade}  "), w, c));
    change(w, c);
    let latest = timer(c)?;
    // The synchronous harness drives the same completion as the 300ms timer.
    // Run the obsolete timer first to exercise cancellation without a sleep.
    desk.update(c, |desk, c| desk.flush_orders(old, w, c));
    let state = &desk.read(c).account.orders;
    report.test(
        state.delayed() && state.reads == reads && state.query.keyword.is_empty(),
        "typing a second order number cancels the first timer without sending a request",
    )?;
    desk.update(c, |desk, c| desk.flush_orders(latest, w, c));
    draw(w, c);
    let state = &desk.read(c).account.orders;
    report.test(
        !state.delayed()
            && state.reads == reads + 1
            && state.query.keyword == trade
            && state
                .data
                .as_ref()
                .is_some_and(|p| p.page == 1 && p.total == 1 && p.orders[0].trade_no == trade),
        "the last order search is trimmed and fetched once on page one",
    )?;
    hit(("orders-row", 0usize), w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.orders
            .selected(a.session.as_ref().ok_or(Failure::SessionLost)?)
            .is_some_and(|o| o.trade_no == trade && o.kind == Kind::Subscription)
            && a.orders.failed.is_none(),
        "the selected order detail comes from an exact number match",
    )?;
    report.capture("wallet-order-detail", w, c)?;
    key("escape", w, c);
    let state = &desk.read(c).account.orders;
    report.test(
        !state.nested() && state.query.keyword == trade,
        "Escape closes only the detail and retains the search",
    )?;
    hit("orders-clear", w, c)?;
    let state = &desk.read(c).account.orders;
    report.test(
        !state.delayed()
            && state.query.keyword.is_empty()
            && state
                .data
                .as_ref()
                .is_some_and(|p| p.page == 1 && p.total > 20),
        "clearing order search immediately reloads the first page",
    )?;

    let input = state.search.as_ref().ok_or(Failure::Stale)?.field.clone();
    input.update(c, |input, c| input.set_value("old-keyword", w, c));
    change(w, c);
    let obsolete = timer(c)?;
    desk.update(c, |desk, c| {
        desk.orders_return(Some(&format!("　{pending} ")), w, c);
        desk.flush_orders(obsolete, w, c);
    });
    let state = &desk.read(c).account.orders;
    report.test(
        state.query.keyword == pending
            && !state.delayed()
            && state
                .data
                .as_ref()
                .is_some_and(|p| p.total == 1 && p.orders[0].trade_no == pending),
        "a checkout return immediately replaces the prior search and rejects its timer",
    )?;
    let reads = state.reads;
    desk.update(c, |desk, c| desk.orders_return(Some(&pending), w, c));
    report.test(
        desk.read(c).account.orders.reads == reads + 1,
        "returning to the same order still refreshes it",
    )?;
    for (index, open) in [Some(pending.as_str()), None, None, None]
        .into_iter()
        .enumerate()
    {
        desk.update(c, |desk, c| desk.orders_payment_changed(open, w, c));
        let state = &desk.read(c).account.orders;
        let row = state
            .data
            .as_deref()
            .and_then(|p| p.orders.first())
            .ok_or(Failure::Stale)?;
        report.test(
            state.showing_pending(&pending)
                && state.reads == reads + index + 2
                && row.status == Status::Pending
                && row
                    .tail(state.open_trade(&login))
                    .contains(if open.is_some() {
                        "支付窗口已打开"
                    } else {
                        "未付款不会产生扣费"
                    }),
            "window and terminal events reload history without asserting settlement",
        )?;
    }

    let ticket = Arc::new(());
    desk.update(c, |s, c| {
        s.account.orders.pending = Some(Pending {
            ticket: ticket.clone(),
            detail: false,
        });
        s.finish_orders(
            &Login {
                marker: std::sync::Weak::new(),
                ..login
            },
            ticket.clone(),
            Err(Failure::SessionLost),
            w,
            c,
        );
        s.finish_orders(&login, Arc::new(()), Err(Failure::SessionLost), w, c);
    });
    let a = &desk.read(c).account;
    report.test(
        Login::of(a).as_ref() == Some(&login)
            && a.orders
                .pending
                .as_ref()
                .is_some_and(|p| Arc::ptr_eq(&ticket, &p.ticket)),
        "a stale login or order request cannot sign out the current user",
    )?;
    desk.update(c, |s, c| {
        s.finish_orders(&login, ticket, Err(Failure::Timeout), w, c)
    });
    hit("orders-retry", w, c)?;
    let state = &desk.read(c).account.orders;
    report.test(
        state.failed.is_none() && state.data.as_ref().is_some_and(|p| p.keyword == pending),
        "retry preserves the failing order query",
    )?;
    hit(("orders-row", 0usize), w, c)?;
    hit("orders-close", w, c)?;
    hit("wallet-topup", w, c)?;
    desk.update(c, |s, c| {
        s.account_do(Do::Orders(Action::Refresh), w, c);
        s.finish_orders(&login, Arc::new(()), Err(Failure::SessionLost), w, c);
    });
    let a = &desk.read(c).account;
    report.test(
        a.wallet_tab == WalletTab::Topup
            && !a.orders.active()
            && !a.orders.nested()
            && a.orders.data.is_none()
            && a.orders.pending.is_none()
            && Login::of(a).as_ref() == Some(&login),
        "leaving the orders tab discards its input and ignores late replies",
    )
}
