//! Wallet top-up information is independent from subscriptions. Only the
//! memory-backed example may turn a reviewed choice into a checkout ticket.
use super::*;
use xingmang_account_core::AccountId;
use xingmang_account_service::topup::{Choice, Info, Method, Offer, Problem, Quote, Review, Topup};

mod controller;
#[cfg(feature = "ui-tests")]
pub(super) mod probe;
mod quote;
mod view;
mod work;
use work::{Job as Read, Pending, Step};

const REFRESH_AFTER: Duration = Duration::from_secs(60);
const PRESET_LIMIT: usize = 16;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Action {
    Open,
    Shortfall(u64),
    Promotion(u64),
    Refresh,
    Method(usize),
    Preset(u64),
    Incentive(u64),
    RetryQuote,
    Review,
    Confirm(u64, u64),
    Cancel,
    OpenRedeem,
    Redeem(u64, u64),
}

/// A subscription deficit may need the channel minimum. An advertised
/// promotion is an exact choice, even on channels that cannot accept it.
#[derive(Clone, Copy)]
enum Prefill {
    Shortfall(u64),
    Promotion(u64),
}

impl Prefill {
    fn amount(self, minimum: u64) -> u64 {
        match self {
            Self::Shortfall(amount) => amount.max(minimum),
            Self::Promotion(amount) => amount,
        }
    }
}

impl Action {
    pub(super) fn keep_scroll(self) -> bool {
        matches!(
            self,
            Self::Method(_) | Self::Preset(_) | Self::Incentive(_) | Self::RetryQuote
        )
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Selection {
    method: String,
    amount: u64,
}

struct Approval {
    selection: Selection,
    review: Review,
}

#[derive(Default)]
enum Mode {
    #[default]
    Form,
    Review(Box<Approval>),
    // Dropping the whole editor on cancel or success also drops its undo history.
    Redeem(Entity<InputState>),
}

struct Fields {
    amount: Entity<InputState>,
    _edit: Subscription,
    _activation: Subscription,
}

impl Fields {
    fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let amount = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("填写整数，留空使用选中档位")
                .validate(|s, _| s.len() <= 64 && !s.chars().any(char::is_control))
        });
        let edit = cx.subscribe_in(&amount, w, |desk, input, event, w, c| {
            if matches!(event, InputEvent::Change)
                && !input.read(c).is_composing()
                && desk
                    .account
                    .topup
                    .fields
                    .as_ref()
                    .is_some_and(|f| f.amount == *input)
            {
                desk.topup_custom_edited(w, c);
            }
        });
        let activation = cx.observe_window_activation(w, |desk, w, c| {
            if w.is_window_active()
                && desk.topup_visible()
                && !desk.account.checkout.active()
                && !desk.account.topup.nested()
                && !desk.account.topup.composing(c)
                && desk.account.topup.stale()
            {
                desk.topup_reload(false, w, c);
            }
        });
        Self {
            amount,
            _edit: edit,
            _activation: activation,
        }
    }
}

#[derive(Default)]
pub(super) struct State {
    active: bool,
    owner: Option<AccountId>,
    service: Option<Topup>,
    fields: Option<Fields>,
    mode: Mode,
    attempt: u64,
    info: Option<Info>,
    read_at: Option<Instant>,
    pending: Option<Pending>,
    debounce: Option<Task<()>>,
    method: Option<String>,
    preset: Option<u64>,
    committed_amount: SharedString,
    prefill: Option<Prefill>,
    // Cache a failed estimate as unknown, never as a zero payment.
    quotes: Vec<(Selection, Option<Quote>)>,
    message: Option<(bool, String)>,
    checkout: Option<(String, String, String)>,
    #[cfg(feature = "ui-tests")]
    reads: usize,
}

impl State {
    pub(super) fn active(&self) -> bool {
        self.active
    }

    pub(super) fn checkout_summary(&self) -> Option<(String, String, String)> {
        self.checkout.clone()
    }

    fn practice(&self) -> bool {
        self.service
            .as_ref()
            .is_some_and(|s| s.current() && s.practice())
    }

    pub(super) fn nested(&self) -> bool {
        !matches!(self.mode, Mode::Form) || self.checking()
    }

    pub(super) fn dismiss(&mut self) -> bool {
        if !self.nested() {
            return false;
        }
        self.cancel();
        self.message = None;
        true
    }

    pub(super) fn exit(&mut self) {
        self.cancel();
        self.active = false;
        self.checkout = None;
        self.prefill = None;
        self.message = None;
    }

    fn cancel(&mut self) {
        self.attempt = self.attempt.wrapping_add(1);
        self.mode = Mode::Form;
        self.debounce = None;
        self.pending = None;
        if let Some(service) = &self.service {
            service.cancel();
        }
    }

    fn stale(&self) -> bool {
        self.read_at.is_none_or(|at| at.elapsed() >= REFRESH_AFTER)
    }

    fn input(&self) -> Option<&Entity<InputState>> {
        if !self.active {
            return None;
        }
        match &self.mode {
            Mode::Form => self.fields.as_ref().map(|f| &f.amount),
            Mode::Review(_) => None,
            Mode::Redeem(input) => Some(input),
        }
    }

    pub(super) fn composing(&self, cx: &App) -> bool {
        self.input().is_some_and(|f| f.read(cx).is_composing())
    }

    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.input()
            .is_some_and(|f| f.read(cx).focus_handle(cx).is_focused(w))
    }

    fn checking(&self) -> bool {
        self.pending
            .as_ref()
            .is_some_and(|p| p.step == Step::Review)
    }

    fn loading(&self) -> bool {
        self.pending.as_ref().is_some_and(|p| p.step == Step::Info)
    }

    fn custom(&self, cx: &App) -> SharedString {
        let Some(fields) = &self.fields else {
            return SharedString::default();
        };
        let input = fields.amount.read(cx);
        if input.is_composing() {
            return self.committed_amount.clone();
        }
        normalize_amount(input.value())
    }

    fn current_method(&self) -> Option<&Method> {
        let id = self.method.as_ref()?;
        self.info.as_ref()?.methods().iter().find(|m| &m.id == id)
    }

    fn selection(&self, cx: &App) -> Option<Selection> {
        let info = self.info.as_ref()?;
        let method = &self.current_method()?.id;
        let amount = info.amount(method, self.preset, &self.custom(cx)).ok()?;
        Some(Selection {
            method: method.clone(),
            amount,
        })
    }

    #[cfg(feature = "ui-tests")]
    pub(super) fn selected_amount(&self, cx: &App) -> Option<u64> {
        self.selection(cx).map(|selection| selection.amount)
    }

    fn estimate(&self, selection: &Selection) -> Option<&Option<Quote>> {
        self.quotes
            .iter()
            .find(|(key, _)| key == selection)
            .map(|(_, quote)| quote)
    }

    fn set_amount(&mut self, amount: u64, w: &mut Window, cx: &mut Context<Desk>) {
        let Some(fields) = self.fields.as_ref() else {
            return;
        };
        let text = if self
            .info
            .as_ref()
            .is_some_and(|i| i.presets().contains(&amount))
        {
            self.preset = Some(amount);
            String::new()
        } else {
            amount.to_string()
        };
        self.committed_amount = text.clone().into();
        fields.amount.update(cx, |f, c| f.set_value(text, w, c));
    }

    fn apply_info(&mut self, info: Info, w: &mut Window, cx: &mut Context<Desk>) {
        self.read_at = Some(Instant::now());
        self.quotes.clear();
        let closed = self
            .method
            .as_ref()
            .is_some_and(|id| !info.methods().iter().any(|m| m.id == *id));
        if closed || self.method.is_none() {
            self.method = info.methods().first().map(|m| m.id.clone());
        }
        if closed {
            self.message = Some((false, "原支付方式已暂停，请重新核对可用渠道和金额。".into()));
        }
        if self.preset.is_none_or(|v| !info.presets().contains(&v)) {
            self.preset = info.presets().first().copied();
        }
        self.info = Some(info);
        self.apply_prefill(w, cx);
    }

    fn apply_prefill(&mut self, w: &mut Window, cx: &mut Context<Desk>) {
        if let Some(prefill) = self.prefill
            && let Some(info) = &self.info
            && let Some(method) = &self.method
            && let Ok(minimum) = info.minimum(method)
        {
            let amount = prefill.amount(minimum);
            if matches!(prefill, Prefill::Shortfall(_)) {
                self.prefill = None;
            }
            self.set_amount(amount, w, cx);
            if amount < minimum {
                self.message = Some((
                    false,
                    "所选活动金额低于当前渠道的最低充值额，请换个渠道或自行调整金额。".into(),
                ));
            }
        }
    }
}

// Convert only full-width decimal digits. Invalid punctuation and whitespace
// still reach the service's normal integer and minimum checks unchanged.
fn normalize_amount(input: SharedString) -> SharedString {
    if input.is_ascii() {
        return input;
    }
    input
        .chars()
        .map(|ch| match ch {
            '０'..='９' => (b'0' + (ch as u32 - '０' as u32) as u8) as char,
            _ => ch,
        })
        .collect::<String>()
        .into()
}

impl Desk {
    fn topup_visible(&self) -> bool {
        let a = &self.account;
        self.nav.page() == Page::Account
            && a.page == Screen::Wallet
            && a.wallet_tab == WalletTab::Topup
            && a.topup.active()
            && !a.busy
            && !a.closing
            && a.profile()
                .is_some_and(|p| Some(p.account) == a.topup.owner)
    }

    fn topup_expired(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let a = &mut self.account;
        a.session = None;
        a.flow.sign_out();
        a.reset_form(Screen::Login, w, cx);
        a.notice = Some(Failure::SessionLost.message());
        self.sync_after_account_switch(w, cx);
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalization_accepts_full_width_digits_but_preserves_invalid_input() {
        assert_eq!(normalize_amount("０５0".into()).as_ref(), "050");
        assert_eq!(normalize_amount(" １.２ ".into()).as_ref(), " 1.2 ");
        assert_eq!(normalize_amount("　".into()).as_ref(), "　");
    }

    #[test]
    fn promotions_never_round_up_to_a_channel_minimum() {
        assert_eq!(Prefill::Promotion(5).amount(50), 5);
        assert_eq!(Prefill::Promotion(50).amount(5), 50);
        assert_eq!(Prefill::Shortfall(5).amount(50), 50);
        assert_eq!(Prefill::Shortfall(50).amount(5), 50);
    }

    #[test]
    fn warm_options_are_scoped_to_a_minute_and_exiting_invalidates_confirmation() {
        let mut state = State {
            active: true,
            read_at: Some(Instant::now()),
            ..Default::default()
        };
        assert!(!state.stale());
        state.read_at = Instant::now().checked_sub(REFRESH_AFTER);
        assert!(state.stale());
        let attempt = state.attempt;
        state.exit();
        assert!(!state.active());
        assert_ne!(state.attempt, attempt);
    }
}
