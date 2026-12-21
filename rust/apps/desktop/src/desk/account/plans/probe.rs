//! Hidden workbench only. No live session, payment target, or external navigation.
use super::*;
use crate::{
    desk::checks::{Report, hit, key},
    probe::draw,
};
use xingmang_account_service::checkout::Kind;

pub(in crate::desk::account) fn exercise(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let go = |action, w: &mut Window, c: &mut App| {
        desk.update(c, |s, c| s.account_do(Do::Plans(action), w, c));
        draw(w, c);
    };
    hit("wallet-plans", w, c)?;
    let a = &desk.read(c).account;
    let owner = a.profile().ok_or(Failure::SessionLost)?.account;
    let data = a.plans.loaded(owner).ok_or(Failure::Stale)?;
    report.test(
        !a.online
            && a.page == Screen::Wallet
            && a.wallet_tab == WalletTab::Plans
            && a.plans.active()
            && !data.plans.is_empty()
            && !data.subscriptions.is_empty(),
        "open this practice login's plans and subscriptions",
    )?;
    report.capture("wallet-plans", w, c)?;
    hit(("sub-plan-detail", 7usize), w, c)?;
    report.test(
        desk.read(c).account.plans.expanded == Some(7),
        "expand an offered plan",
    )?;
    key("escape", w, c);
    report.test(
        !desk.read(c).account.plans.nested(),
        "escape closes details before leaving plans",
    )?;

    if owner.realm() == Realm::Legacy {
        go(Action::Preference(Preference::WalletOnly), w, c);
        go(Action::Renew(7), w, c);
        let state = &desk.read(c).account.plans;
        report.test(
            !state.nested()
                && state
                    .loaded(owner)
                    .is_some_and(|p| !p.show_preference() && p.renewal(7).is_none()),
            "a historical group cannot become a renewal or unlock a preference",
        )?;
        hit(("sub-plan-check", 7usize), w, c)?;
        let state = &desk.read(c).account.plans;
        let order = state.purchase().ok_or(Failure::Stale)?;
        report.test(
            !order.renewing && order.method != Some(Method::Balance) && order.proof.is_some(),
            "legacy purchase offers online channels without wallet debit",
        )?;
        let stale = Action::Confirm(state.serial);
        go(Action::Shortfall(state.serial), w, c);
        hit("sub-confirm", w, c)?;
        let a = &desk.read(c).account;
        report.test(
            a.checkout.active()
                && a.checkout.kind() == Some(Kind::QrCode)
                && a.plans.checkout_summary().is_some(),
            "a historical subscription opens a simulated QR checkout",
        )?;
        report.capture("wallet-legacy-plan-ticket", w, c)?;
        let close = desk
            .read(c)
            .account
            .checkout
            .close_action()
            .ok_or(Failure::Stale)?;
        desk.update(c, |s, c| s.account_do(Do::Checkout(close), w, c));
        draw(w, c);
        go(stale, w, c);
        report.test(
            !desk.read(c).account.checkout.active(),
            "closing a ticket never submits the same review twice",
        )?;
    } else {
        let original = desk
            .read(c)
            .account
            .plans
            .loaded(owner)
            .and_then(|p| p.preference)
            .ok_or(Failure::Stale)?;
        for index in [1usize, 2, 3, 0] {
            let selected = PREFERENCES[index];
            if desk
                .read(c)
                .account
                .plans
                .loaded(owner)
                .is_some_and(|p| p.preference == Some(selected))
            {
                continue;
            }
            hit(("sub-pref", index), w, c)?;
            hit("sub-confirm", w, c)?;
            hit("sub-refresh", w, c)?;
            report.test(
                desk.read(c)
                    .account
                    .plans
                    .loaded(owner)
                    .is_some_and(|p| p.preference == Some(selected)),
                "save and reload the chosen practice billing order",
            )?;
        }
        if original != Preference::SubscriptionFirst {
            go(Action::Preference(original), w, c);
            hit("sub-confirm", w, c)?;
        }
        hit(("sub-cycle", 2usize), w, c)?;
        hit(("sub-plan-check", 8usize), w, c)?;
        let a = &desk.read(c).account;
        let page = a.plans.loaded(owner).ok_or(Failure::Stale)?;
        let amount = shortfall(page, plan_by_id(page, 8).ok_or(Failure::Stale)?);
        report.test(
            amount.is_some_and(|n| n > 0),
            "a USD plan can prefill the missing wallet amount",
        )?;
        report.capture("wallet-plan-shortfall", w, c)?;
        hit("sub-shortfall", w, c)?;
        let a = &desk.read(c).account;
        report.test(
            a.wallet_tab == WalletTab::Topup
                && a.topup.selected_amount(c) == amount
                && !a.checkout.active()
                && !a.plans.active(),
            "prefill the rounded shortfall without placing a subscription or top-up order",
        )?;
        hit("wallet-plans", w, c)?;
        for change in [0usize, 1, 2, 3] {
            hit(("sub-plan-check", 7usize), w, c)?;
            hit(("sub-simulate", change), w, c)?;
            let stale = Action::Confirm(desk.read(c).account.plans.serial);
            hit("sub-confirm", w, c)?;
            let a = &desk.read(c).account;
            let order = a.plans.purchase().ok_or(Failure::Stale)?;
            report.test(
                order.renewing
                    && order.warning.is_some()
                    && order.gone == (change == 3)
                    && (change != 2 || order.method != Some(Method::Balance))
                    && !a.checkout.active(),
                "price, terms, channel and listing changes suspend the renewal",
            )?;
            if change == 0 {
                report.capture("wallet-plan-recheck", w, c)?;
            }
            go(stale, w, c);
            report.test(
                desk.read(c).account.plans.purchase().is_some(),
                "a replayed approval cannot authorize revised terms",
            )?;
            hit("sub-restore", w, c)?;
        }
        let page = desk
            .read(c)
            .account
            .plans
            .loaded(owner)
            .ok_or(Failure::Stale)?;
        let balance = page.balance_micro_usd.ok_or(Failure::Stale)?;
        let previous = page.renewal(7).ok_or(Failure::Stale)?.ends_at_ms;
        let price = plan_by_id(page, 7).ok_or(Failure::Stale)?.price_micros;
        hit(("sub-plan-check", 7usize), w, c)?;
        hit("sub-confirm", w, c)?;
        let a = &desk.read(c).account;
        report.test(
            !a.checkout.active()
                && a.plans.loaded(owner).is_some_and(|p| {
                    p.balance_micro_usd == balance.checked_sub(price)
                        && p.renewal(7).is_some_and(|s| s.ends_at_ms > previous)
                }),
            "a confirmed practice renewal refreshes the displayed balance and expiry",
        )?;
    }
    hit("wallet-topup", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.page == Screen::Wallet
            && a.wallet_tab == WalletTab::Topup
            && !a.plans.active()
            && !a.plans.nested(),
        "leave the plan review and return to the top-up tab",
    )
}
