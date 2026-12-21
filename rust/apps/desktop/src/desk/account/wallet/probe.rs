use super::*;
use crate::desk::checks::{Report, hit};

pub(in crate::desk::account) fn exercise(
    desk: &Entity<Desk>,
    report: &mut Report<'_>,
    w: &mut Window,
    c: &mut App,
) -> gpui::Result<()> {
    hit("account-wallet", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        !a.online
            && a.page == Screen::Wallet
            && a.wallet_tab == WalletTab::Topup
            && a.topup.active(),
        "profile opens the local practice wallet",
    )?;
    report.test(
        !a.wallet_allows(Do::Topup(topup::Action::Shortfall(1)))
            && !a.wallet_allows(Do::Orders(orders::Action::Refresh))
            && !a.wallet_allows(Do::Refresh),
        "offscreen wallet actions cannot replace the current page",
    )?;
    orders::probe::exercise(desk, report, w, c)?;
    topup::probe::exercise(desk, report, w, c)?;
    plans::probe::exercise(desk, report, w, c)?;
    topup::probe::redeem(desk, report, w, c)?;
    hit("wallet-back", w, c)?;
    let a = &desk.read(c).account;
    report.test(
        a.page == Screen::Profile
            && !a.checkout.active()
            && !a.topup.active()
            && !a.plans.active()
            && !a.orders.active(),
        "wallet closes all editors before returning to profile",
    )?;
    Ok(())
}
