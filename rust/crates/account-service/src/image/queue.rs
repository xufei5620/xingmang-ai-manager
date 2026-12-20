use super::{Images, Problem, Stage};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Condvar, Mutex, atomic::AtomicBool},
    time::{Duration, Instant},
};

const ACTIVE: usize = 2;
const WAITING: usize = 64;
const RECENT: usize = 2048;

#[derive(Default)]
struct Jobs {
    active: HashMap<String, bool>,
    waiting: VecDeque<String>,
    // Suppress replay of the same logical submission after an ambiguous reply.
    // A deliberate new attempt gets a new id from its caller.
    sent: VecDeque<String>,
}

impl Jobs {
    fn enqueue(&mut self, id: &str) -> Result<bool, Problem> {
        if self.active.contains_key(id) || self.waiting.iter().chain(&self.sent).any(|x| x == id) {
            return Err(Problem::Duplicate);
        }
        let queued = self.active.len() >= ACTIVE || !self.waiting.is_empty();
        if self.waiting.len() >= WAITING {
            return Err(Problem::Busy);
        }
        self.waiting.push_back(id.to_owned());
        Ok(queued)
    }
}

#[derive(Default)]
pub(super) struct Queue {
    jobs: Mutex<Jobs>,
    changed: Condvar,
}

pub(super) struct Slot<'a> {
    queue: &'a Queue,
    id: &'a str,
    pub started: Instant,
}

impl Queue {
    pub fn acquire<'a>(
        &'a self,
        images: &Images,
        id: &'a str,
        stop: &AtomicBool,
        emit: &mut dyn FnMut(Stage),
    ) -> Result<Slot<'a>, Problem> {
        images.check(stop)?;
        let mut jobs = self.jobs.lock().map_err(|_| Problem::Busy)?;
        if images.held.contains(id) {
            return Err(Problem::Duplicate);
        }
        let queued = jobs.enqueue(id)?;
        let mut slot = Slot {
            queue: self,
            id,
            started: Instant::now(),
        };
        drop(jobs);
        if queued {
            emit(Stage::Queued)
        }
        let mut jobs = self.jobs.lock().map_err(|_| Problem::Busy)?;
        loop {
            images.check(stop)?;
            if jobs.active.len() < ACTIVE && jobs.waiting.front().is_some_and(|x| x == id) {
                jobs.waiting.pop_front();
                jobs.active.insert(id.to_owned(), false);
                self.changed.notify_all();
                slot.started = Instant::now();
                return Ok(slot);
            }
            jobs = self
                .changed
                .wait_timeout(jobs, Duration::from_millis(25))
                .map_err(|_| Problem::Busy)?
                .0;
        }
    }

    pub fn busy(&self) -> bool {
        self.jobs
            .lock()
            .map_or(true, |j| !j.active.is_empty() || !j.waiting.is_empty())
    }

    pub fn dispatched(&self, id: &str) -> bool {
        self.jobs.lock().map_or(true, |j| {
            j.active.get(id) == Some(&true) || j.sent.iter().any(|x| x == id)
        })
    }
}

impl Slot<'_> {
    pub fn unsent(&mut self) {
        if let Ok(mut jobs) = self.queue.jobs.lock()
            && let Some(sent) = jobs.active.get_mut(self.id)
        {
            *sent = false;
        }
    }

    pub fn mark(&mut self) -> Result<(), Problem> {
        let mut jobs = self.queue.jobs.lock().map_err(|_| Problem::Busy)?;
        let sent = jobs.active.get_mut(self.id).ok_or(Problem::Busy)?;
        if *sent {
            return Err(Problem::Duplicate);
        }
        *sent = true;
        Ok(())
    }
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        if let Ok(mut jobs) = self.queue.jobs.lock() {
            jobs.waiting.retain(|x| x != self.id);
            if jobs.active.remove(self.id) == Some(true) {
                if jobs.sent.len() >= RECENT {
                    jobs.sent.pop_front();
                }
                jobs.sent.push_back(self.id.to_owned());
            }
            self.queue.changed.notify_all();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_running_and_sixty_four_waiting_never_admit_a_duplicate_or_overflow() {
        let mut jobs = Jobs::default();
        jobs.active.insert("running".into(), false);
        jobs.active.insert("paid".into(), true);
        for id in 0..64 {
            assert_eq!(jobs.enqueue(&id.to_string()), Ok(true));
        }
        assert_eq!(jobs.enqueue("running"), Err(Problem::Duplicate));
        assert_eq!(jobs.enqueue("paid"), Err(Problem::Duplicate));
        assert_eq!(jobs.enqueue("1"), Err(Problem::Duplicate));
        assert_eq!(jobs.enqueue("65"), Err(Problem::Busy));
        assert_eq!(jobs.waiting.len(), 64);
        assert_eq!(jobs.waiting.pop_front().as_deref(), Some("0"));
        assert_eq!(jobs.enqueue("65"), Ok(true));
        assert_eq!(jobs.waiting.pop_front().as_deref(), Some("1"));
    }
}
