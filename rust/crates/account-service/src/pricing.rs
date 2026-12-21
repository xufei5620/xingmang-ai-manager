//! Read-only, login-scoped USD estimates. The site decides the actual charge.
//! Reading the directory never issues a model key or makes a paid request.
use crate::{
    AccountId, Bearer, Call, Failure, Line, Realm, Session, chat::Chat, installation::Installation,
};
use std::{
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};
use xingmang_account_core::video::Price;

mod decode;
#[cfg(any(feature = "sample", test))]
mod practice;
#[cfg(any(feature = "sample", test))]
pub(crate) use practice::sample;
#[cfg(test)]
mod tests;

pub(crate) const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_AGE: Duration = Duration::from_secs(600);
const RETRY_DELAY: Duration = Duration::from_secs(60);

/// Group multipliers have already been applied. Token prices are per million.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PriceKind {
    Call { per_call: f64 },
    Token { input: f64, output: f64 },
    Tiered,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PriceRow {
    pub model: String,
    pub group: String,
    pub ratio: f64,
    pub kind: PriceKind,
}

impl PriceRow {
    fn per_call(&self) -> Option<f64> {
        match self.kind {
            PriceKind::Call { per_call } => Some(per_call),
            PriceKind::Token { .. } | PriceKind::Tiered => None,
        }
    }
}

struct Directory {
    account: AccountId,
    rows: Vec<PriceRow>,
    groups: Vec<String>,
    loaded: Instant,
}

impl Directory {
    fn fresh(&self) -> bool {
        let lifetime = if self.rows.is_empty() {
            RETRY_DELAY
        } else {
            MAX_AGE
        };
        self.loaded.elapsed() < lifetime
    }
}

#[derive(Clone)]
pub struct PriceList {
    permit: Arc<Installation>,
    directory: Arc<Directory>,
}

impl PriceList {
    pub fn current(&self) -> bool {
        self.directory.account == self.permit.account()
            && self.directory.fresh()
            && self.permit.current()
    }

    pub fn rows(&self) -> &[PriceRow] {
        if self.current() {
            &self.directory.rows
        } else {
            &[]
        }
    }

    pub fn groups(&self) -> &[String] {
        if self.current() {
            &self.directory.groups
        } else {
            &[]
        }
    }

    pub fn per_call_usd(&self, model: &str, group: &str) -> Option<f64> {
        self.rows()
            .iter()
            .find(|row| row.model == model && row.group == group)
            .and_then(PriceRow::per_call)
    }

    /// Count is the number of calls, never the clip duration or token count.
    pub fn estimate_usd(&self, model: &str, group: &str, count: usize) -> Option<f64> {
        if count == 0 || count as u64 > (1 << 53) - 1 {
            return None;
        }
        let total = self.per_call_usd(model, group)? * count as f64;
        total.is_finite().then(|| decode::rounded(total))
    }

    /// Project at confirmation time so an expired list cannot create a new quote.
    pub fn video_prices(&self) -> Vec<Price> {
        self.rows()
            .iter()
            .map(|row| Price {
                group: row.group.clone(),
                model: row.model.clone(),
                per_call_usd: row.per_call(),
            })
            .collect()
    }
}

struct Entry {
    login: Weak<Bearer>,
    completed: Instant,
    result: Result<Arc<Directory>, Failure>,
}

impl Entry {
    fn reusable(&self, auth: &Bearer, retry: bool, started: Instant) -> bool {
        if !std::ptr::eq(self.login.as_ptr(), auth) {
            return false;
        }
        // A worker queued behind a read shares that answer, including errors.
        // AccountPrices also treats a valid but empty list as unreadable.
        let allow_retry = retry && self.completed <= started;
        match &self.result {
            Ok(data) => data.fresh() && !(allow_retry && data.rows.is_empty()),
            Err(_) => !allow_retry && self.completed.elapsed() < RETRY_DELAY,
        }
    }
}

#[derive(Default)]
pub(crate) struct State {
    // Only workers take the serial lock. A preview switch can invalidate the
    // cached result without ever waiting for a network operation.
    serial: Mutex<()>,
    cache: Mutex<Option<Entry>>,
}

impl State {
    #[cfg(any(feature = "sample", test))]
    pub(crate) fn invalidate(&self) {
        if let Ok(mut cache) = self.cache.lock() {
            *cache = None;
        }
    }
}

#[derive(Clone)]
pub struct Pricing {
    permit: Arc<Installation>,
}

impl Session {
    pub fn pricing(&self) -> Result<Pricing, Failure> {
        Ok(Pricing {
            permit: Arc::new(self.installation()?),
        })
    }
}

impl Chat {
    pub fn pricing(&self) -> Pricing {
        Pricing {
            permit: self.pricing_permit(),
        }
    }
}

impl Pricing {
    /// A fresh list held by another still-open login is not interchangeable.
    pub fn accepts(&self, list: &PriceList) -> bool {
        Arc::ptr_eq(&self.permit.provisioning, &list.permit.provisioning)
            && self.permit.account() == list.directory.account
            && self.permit.current()
            && list.current()
    }

    /// Blocking. Legacy accounts have no price directory and issue no request.
    pub fn read(&self) -> Result<Option<PriceList>, Failure> {
        self.load(false)
    }

    /// An explicit retry bypasses the cooldown for failures and empty lists.
    pub fn retry(&self) -> Result<Option<PriceList>, Failure> {
        self.load(true)
    }

    fn load(&self, retry: bool) -> Result<Option<PriceList>, Failure> {
        let started = Instant::now();
        self.permit.authorized()?;
        if self.permit.account().realm() != Realm::Xingmang {
            return Ok(None);
        }
        let state = &self.permit.provisioning.4;
        let _worker = state.serial.lock().map_err(|_| Failure::Busy)?;
        let auth = self.permit.authorized()?;
        let reuse = {
            let mut cache = state.cache.lock().map_err(|_| Failure::Busy)?;
            match cache.as_ref() {
                Some(entry) if entry.reusable(&auth, retry, started) => Some(entry.result.clone()),
                _ => {
                    *cache = None;
                    None
                }
            }
        };
        let result = if let Some(result) = reuse {
            result
        } else {
            let result = self.fetch(&auth).map(Arc::new);
            let mut cache = state.cache.lock().map_err(|_| Failure::Busy)?;
            self.permit.authorized()?;
            *cache = Some(Entry {
                login: Arc::downgrade(&auth),
                completed: Instant::now(),
                result: result.clone(),
            });
            result
        };
        self.permit.authorized()?;
        Ok(Some(PriceList {
            permit: self.permit.clone(),
            directory: result?,
        }))
    }

    fn fetch(&self, auth: &Bearer) -> Result<Directory, Failure> {
        // relay-line-fetch pins GET /api/pricing to the main Xingmang site,
        // even if chat and normal account calls use the direct line.
        let mut client = self.permit.owner.clone();
        client.route.line = Line::Primary;
        let res = client.request(Call::Pricing(auth))?;
        self.permit.authorized()?;
        match res.status {
            200..=299 => decode::directory(auth, &res.body),
            401 => Err(Failure::SessionLost),
            402 | 403 => Err(Failure::Restricted),
            429 => Err(Failure::RateLimited),
            _ => Err(Failure::Network),
        }
    }
}
