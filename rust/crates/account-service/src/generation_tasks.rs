//! Customer-facing GET /api/task/self. A read never starts, resumes or
//! downloads a generation. Keep the handle on the requesting screen, and
//! only observe notifications after accepting a current page.
use crate::{AccountId, Call, Failure, Realm, Session, installation::Installation};
use std::{
    collections::VecDeque,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};
use xingmang_billing_core::{calendar::Calendar, usage::UsageCost};

mod decode;
#[cfg(any(test, feature = "sample"))]
mod practice;
mod query;
#[cfg(test)]
mod tests;
#[cfg(any(test, feature = "sample"))]
pub(crate) use practice::sample;
pub use query::Filters;
pub(crate) use query::Query;

#[derive(Clone)]
pub struct Task {
    pub id: u64,
    pub task_id: String,
    pub platform: String,
    pub group: String,
    pub quota: u64,
    pub cost: Option<UsageCost>,
    pub action: String,
    pub status: String,
    pub progress: String,
    pub fail_reason: String,
    /// Copy on explicit user action only. Never navigate or fetch this URL.
    pub result_url: String,
    pub submit_at: Option<i64>,
    pub start_at: Option<i64>,
    pub finish_at: Option<i64>,
    pub origin_model_name: String,
    pub upstream_model_name: String,
}
impl Task {
    pub fn status_label(&self) -> &'static str {
        query::status_label(&self.status).unwrap_or("待确认")
    }
}

#[derive(Clone)]
pub struct Page {
    pub owner: AccountId,
    pub filters: Filters,
    pub clock: Calendar,
    pub page: u64,
    pub page_size: u64,
    pub total: u64,
    pub tasks: Vec<Task>,
}

pub struct ReadHandle {
    _live: Arc<()>,
}
pub struct Reader {
    permit: Installation,
    live: Weak<()>,
    deadline: Instant,
    #[cfg(any(feature = "sample", test))]
    demo: Arc<std::sync::atomic::AtomicBool>,
}

impl Session {
    pub fn generation_tasks(&self) -> Result<(ReadHandle, Reader), Failure> {
        if self.profile.account.realm() != Realm::Xingmang {
            return Err(Failure::WrongRealm);
        }
        let live = Arc::new(());
        let reader = Reader {
            permit: self.installation()?,
            live: Arc::downgrade(&live),
            deadline: Instant::now() + Duration::from_secs(20),
            #[cfg(any(feature = "sample", test))]
            demo: self.task_demo.clone(),
        };
        Ok((ReadHandle { _live: live }, reader))
    }
}

impl Reader {
    fn check(&self) -> Result<(), Failure> {
        if self.live.strong_count() == 0 {
            return Err(Failure::Stale);
        }
        if Instant::now() >= self.deadline {
            return Err(Failure::Timeout);
        }
        self.permit.authorized()?;
        Ok(())
    }

    /// Run on a worker. Dropping the screen handle invalidates this response,
    /// even when the network completed successfully during an account switch.
    pub fn list(self, filters: Filters, page: u64, page_size: u64) -> Result<Page, Failure> {
        self.check()?;
        let clock = Calendar::local((crate::now() / 1000) as i64)
            .map_err(|_| Failure::InvalidUsageFilter)?;
        let owner = self.permit.account();
        let query = Query::new(owner, filters, page, page_size, &clock)?;
        #[cfg(any(test, feature = "sample"))]
        let query = Query {
            demo: self.demo.clone(),
            ..query
        };
        let auth = self.permit.authorized()?;
        let response = self.permit.owner.request(Call::Generation(&auth, &query));
        self.check()?;
        let response = response?;
        match response.status {
            200..=299 => (),
            401 => return Err(Failure::SessionLost),
            403 => return Err(Failure::Restricted),
            408 | 504 => return Err(Failure::Timeout),
            429 => return Err(Failure::RateLimited),
            _ => return Err(Failure::Network),
        }
        let (total, mut tasks) = decode::page(&response.body, &query, &auth.token)?;
        if !tasks.is_empty() {
            self.check()?;
            let unit = self
                .permit
                .owner
                .request(Call::Status)
                .ok()
                .filter(|r| (200..300).contains(&r.status))
                .and_then(|r| crate::reports::unit(&r.body));
            for task in &mut tasks {
                task.cost = UsageCost::from_quota(task.quota, unit);
            }
        }
        self.check()?;
        Ok(Page {
            owner,
            clock,
            filters: query.filters,
            page,
            page_size,
            total,
            tasks,
        })
    }
}

// Bound the observation window as in AccountUsage. Notification identifiers
// contain only the account scope, numeric row ID and finish time, never a
// prompt, result URL, model name, remote task ID or credential.
#[derive(Default)]
pub struct Notifications {
    seen: VecDeque<Seen>,
}
struct Seen {
    owner: AccountId,
    id: u64,
    known: bool,
    done: bool,
}
impl Notifications {
    pub fn observe(&mut self, page: &Page) -> Vec<String> {
        let mut keys = Vec::new();
        if page.owner.realm() != Realm::Xingmang {
            return keys;
        }
        for task in &page.tasks {
            let success = task.status == "SUCCESS";
            let known = !task.status.is_empty();
            if let Some(previous) = self
                .seen
                .iter_mut()
                .find(|s| s.owner == page.owner && s.id == task.id)
            {
                if previous.known && !previous.done && success {
                    keys.push(format!(
                        "xm-account:{}:{}:{}",
                        page.owner.user_id(),
                        task.id,
                        task.finish_at.unwrap_or_default().saturating_mul(1000)
                    ));
                }
                previous.known = known;
                previous.done |= success;
            } else {
                self.seen.push_back(Seen {
                    owner: page.owner,
                    id: task.id,
                    known,
                    done: success,
                });
            }
        }
        while self.seen.len() > 200 {
            self.seen.pop_front();
        }
        keys
    }
}
