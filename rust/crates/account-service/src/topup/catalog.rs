//! Amount is the credited USD tier on Xingmang, and the user's pre-fee CNY
//! amount on Legacy. Gifts are always included in the displayed USD total.
use super::{MAX_SAFE, Problem};
use std::{
    collections::BTreeMap,
    sync::{Arc, Weak},
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Channel {
    Epay(String),
    Stripe,
    Creem,
    WaffoPancake,
}

impl Channel {
    pub(super) fn id(&self) -> &str {
        match self {
            Self::Epay(id) => id,
            Self::Stripe => "stripe",
            Self::Creem => "creem",
            Self::WaffoPancake => "waffo_pancake",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Method {
    pub id: String,
    pub name: String,
    /// Effective minimum, including the site's global floor.
    pub minimum: u64,
}

#[derive(Clone, Default, PartialEq)]
pub(super) struct Settings {
    pub methods: Vec<Method>,
    pub channels: Vec<Channel>,
    pub presets: Vec<u64>,
    pub discounts: BTreeMap<u64, f64>,
    pub multiplier: Option<f64>,
    pub fee: Option<f64>,
    pub redeem: bool,
}

#[derive(Clone)]
pub struct Info {
    pub(super) active: Weak<()>,
    pub(super) settings: Arc<Settings>,
    pub(super) methods: Vec<Method>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Offer {
    pub amount: u64,
    pub credited_usd: f64,
    pub gift: Option<Gift>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Gift {
    pub usd: f64,
    pub percent: u64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Incentive {
    pub target: u64,
    pub gap_usd: f64,
    pub percent: u64,
}

impl Incentive {
    pub fn text(&self) -> String {
        if self.gap_usd > 0.0 {
            let gap = if self.gap_usd.fract() == 0.0 {
                self.gap_usd.to_string()
            } else {
                format!("{:.2}", self.gap_usd)
            };
            format!("再充 ${gap} 可享多送 {}%", self.percent)
        } else {
            format!("选择 ${} 档可享多送 {}%", self.target, self.percent)
        }
    }
}

pub(super) fn cents(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

impl Settings {
    pub(super) fn principal(&self, amount: u64) -> f64 {
        let ratio = self.discounts.get(&amount).copied().unwrap_or(1.0);
        if ratio > 0.0 && ratio < 1.0 {
            cents(amount as f64 * ratio)
        } else {
            amount as f64
        }
    }

    fn gift(&self, amount: u64) -> Option<Gift> {
        let (extra, fraction) = match self.multiplier {
            Some(rate) => (rate - 1.0, rate - 1.0),
            None => {
                let discount = *self.discounts.get(&amount)?;
                (1.0 - discount, (1.0 - discount) / discount)
            }
        };
        let usd = cents(amount as f64 * extra);
        let percent = (fraction * 100.0).round();
        (usd > 0.0 && (1.0..=MAX_SAFE as f64).contains(&percent)).then_some(Gift {
            usd,
            percent: percent as u64,
        })
    }
}

impl Info {
    pub fn methods(&self) -> &[Method] {
        &self.methods
    }

    pub fn presets(&self) -> &[u64] {
        &self.settings.presets
    }

    pub fn minimum(&self, method: &str) -> Result<u64, Problem> {
        self.methods
            .iter()
            .find(|m| m.id == method)
            .map(|m| m.minimum)
            .ok_or(Problem::Method)
    }

    pub fn redeem_enabled(&self) -> bool {
        self.settings.redeem
    }

    pub fn multiplier(&self) -> Option<f64> {
        self.settings.multiplier
    }

    /// A genuinely empty input restores the picked tier. A malformed custom
    /// value must never silently change the amount back to the previous tier.
    pub fn amount(&self, method: &str, preset: Option<u64>, custom: &str) -> Result<u64, Problem> {
        let minimum = self.minimum(method)?;
        let value = if custom.is_empty() {
            preset.ok_or(Problem::MissingAmount)?
        } else {
            let text = custom.trim();
            if text.is_empty() || !text.bytes().all(|n| n.is_ascii_digit()) {
                return Err(Problem::Amount(minimum));
            }
            text.parse::<u64>().map_err(|_| Problem::Amount(minimum))?
        };
        if value == 0 || value > MAX_SAFE || value < minimum {
            return Err(Problem::Amount(minimum));
        }
        Ok(value)
    }

    pub fn offer(&self, amount: u64) -> Offer {
        Offer {
            amount,
            credited_usd: self
                .settings
                .multiplier
                .map_or(amount as f64, |rate| cents(amount as f64 * rate)),
            gift: self.settings.gift(amount),
        }
    }

    pub fn incentive(&self, amount: u64) -> Option<Incentive> {
        if self.settings.multiplier.is_some() || !(1..MAX_SAFE).contains(&amount) {
            return None;
        }
        let current = self.settings.gift(amount).map_or(0, |gift| gift.percent);
        let principal = self.settings.principal(amount);
        self.settings
            .discounts
            .range((amount + 1)..)
            .find_map(|(&target, _)| {
                let percent = self.settings.gift(target)?.percent;
                (percent > current).then(|| Incentive {
                    target,
                    gap_usd: cents(self.settings.principal(target) - principal).max(0.0),
                    percent,
                })
            })
    }
}

#[derive(Clone)]
pub struct Quote {
    pub(super) active: Weak<()>,
    pub(super) generation: Arc<()>,
    pub(super) settings: Arc<Settings>,
    pub(super) method: String,
    pub(super) offer: Offer,
    pub(super) payable: f64,
}

impl Quote {
    pub fn offer(&self) -> &Offer {
        &self.offer
    }

    pub fn payable_cny(&self) -> f64 {
        self.payable
    }

    pub fn method(&self) -> &str {
        &self.method
    }
}
