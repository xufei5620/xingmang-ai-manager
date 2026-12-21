//! Invitation data and approvals live only for this visit. An online account
//! can inspect its own data, but only a practice wallet can move rebates.
use super::*;
use xingmang_account_core::AccountId;
use xingmang_account_service::invite::{Invites, Outcome, Page as InvitePage, Problem};

mod controller;
#[cfg(feature = "ui-tests")]
pub(super) mod probe;
#[cfg(test)]
mod tests;
mod view;

// Actions carry the login generation and view revision, never a share link,
// invite code or amount copied out of a previous account's rendered controls.
type Stamp = (u64, u64);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Action {
    Open,
    Back,
    Refresh,
    CopyCode(Stamp),
    CopyLink(Stamp),
    Transfer(Stamp),
    FillMax(Stamp),
    Cancel(Stamp),
    Confirm(Stamp),
}

impl Action {
    pub(super) fn keep_scroll(self) -> bool {
        matches!(
            self,
            Self::CopyCode(_) | Self::CopyLink(_) | Self::FillMax(_)
        )
    }
}

enum Draft {
    // A legacy rebate must keep the exact decimal supplied by this snapshot.
    Whole,
    Custom {
        field: Entity<InputState>,
        _changes: Subscription,
    },
}

#[derive(Default)]
pub(super) struct State {
    service: Option<Invites>,
    data: Option<InvitePage>,
    pending: Option<Arc<()>>,
    revision: u64,
    draft: Option<Draft>,
    message: Option<(bool, String)>,
    #[cfg(any(feature = "ui-tests", test))]
    copied: Option<String>,
}

impl State {
    fn stamp(&self, generation: u64) -> Stamp {
        (generation, self.revision)
    }

    fn advance(&mut self) {
        self.revision = self.revision.wrapping_add(1);
        self.message = None;
    }

    pub(super) fn nested(&self) -> bool {
        self.draft.is_some()
    }

    pub(super) fn dismiss(&mut self) -> bool {
        if self.draft.take().is_none() {
            return false;
        }
        self.advance();
        true
    }

    pub(super) fn exit(&mut self) {
        *self = Self {
            revision: self.revision.wrapping_add(1),
            ..Default::default()
        };
    }

    fn input(&self) -> Option<&Entity<InputState>> {
        match self.draft.as_ref()? {
            Draft::Custom { field, .. } => Some(field),
            Draft::Whole => None,
        }
    }

    pub(super) fn composing(&self, cx: &App) -> bool {
        self.input().is_some_and(|f| f.read(cx).is_composing())
    }

    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.input()
            .is_some_and(|f| f.read(cx).focus_handle(cx).is_focused(w))
    }

    fn amount(&self, page: &InvitePage, cx: &App) -> String {
        self.input().map_or_else(
            || page.available.clone(),
            |f| normalize_amount(&f.read(cx).value()),
        )
    }

    fn page(&self, owner: AccountId) -> Option<&InvitePage> {
        let service = self.service.as_ref()?;
        self.data.as_ref().filter(|page| {
            self.pending.is_none()
                && owner == page.account
                && service.account() == owner
                && service.current()
                && service.owns(page)
        })
    }

    fn practice(&self, online: bool) -> bool {
        !online && self.service.as_ref().is_some_and(Invites::practice)
    }

    fn copy_value(&self, owner: AccountId, generation: u64, action: Action) -> Option<&str> {
        if self.nested() {
            return None;
        }
        let page = self.page(owner)?;
        let code = page.code.as_deref()?.trim();
        if code.is_empty() {
            return None;
        }
        let stamp = self.stamp(generation);
        match action {
            Action::CopyCode(id) if id == stamp => Some(code),
            Action::CopyLink(id) if id == stamp => page.link.as_deref().filter(|s| !s.is_empty()),
            _ => None,
        }
    }

    fn begin(&mut self, owner: AccountId, w: &mut Window, cx: &mut Context<Desk>) {
        let Some(page) = self.page(owner).filter(|page| page.can_transfer()) else {
            return;
        };
        // Recreate the editor (including undo history) from the remaining
        // balance each time, even after a partial transfer or cancellation.
        let draft = if page.whole_only() {
            Draft::Whole
        } else {
            let field = cx.new(|c| {
                let mut input = InputState::new(w, c)
                    .placeholder("填写转入金额")
                    .validate(|s, _| s.len() <= 64 && !s.chars().any(char::is_control));
                input.set_value(page.available.clone(), w, c);
                input
            });
            let changes = cx.subscribe_in(&field, w, |desk, input, event, _, c| {
                let state = &mut desk.account.invite;
                if matches!(event, InputEvent::Change)
                    && state.input() == Some(input)
                    && !input.read(c).is_composing()
                {
                    state.advance();
                    c.notify();
                }
            });
            Draft::Custom {
                field,
                _changes: changes,
            }
        };
        self.advance();
        self.draft = Some(draft);
    }
}

// Adapt the handoff's IME conversion but preserve interior spaces and
// malformed punctuation. Never turn two pasted figures into a larger one.
fn normalize_amount(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(|ch| match ch {
            '０'..='９' => (b'0' + (ch as u32 - '０' as u32) as u8) as char,
            '．' | '。' => '.',
            '－' => '-',
            '＋' => '+',
            other => other,
        })
        .collect()
}
