//! Wallet navigation is local to a login. A payment monitor may finish after
//! its view closes, but must never survive a switch to another login.
use super::view::AccountTheme;
use super::*;

#[cfg(feature = "ui-tests")]
pub(super) mod probe;

#[derive(Default, Clone, Copy, PartialEq, Eq)]
pub(super) enum WalletTab {
    #[default]
    Topup,
    Plans,
    Orders,
}

impl Panel {
    pub(super) fn wallet_allows(&self, cmd: Do) -> bool {
        if matches!(cmd, Do::Checkout(_) | Do::Logout) {
            return true;
        }
        if self.checkout.active() || self.closing {
            return false;
        }
        match cmd {
            Do::WalletBack => true,
            Do::Topup(topup::Action::Open) => self.wallet_tab != WalletTab::Topup,
            Do::Orders(orders::Action::Open) => self.wallet_tab != WalletTab::Orders,
            Do::Plans(plans::Action::Open) => self.wallet_tab != WalletTab::Plans,
            Do::Topup(topup::Action::Promotion(_)) => false,
            Do::Topup(topup::Action::Shortfall(amount)) => {
                amount > 0
                    && self.realm == Realm::Xingmang
                    && self.wallet_tab == WalletTab::Plans
                    && self.plans.active()
            }
            Do::Topup(_) => self.wallet_tab == WalletTab::Topup && self.topup.active(),
            Do::Plans(_) => self.wallet_tab == WalletTab::Plans && self.plans.active(),
            Do::Orders(_) => self.wallet_tab == WalletTab::Orders && self.orders.active(),
            _ => false,
        }
    }

    pub(super) fn wallet_composing(&self, cx: &App) -> bool {
        !self.checkout.active()
            && match self.wallet_tab {
                WalletTab::Topup => self.topup.composing(cx),
                WalletTab::Orders => self.orders.composing(cx),
                WalletTab::Plans => self.plans.composing(cx),
            }
    }

    pub(super) fn wallet_editing(&self, w: &Window, cx: &App) -> bool {
        !self.checkout.active()
            && match self.wallet_tab {
                WalletTab::Topup => self.topup.editing(w, cx),
                WalletTab::Orders => self.orders.editing(w, cx),
                WalletTab::Plans => self.plans.editing(w, cx),
            }
    }

    fn wallet_nested(&self) -> bool {
        match self.wallet_tab {
            WalletTab::Topup => self.topup.nested(),
            WalletTab::Plans => self.plans.nested(),
            WalletTab::Orders => self.orders.nested(),
        }
    }

    pub(in crate::desk) fn reset_wallet(&mut self) {
        self.topup.exit();
        self.plans.exit();
        self.orders.exit();
        self.topup = Default::default();
        self.plans = Default::default();
        self.orders = Default::default();
        self.checkout = Default::default();
        self.wallet_tab = WalletTab::Topup;
    }
}

impl Desk {
    pub(in crate::desk) fn can_prefill_announcement(&self) -> bool {
        let a = &self.account;
        self.entry == Entry::Workspace
            && !a.busy
            && a.realm == Realm::Xingmang
            && a.announcement_session()
                .is_some_and(|s| s.profile().account.realm() == a.realm)
            && !a.checkout.active()
            && (a.page == Screen::Profile || (a.page == Screen::Wallet && !a.wallet_nested()))
    }

    pub(in crate::desk) fn prefill_announcement(
        &mut self,
        amount: u64,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if amount == 0 || !self.can_prefill_announcement() || self.composing(cx) {
            return;
        }
        self.run(Target::Page(Page::Account), w, cx);
        if self.nav.page() != Page::Account || !self.can_prefill_announcement() {
            return;
        }
        self.account.page = Screen::Wallet;
        self.switch_wallet_tab(WalletTab::Topup);
        if let Err(e) = self.topup_action(topup::Action::Promotion(amount), w, cx) {
            self.account.notice = Some(e.message());
        }
        self.scrolls[Page::Account as usize].scroll_to_item(0);
        cx.notify();
    }

    #[cfg(feature = "ui-tests")]
    pub(in crate::desk) fn announcement_prefill_matches(&self, amount: u64, cx: &App) -> bool {
        let a = &self.account;
        self.nav.page() == Page::Account
            && a.page == Screen::Wallet
            && a.wallet_tab == WalletTab::Topup
            && !a.checkout.active()
            && !a.wallet_nested()
            && a.topup.selected_amount(cx) == Some(amount)
    }

    pub(super) fn open_wallet(
        &mut self,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        if self.account.profile().is_none() {
            return Err(Failure::SessionLost);
        }
        self.account.page = Screen::Wallet;
        self.switch_wallet_tab(WalletTab::Topup);
        self.topup_action(topup::Action::Open, w, cx)
    }

    pub(super) fn switch_wallet_tab(&mut self, next: WalletTab) {
        let a = &mut self.account;
        if a.wallet_tab != next {
            match a.wallet_tab {
                WalletTab::Topup => a.topup.exit(),
                WalletTab::Plans => a.plans.exit(),
                WalletTab::Orders => a.orders.exit(),
            }
            a.wallet_tab = next;
        }
    }

    pub(super) fn wallet_return_to_order(
        &mut self,
        number: Option<&str>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.account.page != Screen::Wallet || self.account.checkout.active() {
            return;
        }
        self.switch_wallet_tab(WalletTab::Orders);
        self.orders_return(number, w, cx);
    }

    pub(super) fn wallet_changed(&mut self, _w: &mut Window, cx: &mut Context<Self>) {
        self.account.invalidate_wallet_overview();
        cx.notify();
    }

    pub(super) fn leave_wallet(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.checkout_leave(w, cx);
        let a = &mut self.account;
        a.plans.exit();
        a.orders.exit();
        a.topup.exit();
        a.page = Screen::Profile;
        a.wallet_tab = WalletTab::Topup;
        a.notice = None;
    }

    pub(super) fn wallet_back(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let closed = match self.account.wallet_tab {
            WalletTab::Topup => self.dismiss_topup(w, cx),
            WalletTab::Plans => self.account.plans.dismiss(),
            WalletTab::Orders => self.account.orders.dismiss(),
        };
        if !closed {
            self.leave_wallet(w, cx);
        }
    }

    pub(super) fn wallet_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let a = &self.account;
        if a.checkout.active() {
            return self.checkout_view(width, cx);
        }
        let theme = AccountTheme::new(self.light);
        let tabs = [
            (
                "wallet-topup",
                "充值与兑换",
                I::CreditCard,
                WalletTab::Topup,
                Do::Topup(topup::Action::Open),
            ),
            (
                "wallet-plans",
                "订阅套餐",
                I::Layers,
                WalletTab::Plans,
                Do::Plans(plans::Action::Open),
            ),
            (
                "wallet-orders",
                "我的订单",
                I::Receipt,
                WalletTab::Orders,
                Do::Orders(orders::Action::Open),
            ),
        ];
        let controls = row()
            .flex_wrap()
            .gap(px(8.))
            .child(theme.button(
                self.account_action("wallet-back", Do::WalletBack, cx),
                I::ArrowLeft,
                if a.wallet_nested() {
                    "返回"
                } else {
                    "个人中心"
                },
                false,
            ))
            .child(gap())
            .children(tabs.into_iter().map(|(id, label, icon, tab, action)| {
                let selected = a.wallet_tab == tab;
                theme.button(self.account_action(id, action, cx), icon, label, selected)
            }));
        let content = match a.wallet_tab {
            WalletTab::Topup => self.topup_page(width, cx),
            WalletTab::Orders => self.orders_page(width, cx),
            WalletTab::Plans => self.plans_page(width, cx),
        };
        stack()
            .w_full()
            .min_w_0()
            .gap(px(14.))
            .child(controls)
            .when_some(self.checkout_notice(cx), |d, notice| d.child(notice))
            .child(content)
    }
}
