//! A failed media GET may be retried without reissuing the paid POST.
//! Signed links live only here, bounded to one day and one account.
use super::{Asset, Images, PaidStore, Problem, Stage, memory::Pending, response::Entry};
use std::{
    collections::VecDeque,
    sync::{Arc, Condvar, Mutex, atomic::AtomicBool},
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

const TTL: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_HELD: usize = 32;
const MAX_BYTES: usize = 192 * 1024 * 1024;

enum Item {
    Link(Zeroizing<String>),
    Local(Arc<Pending>),
}

pub(super) struct Receipt {
    grant: Arc<dyn PaidStore>,
    prompt: Arc<Zeroizing<String>>,
    relay_id: Option<String>,
    items: Vec<Item>,
    after_stop: bool,
}

impl Receipt {
    pub fn new(
        grant: Arc<dyn PaidStore>,
        prompt: String,
        relay_id: Option<String>,
        entries: Vec<Entry>,
    ) -> Self {
        let prompt = Arc::new(Zeroizing::new(prompt));
        let items = entries
            .into_iter()
            .map(|entry| match entry {
                Entry::Inline(p) => Item::Local(Pending::new(p, grant.clone(), prompt.clone())),
                Entry::Remote(url) => Item::Link(url),
            })
            .collect();
        Self {
            grant,
            prompt,
            relay_id,
            items,
            after_stop: false,
        }
    }

    fn memory(&self) -> usize {
        self.prompt.len()
            + self
                .items
                .iter()
                .map(|item| match item {
                    Item::Link(link) => link.len(),
                    Item::Local(p) => p.bytes(),
                })
                .sum::<usize>()
    }

    pub fn remote(&self) -> bool {
        self.items.iter().any(|i| matches!(i, Item::Link(_)))
    }

    pub fn finish(
        &mut self,
        images: &Images,
        manual: bool,
        detached: &dyn Fn() -> bool,
        emit: &mut dyn FnMut(Stage),
    ) -> Outcome {
        let mut failure = None;
        for item in &mut self.items {
            if let Item::Link(url) = item {
                match images.gateway.download(url, manual) {
                    Ok(picture) => {
                        *item = Item::Local(Pending::new(
                            picture,
                            self.grant.clone(),
                            self.prompt.clone(),
                        ))
                    }
                    Err(Problem::Offline | Problem::Busy | Problem::Timeout) => {
                        failure = Some(Problem::DownloadHeld);
                        break;
                    }
                    Err(error) => {
                        failure = Some(error);
                        break;
                    }
                }
            }
        }
        if !detached() {
            emit(Stage::Saving)
        }
        // Keep inline results even if an earlier URL failed. The Pending cell
        // shares the ID with local recovery without sharing any remote URL.
        let mut assets = Vec::new();
        for item in &self.items {
            if let Item::Local(picture) = item {
                self.after_stop |= detached();
                match picture.save(self.after_stop) {
                    Ok((id, _)) => assets.push(Asset {
                        id,
                        picture: picture.picture.clone(),
                        relay_request_id: self.relay_id.clone(),
                    }),
                    Err(_) => {
                        if images.memory.remember(picture).is_err() {
                            failure = Some(Problem::Save);
                        } else if failure != Some(Problem::Save) {
                            failure = Some(Problem::MemoryOnly);
                        }
                    }
                }
            }
        }
        self.after_stop |= detached();
        failure.map_or(Ok(assets), Err)
    }
}

type Outcome = Result<Vec<Asset>, Problem>;

#[derive(Default)]
struct Flight {
    answer: Mutex<Option<Outcome>>,
    ready: Condvar,
}

impl Flight {
    fn wait(&self, current: &dyn Fn() -> bool) -> Outcome {
        let mut answer = self.answer.lock().map_err(|_| Problem::Busy)?;
        while current() {
            if let Some(result) = answer.as_ref() {
                return result.clone();
            }
            answer = self
                .ready
                .wait_timeout(answer, Duration::from_millis(25))
                .map_err(|_| Problem::Busy)?
                .0;
        }
        Err(Problem::Stopped)
    }

    fn publish(&self, result: Outcome) {
        if let Ok(mut answer) = self.answer.lock() {
            *answer = Some(result);
            self.ready.notify_all();
        }
    }
}

enum State {
    Ready(Receipt),
    Running(Arc<Flight>),
}

struct Record {
    id: String,
    since: Instant,
    state: State,
    bytes: usize,
}

#[derive(Default)]
pub(super) struct Held(Mutex<VecDeque<Record>>);

impl Held {
    fn prune(list: &mut VecDeque<Record>, now: Instant) {
        list.retain(|r| {
            matches!(r.state, State::Running(_)) || now.saturating_duration_since(r.since) < TTL
        });
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, VecDeque<Record>>, Problem> {
        let mut list = self.0.lock().map_err(|_| Problem::Busy)?;
        Self::prune(&mut list, Instant::now());
        Ok(list)
    }

    pub fn contains(&self, id: &str) -> bool {
        self.lock()
            .is_ok_and(|list| list.iter().any(|r| r.id == id))
    }

    pub fn busy(&self) -> bool {
        self.lock()
            .is_ok_and(|list| list.iter().any(|r| matches!(&r.state, State::Running(_))))
    }

    pub fn keep(&self, id: &str, receipt: Receipt) -> Result<(), Problem> {
        Self::insert(&mut *self.lock()?, id, Instant::now(), receipt)
    }

    fn insert(
        list: &mut VecDeque<Record>,
        id: &str,
        since: Instant,
        receipt: Receipt,
    ) -> Result<(), Problem> {
        let bytes = receipt.memory();
        if bytes > MAX_BYTES || since.elapsed() >= TTL {
            return Err(Problem::DownloadExpired);
        }
        while list.len() >= MAX_HELD
            || bytes + list.iter().map(|r| r.bytes).sum::<usize>() > MAX_BYTES
        {
            let index = list
                .iter()
                .position(|r| matches!(&r.state, State::Ready(_)))
                .ok_or(Problem::DownloadExpired)?;
            list.remove(index);
        }
        list.push_back(Record {
            id: id.into(),
            since,
            state: State::Ready(receipt),
            bytes,
        });
        Ok(())
    }

    fn begin(&self, id: &str) -> Result<(Arc<Flight>, Option<Receipt>), Problem> {
        let mut list = self.lock()?;
        let index = list
            .iter()
            .position(|r| r.id == id)
            .ok_or(Problem::DownloadExpired)?;
        if let State::Running(flight) = &list[index].state {
            return Ok((flight.clone(), None));
        }
        if list
            .iter()
            .filter(|r| matches!(r.state, State::Running(_)))
            .count()
            >= 2
        {
            return Err(Problem::Busy);
        }
        let flight = Arc::<Flight>::default();
        let State::Ready(work) =
            std::mem::replace(&mut list[index].state, State::Running(flight.clone()))
        else {
            unreachable!()
        };
        Ok((flight, Some(work)))
    }

    fn settle(&self, id: &str, receipt: Receipt, flight: &Flight, result: Outcome) -> Outcome {
        let finalized = self.complete(id, receipt, result);
        flight.publish(finalized.clone());
        finalized
    }

    fn complete(&self, id: &str, receipt: Receipt, result: Outcome) -> Outcome {
        let mut list = self.0.lock().map_err(|_| Problem::Busy)?;
        let index = list
            .iter()
            .position(|r| r.id == id)
            .ok_or(Problem::DownloadExpired)?;
        let record = list.remove(index).ok_or(Problem::DownloadExpired)?;
        if receipt.remote() && matches!(result, Err(Problem::DownloadHeld | Problem::MemoryOnly)) {
            // Retrying does not extend the provider link's retention period.
            let retained = Self::insert(&mut list, id, record.since, receipt);
            if matches!(result, Err(Problem::DownloadHeld)) {
                retained?;
            }
        }
        result
    }
}

impl Images {
    pub fn has_held_download(&self, id: &str) -> bool {
        self.current() && self.held.contains(id)
    }

    pub fn retry_download(
        &self,
        id: &str,
        stop: &AtomicBool,
        mut emit: impl FnMut(Stage),
    ) -> Outcome {
        self.check(stop)?;
        let (flight, work) = self.held.begin(id)?;
        let detached = || self.check(stop).is_err();
        let Some(mut work) = work else {
            return flight.wait(&|| !detached());
        };
        emit(Stage::Downloading);
        let result = if detached() {
            Err(Problem::DownloadHeld)
        } else {
            work.finish(self, true, &detached, &mut emit)
        };
        let result = self.held.settle(id, work, &flight, result);
        if detached() {
            Err(Problem::Stopped)
        } else {
            result
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use xingmang_media::Picture;

    struct Sink;
    impl PaidStore for Sink {
        fn save(&self, _: &Picture, _: &str, _: bool) -> Result<String, Problem> {
            panic!("link bookkeeping must not write an image")
        }
    }

    fn receipt() -> Receipt {
        Receipt::new(
            Arc::new(Sink),
            String::new(),
            None,
            vec![Entry::Remote(Zeroizing::new(
                "https://assets.example.test/a".to_owned(),
            ))],
        )
    }

    #[test]
    fn retains_at_most_thirty_two_downloads_for_one_day() {
        let held = Held::default();
        for i in 0..=MAX_HELD {
            held.keep(&i.to_string(), receipt()).unwrap();
        }
        assert!(!held.contains("0"));
        assert!(held.contains("1"));
        let mut list = held.lock().unwrap();
        assert_eq!(list.len(), MAX_HELD);
        let now = list.back().unwrap().since;
        Held::prune(&mut list, now + TTL);
        assert!(list.is_empty());
    }

    #[test]
    fn concurrent_clicks_share_one_attempt_and_the_same_expiry() {
        let held = Held::default();
        held.keep("ticket", receipt()).unwrap();
        let since = held.lock().unwrap()[0].since;
        let (a, work) = held.begin("ticket").unwrap();
        let (b, other) = held.begin("ticket").unwrap();
        assert!(Arc::ptr_eq(&a, &b));
        assert!(other.is_none());
        let error = held
            .settle("ticket", work.unwrap(), &a, Err(Problem::DownloadHeld))
            .unwrap_err();
        assert_eq!(b.wait(&|| true).unwrap_err(), error);
        assert_eq!(held.lock().unwrap()[0].since, since);
        assert!(!held.busy());
    }
}
