//! Hidden workbench only, immediately after closing a practice top-up.
use super::*;
use crate::desk::checks::{Report, hit};

pub(in crate::desk::account) fn follow_order(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let a = &desk.read(c).account;
    let slip = a.checkout.slip.as_ref().ok_or(Failure::Stale)?;
    let trade = slip.trade_no.clone().ok_or(Failure::Stale)?;
    report.test(
        slip.current(a)
            && slip.purpose == Purpose::Topup
            && !a.checkout.active()
            && a.checkout.monitor.after_close()
            && matches!(
                a.checkout.notice,
                Some(Status::Closed {
                    confirming: true,
                    ..
                })
            ),
        "closing the cashier leaves the simulated order under review",
    )?;
    hit("checkout-orders", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.wallet_tab == WalletTab::Orders
            && a.orders.showing_pending(&trade)
            && a.checkout.monitor.after_close(),
        "the cashier opens this pending order without settling it",
    )?;
    report.capture("wallet-checkout-order", w, c)?;
    hit("checkout-hide", w, c)?;
    let state = &desk.read(c).account.checkout;
    report.test(
        state.notice.is_none() && state.monitor.after_close(),
        "hiding the status leaves the background order check active",
    )?;
    hit("wallet-topup", w, c)?;
    report.test(
        desk.read(c).account.wallet_tab == WalletTab::Topup,
        "the user can return to top-up during confirmation",
    )
}
