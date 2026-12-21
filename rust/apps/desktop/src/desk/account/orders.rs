//! One order browser per wallet. Window events invalidate data, but only
//! the account service supplies the status and amounts displayed here.
use super::*;
use xingmang_account_core::AccountId;
use xingmang_account_service::orders::{Order, Page as OrderPage, Status};

mod controller;
mod filter;
#[cfg(feature = "ui-tests")]
pub(super) mod probe;
mod search;
#[cfg(test)]
mod tests;
mod view;

const PAGE_SIZE: u64 = 20;
const LAST_PAGE: u64 = 1_000_000;
const SEARCH_DELAY: Duration = Duration::from_millis(300);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Action {
    Open,
    Refresh,
    Retry,
    Clear,
    Filter(usize),
    ResetFilters,
    Page(u64),
    Detail(u64),
    Copy(u64),
    Close,
}

// The general job counter changes on a balance refresh. Bind a visit to
// the login marker instead, so even a new login of the same user is distinct.
#[derive(Clone)]
struct Login {
    owner: AccountId,
    marker: std::sync::Weak<()>,
}

impl PartialEq for Login {
    fn eq(&self, other: &Self) -> bool {
        self.owner == other.owner && self.marker.ptr_eq(&other.marker)
    }
}

impl Login {
    fn of(panel: &Panel) -> Option<Self> {
        Some(Self {
            owner: panel.profile()?.account,
            marker: Arc::downgrade(&panel.identity.as_ref()?.1),
        })
    }
}

#[derive(Clone)]
struct Query {
    keyword: String,
    page: u64,
}

impl Query {
    fn first(value: &str) -> Self {
        Self {
            keyword: value.trim().to_owned(),
            page: 1,
        }
    }

    fn accepts(&self, page: &OrderPage, owner: AccountId) -> bool {
        page.owner == owner
            && self.keyword == page.keyword
            && self.page == page.page
            && page.page_size == PAGE_SIZE
    }

    fn turn(&self, next: u64, total: u64) -> Option<Self> {
        ((1..=LAST_PAGE).contains(&next)
            && next.abs_diff(self.page) == 1
            && (next < self.page || next <= total.div_ceil(PAGE_SIZE)))
        .then(|| Self {
            keyword: self.keyword.clone(),
            page: next,
        })
    }
}

impl Default for Query {
    fn default() -> Self {
        Self::first("")
    }
}

struct Pending {
    ticket: Arc<()>,
    detail: bool,
}

struct Delayed {
    ticket: Arc<()>,
    _timer: Task<()>,
}

struct Search {
    login: Login,
    field: Entity<InputState>,
    controls: filter::Handles,
    delay: Option<Delayed>,
    _listener: Subscription,
}

#[derive(Default)]
pub(super) struct State {
    search: Option<Search>,
    query: Query,
    filters: filter::Filters,
    data: Option<Box<OrderPage>>,
    detail: Option<String>,
    pending: Option<Pending>,
    failed: Option<Failure>,
    open: Option<(Login, String)>,
    #[cfg(feature = "ui-tests")]
    reads: usize,
}

impl State {
    pub(super) fn active(&self) -> bool {
        self.search.is_some()
    }

    #[cfg(feature = "ui-tests")]
    pub(super) fn showing_pending(&self, trade: &str) -> bool {
        self.active()
            && !self.delayed()
            && self.pending.is_none()
            && self.failed.is_none()
            && self.query.page == 1
            && self.query.keyword == trade
            && self.data.as_ref().is_some_and(|p| {
                self.search
                    .as_ref()
                    .is_some_and(|s| self.query.accepts(p, s.login.owner))
                    && p.orders
                        .iter()
                        .any(|o| o.trade_no == trade && o.status == Status::Pending)
            })
    }

    pub(super) fn nested(&self) -> bool {
        self.detail.is_some()
    }

    pub(super) fn dismiss(&mut self) -> bool {
        if self.detail.take().is_none() {
            return false;
        }
        // A checkout event may be refreshing the entire page behind the
        // selected order. Keep that read alive when leaving the detail.
        if self.pending.as_ref().is_some_and(|p| p.detail) {
            self.pending = None;
        }
        self.failed = None;
        true
    }

    pub(super) fn exit(&mut self) {
        // An open checkout can outlive a tab visit. Never retain the search
        // editor, its undo buffer, or any request across visits.
        *self = Self {
            open: self.open.take(),
            #[cfg(feature = "ui-tests")]
            reads: self.reads,
            ..Default::default()
        };
    }

    pub(super) fn composing(&self, cx: &App) -> bool {
        !self.nested()
            && self
                .search
                .as_ref()
                .is_some_and(|s| s.field.read(cx).is_composing())
    }

    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        !self.nested()
            && self
                .search
                .as_ref()
                .is_some_and(|s| s.field.read(cx).focus_handle(cx).is_focused(w))
    }

    fn active_for(&self, login: &Login) -> bool {
        self.search.as_ref().is_some_and(|s| &s.login == login)
    }

    fn delayed(&self) -> bool {
        self.search.as_ref().is_some_and(|s| s.delay.is_some())
    }

    fn open_trade(&self, login: &Login) -> Option<&str> {
        self.open
            .as_ref()
            .filter(|(who, _)| who == login)
            .map(|(_, trade)| trade.as_str())
    }

    fn page(&self, session: &Session) -> Option<&OrderPage> {
        self.data
            .as_deref()
            .filter(|p| self.query.accepts(p, session.profile().account) && p.current(session))
    }

    fn selected(&self, session: &Session) -> Option<&Order> {
        let trade = self.detail.as_deref()?;
        self.page(session)?
            .orders
            .iter()
            .find(|o| o.trade_no == trade && o.current(session))
    }
}
