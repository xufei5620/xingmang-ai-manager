use super::{SessionCleanup, SwitchAction, SwitchFlow};
use crate::{Failure, LoginFlow, Ticket};

impl SwitchFlow {
    /// Prefer commit_with for local writes. This variant acknowledges a result
    /// from a host that already keeps its write and response under one guard.
    pub fn commit(
        &mut self,
        flow: &mut LoginFlow,
        ticket: Ticket,
        result: Result<(), Failure>,
    ) -> Result<SwitchAction, Failure> {
        self.commit_with(flow, ticket, |_| result)
    }

    /// Validate the source before any write. Save the local change and
    /// promote the candidate under the same exclusive borrow. The host must
    /// return Err for a failed read of the prior session or a no-op removal.
    /// An uncertain write must be reconciled before reporting its outcome.
    pub fn commit_with(
        &mut self,
        flow: &mut LoginFlow,
        ticket: Ticket,
        write: impl FnOnce(SwitchAction) -> Result<(), Failure>,
    ) -> Result<SwitchAction, Failure> {
        let pending = self.current(ticket)?;
        if !matches!(
            pending.step,
            SwitchAction::Persist(..) | SwitchAction::Remove(..) | SwitchAction::SignOut(..)
        ) {
            return Err(Failure::Stale);
        }
        let mut pending = self.pending.take().ok_or(Failure::Stale)?;
        if flow.revision != pending.revision || flow.active() != Some(pending.source) {
            self.discard(pending);
            return Err(Failure::Stale);
        }
        if let Err(error) = write(pending.step) {
            self.discard(pending);
            return Err(error);
        }
        let (target, result, cleanup) = match pending.step {
            SwitchAction::Persist(_, account) => {
                let replaced =
                    pending.fresh.is_some() && flow.visible_accounts().any(|id| id == account);
                (
                    account,
                    SwitchAction::Switched {
                        account,
                        remember: pending.remember,
                    },
                    replaced.then_some(SessionCleanup::Replaced(ticket, account)),
                )
            }
            SwitchAction::Remove(_, account) => {
                pending.candidate.forget_saved(account);
                (
                    account,
                    SwitchAction::Removed(account),
                    Some(SessionCleanup::Removed(ticket, account)),
                )
            }
            SwitchAction::SignOut(_, account) => {
                pending.candidate.sign_out();
                pending.candidate.forget_saved(account);
                (
                    account,
                    SwitchAction::SignedOut(account),
                    Some(SessionCleanup::SignedOut(ticket, account)),
                )
            }
            _ => unreachable!("only a local write can reach commit"),
        };
        *flow = pending.candidate;
        if self.expired == Some(target) {
            self.expired = None;
        }
        if let Some(instruction) = cleanup {
            self.cleanup.push_back(instruction);
        }
        Ok(result)
    }
}
