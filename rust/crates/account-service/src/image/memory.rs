//! Local-only retry. Keeping a Recovery after logout must not keep Chat,
//! signed download links, read permission or an active login alive.
use super::{Held, Images, PaidStore, Picture, Problem, options::valid_id, queue::Queue};
use std::sync::{
    Arc, Mutex, Weak,
    atomic::{AtomicBool, Ordering},
};
use zeroize::Zeroizing;

const MAX_PENDING: usize = 64;
const MAX_MEMORY: usize = 192 * 1024 * 1024;

pub(super) struct Pending {
    pub picture: Picture,
    grant: Arc<dyn PaidStore>,
    prompt: Arc<Zeroizing<String>>,
    stopped: AtomicBool,
    saved: AtomicBool,
    id: Mutex<Option<String>>,
}

impl Pending {
    pub fn new(
        picture: Picture,
        grant: Arc<dyn PaidStore>,
        prompt: Arc<Zeroizing<String>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            picture,
            grant,
            prompt,
            stopped: AtomicBool::new(false),
            saved: AtomicBool::new(false),
            id: Mutex::default(),
        })
    }

    pub fn bytes(&self) -> usize {
        self.picture.original().len() + self.picture.preview().0.len() + self.prompt.len()
    }

    fn saved(&self) -> bool {
        self.saved.load(Ordering::Acquire)
    }

    // A manual download may resolve other members of this batch at the same
    // time as automatic recovery. Serialize only this one durable write.
    pub fn save(&self, after_stop: bool) -> Result<(String, bool), Problem> {
        let mut slot = self.id.lock().map_err(|_| Problem::Save)?;
        if let Some(id) = slot.as_ref() {
            return Ok((id.clone(), false));
        }
        if after_stop {
            self.stopped.store(true, Ordering::Release)
        }
        let id = self.grant.save(
            &self.picture,
            &self.prompt,
            self.stopped.load(Ordering::Acquire),
        )?;
        if !valid_id(&id) {
            return Err(Problem::Save);
        }
        *slot = Some(id.clone());
        self.saved.store(true, Ordering::Release);
        Ok((id, true))
    }
}

#[derive(Default)]
pub(super) struct Memory {
    items: Mutex<Vec<Arc<Pending>>>,
    saving: AtomicBool,
}

impl Memory {
    pub fn remember(&self, item: &Arc<Pending>) -> Result<(), Problem> {
        let mut items = self.items.lock().map_err(|_| Problem::Save)?;
        items.retain(|p| !p.saved());
        if item.saved() || items.iter().any(|p| Arc::ptr_eq(p, item)) {
            return Ok(());
        }
        if items.len() >= MAX_PENDING
            || items.iter().map(|p| p.bytes()).sum::<usize>() + item.bytes() > MAX_MEMORY
        {
            return Err(Problem::Save);
        }
        items.push(item.clone());
        Ok(())
    }

    fn has_unsaved(&self) -> bool {
        self.items
            .lock()
            .is_ok_and(|items| items.iter().any(|p| !p.saved()))
    }

    fn recover(&self, stopped: impl Fn() -> bool) -> usize {
        if self.saving.swap(true, Ordering::AcqRel) {
            return 0;
        }
        let pending = self
            .items
            .lock()
            .map(|items| items.clone())
            .unwrap_or_default();
        let count = pending
            .iter()
            .filter(|p| matches!(p.save(stopped()), Ok((_, true))))
            .count();
        if let Ok(mut items) = self.items.lock() {
            items.retain(|p| !p.saved());
        }
        self.saving.store(false, Ordering::Release);
        count
    }
}

/// May outlive a login. Offers only accounting and write-only recovery of
/// already verified pictures. It cannot resubmit, download, or return assets.
#[derive(Clone)]
pub struct Recovery {
    memory: Arc<Memory>,
    queue: Arc<Queue>,
    downloads: Weak<Held>,
}

impl Recovery {
    pub fn has_pending_work(&self) -> bool {
        self.memory.saving.load(Ordering::Acquire)
            || self.queue.busy()
            || self.downloads.upgrade().is_some_and(|held| held.busy())
    }
    pub fn has_unsaved(&self) -> bool {
        self.memory.has_unsaved()
    }
    pub fn recover_unsaved(&self) -> usize {
        self.memory.recover(|| true)
    }
}

impl Images {
    pub fn recovery(&self) -> Recovery {
        Recovery {
            memory: self.memory.clone(),
            queue: self.queue.clone(),
            downloads: Arc::downgrade(&self.held),
        }
    }
    pub fn has_unsaved(&self) -> bool {
        self.memory.has_unsaved()
    }
    pub fn recover_unsaved(&self) -> usize {
        self.memory.recover(|| !self.current())
    }
}
