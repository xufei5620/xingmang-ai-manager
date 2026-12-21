//! Native plan catalog and review for the isolated sample wallet. The service
//! owns the account-bound snapshot, expiry checks and single-use purchase proof.
use super::view::{AccountTheme, panel};
use super::*;
use xingmang_account_core::AccountId;
use xingmang_account_service::plans::{
    Method, Outcome, Page as PlanPage, Plan, Plans, Preference, Problem, Review, SampleChange,
    Subscription as PlanSubscription, preference_label, preference_note,
};

mod catalog;
mod controller;
#[cfg(feature = "ui-tests")]
pub(super) mod probe;
mod review;
mod status;
#[cfg(test)]
mod tests;
mod view_ui;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(in crate::desk) enum Cycle {
    #[default]
    All,
    Monthly,
    Yearly,
    Custom,
}

impl Cycle {
    const ALL: [Self; 4] = [Self::All, Self::Monthly, Self::Yearly, Self::Custom];

    fn label(self) -> &'static str {
        match self {
            Self::All => "全部",
            Self::Monthly => "按月",
            Self::Yearly => "按年",
            Self::Custom => "其他",
        }
    }

    fn accepts(self, unit: &str) -> bool {
        match self {
            Self::All => true,
            Self::Monthly => unit == "month",
            Self::Yearly => unit == "year",
            Self::Custom => !matches!(unit, "year" | "month"),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Action {
    Open,
    Refresh,
    Cycle(Cycle),
    Expand(u64),
    Preference(Preference),
    Select(u64),
    Renew(u64),
    Method(usize, u64),
    Confirm(u64),
    Shortfall(u64),
    Simulate(usize, u64),
    Cancel,
    Restore,
}

impl Action {
    pub(super) fn keep_scroll(self) -> bool {
        matches!(
            self,
            Self::Expand(_) | Self::Cycle(_) | Self::Method(..) | Self::Simulate(..)
        )
    }
}

const PREFERENCES: [Preference; 4] = [
    Preference::SubscriptionFirst,
    Preference::WalletFirst,
    Preference::SubscriptionOnly,
    Preference::WalletOnly,
];

const CHANGES: [(&str, SampleChange); 4] = [
    ("调价", SampleChange::Price),
    ("更改权益", SampleChange::Terms),
    ("关闭余额支付", SampleChange::BalanceOff),
    ("下架", SampleChange::Withdraw),
];

#[derive(Default)]
pub(super) struct State {
    active: bool,
    service: Option<Plans>,
    page: Option<PlanPage>,
    cycle: Cycle,
    expanded: Option<u64>,
    decision: Option<Decision>,
    problem: Option<&'static str>,
    serial: u64,
    simulated: Option<u64>,
    checkout: Option<(String, String, String)>,
}

enum Decision {
    Preference(Preference),
    Purchase(Box<Purchase>),
}

struct Purchase {
    id: u64,
    title: String,
    renewing: bool,
    method: Option<Method>,
    proof: Option<Review>,
    warning: Option<String>,
    gone: bool,
    simulated: bool,
}

impl State {
    pub(super) fn checkout_summary(&self) -> Option<(String, String, String)> {
        self.checkout.clone()
    }

    pub(super) fn active(&self) -> bool {
        self.active
    }

    pub(super) fn exit(&mut self) {
        // Price/listing changes are temporary fixtures for this visit. A tab
        // change must not leave a withdrawn plan without a restore button.
        self.clear_simulation();
        *self = Self {
            serial: self.serial.wrapping_add(1),
            ..Self::default()
        };
    }

    // There are no text fields on this tab. Keep the wallet-wide input guards
    // uniform when focus moves here from the amount or order search field.
    pub(super) fn composing(&self, _cx: &App) -> bool {
        false
    }
    pub(super) fn editing(&self, _w: &Window, _cx: &App) -> bool {
        false
    }

    pub(super) fn nested(&self) -> bool {
        self.decision.is_some() || self.expanded.is_some()
    }

    pub(super) fn dismiss(&mut self) -> bool {
        if matches!(&self.decision, Some(Decision::Purchase(order)) if order.simulated) {
            self.clear_simulation();
        }
        let closed = self.decision.take().is_some() || self.expanded.take().is_some();
        if closed {
            self.serial = self.serial.wrapping_add(1);
        }
        closed
    }

    fn clear_simulation(&mut self) {
        if let Some(id) = self.simulated
            && let Some(service) = self.service.as_ref().filter(|s| s.practice())
            && service.simulate(id, SampleChange::Restore).is_ok()
        {
            self.simulated = None;
        }
    }

    fn loaded(&self, owner: AccountId) -> Option<&PlanPage> {
        let service = self.service.as_ref()?;
        self.page.as_ref().filter(|page| {
            service.current()
                && service.account() == owner
                && page.account() == owner
                && service.owns(page)
        })
    }

    #[cfg(any(test, feature = "ui-tests"))]
    fn purchase(&self) -> Option<&Purchase> {
        match self.decision.as_ref()? {
            Decision::Purchase(order) => Some(order),
            Decision::Preference(_) => None,
        }
    }
}

fn plan_by_id(data: &PlanPage, id: u64) -> Option<&Plan> {
    data.plans.iter().find(|plan| plan.id == id)
}

fn may_use_balance(data: &PlanPage, plan: &Plan) -> bool {
    data.account().realm() == Realm::Xingmang && plan.allow_balance_pay
}

fn methods(data: &PlanPage, plan: &Plan) -> Vec<Method> {
    may_use_balance(data, plan)
        .then_some(Method::Balance)
        .into_iter()
        .chain(
            plan.methods
                .iter()
                .filter(|m| **m != Method::Balance)
                .cloned(),
        )
        .collect()
}

fn shortfall(data: &PlanPage, plan: &Plan) -> Option<u64> {
    if may_use_balance(data, plan) && plan.currency == "USD" {
        data.shortfall(plan.id, 1).filter(|n| *n > 0)
    } else {
        None
    }
}

fn prefer_method(
    available: &[Method],
    current: Option<&Method>,
    insufficient: bool,
) -> Option<Method> {
    current
        .filter(|m| available.contains(m))
        .or_else(|| {
            available
                .iter()
                .find(|m| !insufficient || **m != Method::Balance)
        })
        .or_else(|| available.first())
        .cloned()
}

impl Purchase {
    fn prepare(
        service: &Plans,
        data: &PlanPage,
        plan: &Plan,
        renewing: bool,
        current: Option<&Method>,
    ) -> Result<Self, Problem> {
        let unavailable = plan.currency == "USD"
            && data
                .balance_micro_usd
                .is_none_or(|balance| balance < plan.price_micros);
        let method = prefer_method(&methods(data, plan), current, unavailable);
        let proof = match &method {
            None => None,
            Some(Method::Balance) if unavailable => None,
            Some(method) => Some(service.review(data, plan.id, renewing, method.clone())?),
        };
        Ok(Self {
            id: plan.id,
            title: plan.title.clone(),
            renewing,
            method,
            proof,
            warning: None,
            gone: false,
            simulated: false,
        })
    }

    fn heading(&self) -> &'static str {
        if self.renewing {
            "确认续费"
        } else {
            "确认购买"
        }
    }
}
