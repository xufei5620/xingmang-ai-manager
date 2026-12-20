//! Only the tool manager supplies the base. No home discovery, account lookup,
//! network access, or automatic recovery during list and preview.
use super::*;
use std::path::Path;
use xingmang_account_core::Realm;
use xingmang_storage::{
    profile_tx::{ConfigStore, Profile},
    tools as disk,
};

const MISSING: &str = "找不到原来的预览目录，请重新读取备份。";

impl Job {
    pub(in crate::desk) fn restoring(&self) -> bool {
        matches!(self.request, Request::Restore(_))
    }

    pub(in crate::desk) fn run(
        self,
        root: &Path,
        site: Realm,
        stop: &AtomicBool,
    ) -> Result<Response> {
        let current = || {
            !stop.load(Ordering::Acquire)
                && self.owner.stamp.strong_count() > 0
                && self.permit.current()
                && self.permit.account().realm() == site
        };
        let outcome = perform(root, self.tool, self.request, current)?;
        Ok(Response {
            tool: self.tool,
            generation: self.owner.generation,
            outcome,
        })
    }
}

fn perform(
    root: &Path,
    tool: Tool,
    request: Request,
    current: impl Fn() -> bool,
) -> Result<Outcome> {
    if !current() {
        return Err(STALE);
    }
    let profile = match tool {
        Tool::Claude => Profile::Claude,
        Tool::Codex => Profile::Codex,
        Tool::Grok => Profile::Grok,
        _ => return Err(STALE),
    };
    let store = ConfigStore::new(root.to_owned(), profile);
    let write = matches!(request, Request::Create | Request::Restore(_));
    if let Request::Restore(plan) = &request
        && !plan.belongs_to(&store)
    {
        return Err(STALE);
    }
    if matches!(request, Request::Create) {
        disk::ensure_private(root)?;
    } else {
        disk::check_directory(root.parent().ok_or(MISSING)?)?;
        if matches!(request, Request::List)
            && std::fs::symlink_metadata(root)
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        {
            return if current() {
                Ok(Outcome::Listed(Vec::new()))
            } else {
                Err(STALE)
            };
        }
        disk::check_directory(root)?;
    }
    if !current() {
        return Err(STALE);
    }
    // Serialize with installations and removals before the narrower per-profile
    // lock. Neither read-only path creates a lock, profile or recovery file.
    let lock = write.then(|| disk::Lock::acquire(root)).transpose()?;
    let live = || current() && lock.as_ref().is_none_or(|guard| guard.check(root).is_ok());
    let outcome = match request {
        Request::List => Outcome::Listed(store.list_backups_if(live)?),
        Request::Preview(id) => {
            let preview = store.inspect_backup(id)?;
            if !live() {
                return Err(STALE);
            }
            let review = if preview.summary.can_restore {
                Review::Restore(Box::new(store.prepare_backup_restore(id)?))
            } else {
                Review::Inspect(preview)
            };
            Outcome::Review(review)
        }
        Request::Create => {
            store.create_backup_if(live)?;
            // A post-commit refresh failure cannot undo a successful operation.
            Outcome::Created(store.list_backups_if(live).ok())
        }
        Request::Restore(plan) => {
            plan.apply_if(live)?;
            Outcome::Restored(store.list_backups_if(live).ok())
        }
    };
    if !write && !live() {
        return Err(STALE);
    }
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_flow_serializes_writes_and_restores_only_the_reviewed_preview_root() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("private");
        let tool = Tool::Codex;
        let run = |request| perform(&root, tool, request, || true);
        assert!(matches!(run(Request::List), Ok(Outcome::Listed(rows)) if rows.is_empty()));
        assert!(perform(&root, tool, Request::Create, || false).is_err());
        assert!(perform(&root, Tool::CodexDesktop, Request::Create, || true).is_err());
        assert!(!root.exists());
        disk::ensure_private(&root).unwrap();
        let store = ConfigStore::new(root.clone(), Profile::Codex);
        store
            .commit(&store.snapshot().unwrap(), "one", Some("first"))
            .unwrap();
        let other_writer = disk::Lock::acquire(&root).unwrap();
        assert!(run(Request::Create).is_err());
        assert!(run(Request::List).is_ok());
        drop(other_writer);
        let Outcome::Created(Some(rows)) = run(Request::Create).unwrap() else {
            panic!()
        };
        let manual = rows
            .into_iter()
            .find(|entry| entry.reason == BackupReason::Manual)
            .unwrap();
        assert!(matches!(
            run(Request::Preview(manual.id)),
            Ok(Outcome::Review(Review::Inspect(_)))
        ));
        store
            .commit(&store.snapshot().unwrap(), "two", Some("second"))
            .unwrap();
        let review = || {
            let Outcome::Review(Review::Restore(plan)) = run(Request::Preview(manual.id)).unwrap()
            else {
                panic!()
            };
            plan
        };
        let other = base.path().join("other");
        assert!(perform(&other, tool, Request::Restore(review()), || true).is_err());
        assert!(!other.exists());
        assert!(perform(&root, Tool::Grok, Request::Restore(review()), || true).is_err());
        assert!(perform(&root, tool, Request::Restore(review()), || false).is_err());
        assert_eq!(store.snapshot().unwrap().main(), Some("two"));
        assert!(matches!(
            run(Request::Restore(review())),
            Ok(Outcome::Restored(Some(_)))
        ));
        let after = store.snapshot().unwrap();
        assert_eq!(after.main(), Some("one"));
        assert_eq!(after.auth(), Some("first"));
    }

    #[test]
    fn changing_login_generation_or_leaving_settings_revokes_confirmations_and_tasks() {
        let account = Arc::new(());
        let owner = Owner {
            stamp: Arc::downgrade(&account),
            generation: 1,
        };
        assert!(owner.current(&Arc::downgrade(&account), 1));
        assert!(!owner.current(&Arc::downgrade(&account), 2));
        assert!(!owner.current(&Arc::downgrade(&Arc::new(())), 1));
        drop(account);
        assert!(!owner.current(&owner.stamp, 1));
        let stop = Arc::new(AtomicBool::new(false));
        let mut panel = Panel {
            owner: Some(owner),
            flight: Some((Operation::Restore, stop.clone())),
            review: Some(Review::Create),
            ..Panel::default()
        };
        panel.leave();
        assert!(stop.load(Ordering::Acquire));
        assert!(panel.owner.is_none() && panel.review.is_none() && panel.flight.is_none());
    }
}
