//! Account-bound notifications. The desktop only receives inert text and
//! typed offers. No upstream HTML, image, action URL or auth header escapes.
use crate::{AccountId, Call, Failure, Realm, Session, installation::Installation, topup::Topup};
use std::{
    collections::HashSet,
    sync::{Arc, Mutex, Weak},
};

mod decode;
mod promo;
mod state;
#[cfg(test)]
mod tests;
mod text;
mod wire;

pub use promo::{Promo, PromoKind, Tier};
pub use state::{ReadState, Reminder, ReminderKind};
pub(crate) use wire::Operation;
#[cfg(any(test, feature = "sample"))]
pub(crate) use wire::sample;

const MAX_ID: u64 = (1 << 53) - 1;
const DAY: i64 = 86_400_000;
const WEEK: i64 = 7 * DAY;

pub fn now_ms() -> i64 {
    crate::now().try_into().unwrap_or(i64::MAX)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Source {
    System,
    Collection,
    Timeline,
    Legacy(u64),
}

struct Stamp {
    account: AccountId,
    active: Weak<()>,
}

impl Stamp {
    fn current(&self, session: &Session) -> bool {
        !session.expired()
            && session.profile.account == self.account
            && session
                .active
                .as_ref()
                .is_some_and(|a| self.active.ptr_eq(&Arc::downgrade(a)))
    }
}

#[derive(Clone)]
pub struct Entry {
    pub id: String,
    pub title: String,
    pub body: String,
    pub extra: String,
    pub label: String,
    pub published_ms: Option<i64>,
    pub read: bool,
    pub promo: Option<Promo>,
    original: String,
    source: Source,
    stamp: Arc<Stamp>,
}

impl Entry {
    pub fn current(&self, session: &Session) -> bool {
        self.id == self.original && self.stamp.current(session)
    }

    pub fn preview(&self) -> Vec<String> {
        let mut lines = self.body.lines().map(str::trim).filter(|s| !s.is_empty());
        let mut shown: Vec<String> = lines
            .by_ref()
            .take(3)
            .map(|line| text::truncate(line, 80))
            .collect();
        if let Some(last) = shown.last_mut()
            && lines.next().is_some()
            && !last.ends_with('…')
        {
            last.push('…');
        }
        shown
    }

    pub fn short_title(&self) -> String {
        self.title
            .rsplit(['|', '｜'])
            .map(str::trim)
            .find(|s| !s.is_empty())
            .unwrap_or(&self.title)
            .to_owned()
    }
}

#[derive(Clone)]
pub struct Feed {
    pub entries: Vec<Entry>,
    pub tiers: Vec<Tier>,
    pub can_topup: bool,
    stamp: Arc<Stamp>,
}

impl Feed {
    pub fn current(&self, session: &Session) -> bool {
        self.stamp.current(session)
    }
}

#[derive(Default)]
struct Snapshot {
    stamp: Weak<Stamp>,
    unread: HashSet<String>,
    pending: HashSet<String>,
}

impl Snapshot {
    fn owns(&self, stamp: &Arc<Stamp>) -> bool {
        self.stamp.ptr_eq(&Arc::downgrade(stamp))
    }
}

#[derive(Clone)]
pub struct Announcements {
    permit: Arc<Installation>,
    active: Weak<()>,
    offers: Topup,
    snapshot: Arc<Mutex<Snapshot>>,
}

impl Session {
    pub fn announcements(&self) -> Result<Announcements, Failure> {
        Ok(Announcements {
            permit: Arc::new(self.installation()?),
            active: Arc::downgrade(self.active.as_ref().ok_or(Failure::SessionLost)?),
            offers: self.topup()?,
            snapshot: Default::default(),
        })
    }
}

impl Announcements {
    pub fn current(&self) -> bool {
        self.permit.current()
    }
    pub fn account(&self) -> AccountId {
        self.permit.account()
    }

    pub fn load(&self) -> Result<Feed, Failure> {
        self.permit.authorized()?;
        let stamp = Arc::new(Stamp {
            account: self.account(),
            active: self.active.clone(),
        });
        // Starting another refresh invalidates the previous remote read
        // authority, even if the new reply is malformed or arrives first.
        *self.snapshot.lock().map_err(|_| Failure::Busy)? = Snapshot {
            stamp: Arc::downgrade(&stamp),
            ..Default::default()
        };
        let entries = match self.account().realm() {
            Realm::Xingmang => {
                let system = self.request(Operation::System)?;
                let timeline = match self.request(Operation::Timeline) {
                    Ok(body) => decode::timeline(&body, &stamp),
                    Err(Failure::Stale | Failure::SessionLost) => return Err(Failure::Stale),
                    Err(_) => Vec::new(),
                };
                decode::combined(&system, timeline, &stamp)?
            }
            Realm::Legacy => decode::history(&self.request(Operation::History)?, &stamp)?,
        };
        let now = now_ms();
        let mut feed = Feed {
            entries,
            tiers: Vec::new(),
            can_topup: false,
            stamp,
        };
        // Offers come from the authenticated top-up service, never from a
        // number or link printed in an announcement. Its failure is optional.
        if feed.entries.iter().any(|e| {
            e.promo
                .is_some_and(|p| p.kind == PromoKind::Recharge && p.active(now))
        }) && let Ok(info) = self.offers.info()
        {
            feed.tiers = promo::tiers(&info);
            feed.can_topup = !info.methods().is_empty();
        }
        let auth = self.permit.authorized()?;
        if feed.entries.iter().any(|e| {
            [&e.title, &e.body, &e.extra]
                .iter()
                .any(|s| s.contains(auth.token.as_str()))
        }) {
            return Err(Failure::Network);
        }
        let mut state = self.snapshot.lock().map_err(|_| Failure::Busy)?;
        if !state.owns(&feed.stamp) {
            return Err(Failure::Stale);
        }
        state.unread = feed
            .entries
            .iter()
            .filter(|e| !e.read)
            .map(|e| e.id.clone())
            .collect();
        Ok(feed)
    }

    /// Local reads are persisted by the desktop. The historical backend
    /// acknowledges one server-issued row from this exact displayed snapshot.
    pub fn mark_read(&self, entry: &Entry) -> Result<(), Failure> {
        self.permit.authorized()?;
        if entry.original != entry.id || entry.stamp.account != self.account() {
            return Err(Failure::Stale);
        }
        {
            let mut state = self.snapshot.lock().map_err(|_| Failure::Busy)?;
            if !state.owns(&entry.stamp) {
                return Err(Failure::Stale);
            }
            if !state.unread.contains(&entry.id) {
                return Ok(());
            }
            if !state.pending.insert(entry.id.clone()) {
                return Err(Failure::Busy);
            }
        }
        let result = match entry.source {
            Source::Legacy(id) => self
                .request(Operation::Read(id))
                .and_then(|body| decode::receipt(&body)),
            _ => Ok(()),
        };
        let mut state = self.snapshot.lock().map_err(|_| Failure::Busy)?;
        if !state.owns(&entry.stamp) {
            return Err(Failure::Stale);
        }
        state.pending.remove(&entry.id);
        self.permit.authorized()?;
        result?;
        state.unread.remove(&entry.id);
        Ok(())
    }
}
