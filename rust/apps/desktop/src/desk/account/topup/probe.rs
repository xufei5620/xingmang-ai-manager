//! Hidden GPUI checks. Every operation below requires the synthetic transport.
use super::*;
use crate::{
    desk::{
        account::checkout,
        checks::{Report, hit},
    },
    probe::draw,
};

pub(in crate::desk::account) fn exercise(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let a = &desk.read(c).account;
    let state = &a.topup;
    let star = a.realm == Realm::Xingmang;
    let reads = state.reads;
    report.test(
        !a.online
            && a.page == Screen::Wallet
            && a.wallet_tab == WalletTab::Topup
            && state.active()
            && state.practice()
            && reads > 0,
        "top-up exercises only use the local wallet",
    )?;
    let info = state.info.clone().ok_or(Failure::Stale)?;
    let method_index = |id| {
        info.methods()
            .iter()
            .position(|m| m.id == id)
            .ok_or(Failure::Stale)
    };
    let alipay = method_index("alipay")?;
    let wxpay = method_index("wxpay")?;
    let fifty = info
        .presets()
        .iter()
        .position(|&n| n == 50)
        .ok_or(Failure::Stale)?;
    let rate = info.multiplier().unwrap_or(1.);
    let field = state.fields.as_ref().ok_or(Failure::Stale)?.amount.clone();
    let go = |action, w: &mut Window, c: &mut App| {
        desk.update(c, |s, c| s.account_do(Do::Topup(action), w, c));
        draw(w, c);
    };
    hit("wallet-orders", w, c)?;
    hit("wallet-topup", w, c)?;
    report.test(
        desk.read(c).account.topup.reads == reads && info.methods().len() == 2,
        "a warm wallet reuses its eligible payment channels and tiers",
    )?;
    hit(("wallet-method", alipay), w, c)?;
    hit(("wallet-tier", fifty), w, c)?;
    let state = &desk.read(c).account.topup;
    let selection = state.selection(c).ok_or(Failure::Stale)?;
    let quote = state
        .estimate(&selection)
        .and_then(Option::as_ref)
        .ok_or(Failure::Stale)?;
    report.test(
        selection.amount == 50
            && quote.method() == "alipay"
            && quote.payable_cny() == if star { 45. } else { 51. }
            && quote.offer().credited_usd == 50. * rate
            && quote.offer().gift.is_some() == (star || rate > 1.),
        "the amount, included bonus and payable currency match this realm",
    )?;
    report.capture("wallet-topup", w, c)?;
    if star {
        report.test(
            info.incentive(50)
                .is_some_and(|next| next.target == 100 && next.gap_usd == 35.),
            "the incentive compares the discounted principal without adding the gift again",
        )?;
        hit("wallet-next-tier", w, c)?;
        report.test(
            desk.read(c)
                .account
                .topup
                .selection(c)
                .is_some_and(|s| s.amount == 100),
            "higher bonus jumps to the next useful preset",
        )?;
        hit(("wallet-tier", fifty), w, c)?;
    }

    field.update(c, |f, c| {
        f.focus(w, c);
        f.replace_and_mark_text_in_range(Some(0..0), "shier", Some(5..5), w, c);
    });
    go(Action::Review, w, c);
    let state = &desk.read(c).account.topup;
    report.test(
        state.composing(c) && state.selected_amount(c) == Some(50) && !state.nested(),
        "IME preedit preserves the chosen amount and blocks review",
    )?;
    field.update(c, |f, c| f.replace_text_in_range(None, "１２", w, c));
    draw(w, c);
    let state = &desk.read(c).account.topup;
    report.test(
        !state.composing(c) && state.selected_amount(c) == Some(12),
        "committed full-width digits override the selected tier",
    )?;
    field.update(c, |f, c| f.set_value("3.5", w, c));
    go(Action::Review, w, c);
    let state = &desk.read(c).account.topup;
    report.test(
        state.selection(c).is_none() && !state.nested() && !desk.read(c).account.checkout.active(),
        "invalid custom input cannot purchase the selected preset",
    )?;
    field.update(c, |f, c| f.set_value("", w, c));
    draw(w, c);
    report.test(
        desk.read(c)
            .account
            .topup
            .selection(c)
            .is_some_and(|s| s.amount == 50),
        "clearing a custom amount restores the selected preset",
    )?;
    field.update(c, |f, c| f.set_value("9", w, c));
    draw(w, c);
    hit(("wallet-method", wxpay), w, c)?;
    let state = &desk.read(c).account.topup;
    report.test(
        state
            .selection(c)
            .is_some_and(|s| s.method == "wxpay" && s.amount == 20),
        "changing channel applies its higher minimum",
    )?;

    hit(("wallet-method", alipay), w, c)?;
    hit(("wallet-tier", fifty), w, c)?;
    desk.update(c, |s, c| s.probe_obsolete_topup_read(w, c));
    let a = &desk.read(c).account;
    report.test(
        a.profile().is_some()
            && a.topup.selection(c).as_ref() == Some(&selection)
            && !a.topup.nested()
            && !a.checkout.active(),
        "superseded, wrong-login and cancelled replies do not replace the quote",
    )?;
    let service = a.topup.service.clone().ok_or(Failure::SessionLost)?;
    let fail_quote = |c: &mut App| {
        desk.update(c, |s, c| {
            let state = &mut s.account.topup;
            state.quotes.retain(|(key, _)| key != &selection);
            state.quotes.push((selection.clone(), None));
            c.notify();
        });
    };
    fail_quote(c);
    hit("wallet-quote-refresh", w, c)?;
    report.test(
        matches!(
            desk.read(c).account.topup.estimate(&selection),
            Some(Some(_))
        ),
        "retry recovers the selected quote without inventing a payment",
    )?;
    fail_quote(c);
    hit("wallet-quote-submit", w, c)?;
    report.test(
        matches!(&desk.read(c).account.topup.mode, Mode::Review(approval) if approval.review.reason().is_some()),
        "an undisplayed price requires a visible review",
    )?;
    // A closed channel invalidates a review even before the form refreshes.
    service
        .set_hidden_methods(&[" ALIpAy ".into()])
        .map_err(|_| Failure::Stale)?;
    hit("wallet-review-confirm", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        !a.checkout.active() && a.topup.info.is_none() && !a.topup.nested(),
        "closing a channel blocks the old confirmation before checkout",
    )?;
    hit("wallet-options-retry", w, c)?;
    report.test(
        desk.read(c)
            .account
            .topup
            .info
            .as_ref()
            .is_some_and(|i| i.methods().len() == 1 && i.methods()[0].id == "wxpay"),
        "the refreshed list drops a case-insensitively hidden payment method",
    )?;
    service
        .set_hidden_methods(&[])
        .map_err(|_| Failure::Stale)?;
    hit("wallet-refresh", w, c)?;
    hit(("wallet-method", alipay), w, c)?;
    hit(("wallet-tier", fifty), w, c)?;
    hit("wallet-quote-submit", w, c)?;
    let a = &desk.read(c).account;
    let stale = Action::Confirm(a.generation, a.topup.attempt);
    report.test(
        matches!(a.topup.mode, Mode::Review(_)) && !a.checkout.active(),
        "reviewing a quote does not create a payment",
    )?;
    report.capture("wallet-topup-review", w, c)?;
    hit("wallet-review-cancel", w, c)?;
    hit("wallet-quote-submit", w, c)?;
    go(stale, w, c);
    let a = &desk.read(c).account;
    report.test(
        matches!(a.topup.mode, Mode::Review(_)) && !a.checkout.active(),
        "a cancelled review cannot confirm a newer choice",
    )?;
    let balance = a.profile().ok_or(Failure::SessionLost)?.balance;
    hit("wallet-review-confirm", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.checkout.active()
            && a.checkout.trade_no().is_some()
            && a.topup
                .checkout_summary()
                .is_some_and(|(price, credit, method)| {
                    price == if star { "¥45.00" } else { "¥51.00" }
                        && credit == quote::credited(50. * rate)
                        && method == "支付宝"
                }),
        "one confirmation opens the matching pending sample ticket",
    )?;
    report.capture("wallet-topup-checkout", w, c)?;
    hit("checkout-close", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        !a.checkout.active() && a.profile().is_some_and(|p| p.balance == balance),
        "closing the sample payment leaves the balance unchanged",
    )?;
    checkout::probe::follow_order(desk, report, w, c)?;
    if star {
        desk.update(c, |s, c| s.topup_action(Action::Promotion(1), w, c))?;
        let a = &desk.read(c).account;
        report.test(
            a.topup.custom(c).as_ref() == "1"
                && a.topup.selected_amount(c).is_none()
                && a.topup.message.as_ref().is_some_and(|(ok, _)| !ok)
                && !a.topup.nested()
                && !a.checkout.active(),
            "a promotion below the minimum preserves the exact amount and cannot pay",
        )?;
        desk.update(c, |s, c| s.topup_action(Action::Shortfall(1), w, c))?;
        let a = &desk.read(c).account;
        report.test(
            a.topup.selected_amount(c) == Some(5) && !a.topup.nested() && !a.checkout.active(),
            "a small prefill uses the channel minimum without starting another payment",
        )?;
    }
    Ok(())
}

/// Exercise the one-use practice codes after plans so their sample wallet
/// changes cannot affect the shortfall and renewal scenarios.
pub(in crate::desk::account) fn redeem(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    let a = &desk.read(c).account;
    let legacy = a.realm == Realm::Legacy;
    report.test(
        !a.online && a.wallet_tab == WalletTab::Topup && a.topup.practice() && !a.checkout.active(),
        "redemption uses an in-memory login without a payment in progress",
    )?;
    let enter = |code: &str, w: &mut Window, c: &mut App| -> gpui::Result<()> {
        let Mode::Redeem(input) = &desk.read(c).account.topup.mode else {
            return Err(Failure::Stale.into());
        };
        let input = input.clone();
        input.update(c, |f, c| f.set_value(code.to_owned(), w, c));
        hit("wallet-redeem-submit", w, c)
    };
    hit("wallet-redeem-open", w, c)?;
    let reads = desk.read(c).account.topup.reads;
    let before = desk
        .read(c)
        .account
        .home_overview()
        .and_then(|r| r.wallet_micro_usd);
    enter("INVALID-EXAMPLE", w, c)?;
    let state = &desk.read(c).account.topup;
    report.test(
        state.reads == reads
            && matches!(&state.mode, Mode::Redeem(input) if input.read(c).value().is_empty())
            && matches!(&state.message, Some((false, msg)) if !msg.contains("INVALID-EXAMPLE")),
        "a failed redemption clears the masked editor and keeps the current wallet",
    )?;
    enter("SAMPLE-BALANCE", w, c)?;
    let state = &desk.read(c).account.topup;
    report.test(
        !state.nested() && state.reads > reads
            && matches!(&state.message, Some((true, msg)) if msg.contains("$5.00") && !msg.contains("SAMPLE")),
        "a balance redemption uses the site's verified unit and reloads wallet options",
    )?;
    let after = desk
        .read(c)
        .account
        .home_overview()
        .and_then(|r| r.wallet_micro_usd);
    report.test(
        after.is_some() && before.is_none_or(|amount| amount.checked_add(5_000_000) == after),
        "the refreshed practice overview includes the new wallet credit",
    )?;
    report.capture("wallet-topup-redeemed", w, c)?;
    hit("wallet-redeem-open", w, c)?;
    enter("SAMPLE-BALANCE", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.home_overview().and_then(|r| r.wallet_micro_usd) == after
            && matches!(a.topup.message, Some((false, _))),
        "repeating an already used code cannot credit the wallet twice",
    )?;
    hit("wallet-redeem-cancel", w, c)?;
    if legacy {
        for (code, success) in [
            ("SAMPLE-PLAN", "订阅兑换成功"),
            ("SAMPLE-CONCURRENCY", "并发额度兑换成功"),
        ] {
            hit("wallet-redeem-open", w, c)?;
            enter(code, w, c)?;
            let state = &desk.read(c).account.topup;
            report.test(
                !state.nested() && matches!(&state.message, Some((true, msg)) if msg.contains(success) && !msg.contains(code)),
                "a historical redemption identifies the benefit without exposing the code",
            )?;
        }
    }
    Ok(())
}
