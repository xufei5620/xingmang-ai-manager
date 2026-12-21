//! The account service owns lookup, validation and mutation. The desk only
//! keeps the current screen, its draft and (after a click) one display permit.
use super::*;
use xingmang_account_service::keys::{
    Changes, EnableResult, Expiry, Key, KeyManager, Limit, NewKey, Page as KeyPage, Problem, Query,
    Replacement, ReplacementState, Revealed, RevokeResult, RevokeReview, ToolLimit,
};

mod editor;
mod work;
pub(super) use editor::{Cap, Editor, Term};
use work::Job as KeyJob;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Action {
    Open,
    Back,
    Refresh,
    Search,
    Clear,
    Page(usize),
    Size(usize),
    Show(u64),
    Select(u64),
    New,
    Edit(u64),
    Groups,
    Group(usize),
    Cap(Cap),
    Term(Term),
    Save,
    Limits,
    Limit(usize),
    Enable(u64),
    Confirm,
    Revoke(u64),
    ConfirmRevoke,
    Replace(usize),
    ConfirmReplacement,
    Configure(usize),
}

impl Action {
    pub(super) fn keep_scroll(self) -> bool {
        matches!(
            self,
            Self::Show(_) | Self::Select(_) | Self::Group(_) | Self::Cap(_) | Self::Term(_)
        )
    }
}

#[derive(Default)]
pub(super) enum Mode {
    #[default]
    List,
    Editor(Box<Editor>),
    Tools(Vec<Arc<ToolLimit>>),
    Enable(Box<Key>),
    Revoke(Option<Box<RevokeReview>>),
    Expired(Box<Replacement>),
}

pub(super) struct Shown {
    pub value: Revealed,
    pub input: Entity<InputState>,
}

#[derive(Default)]
pub(super) struct State {
    manager: Option<Arc<KeyManager>>,
    owner: Option<xingmang_account_core::AccountId>,
    pending: Option<Arc<()>>,
    pub mode: Mode,
    pub query: Query,
    pub page: Option<KeyPage>,
    pub search: Option<Entity<InputState>>,
    _listen: Option<Subscription>,
    pub shown: Option<Shown>,
    pub replacements: Vec<Replacement>,
    pub replacement_error: Option<Problem>,
}

impl Drop for State {
    fn drop(&mut self) {
        self.hide();
    }
}

impl State {
    pub(super) fn exit(&mut self) {
        *self = Self::default();
    }
    fn hide(&mut self) {
        self.shown = None;
        if let Some(manager) = &self.manager {
            manager.hide();
        }
    }
    pub(super) fn loading(&self) -> bool {
        self.pending.is_some()
    }
    fn inputs(&self) -> impl Iterator<Item = &Entity<InputState>> {
        let editor = match &self.mode {
            Mode::Editor(form) => Some(form),
            _ => None,
        };
        self.search
            .iter()
            .chain(self.shown.iter().map(|s| &s.input))
            .chain(
                editor
                    .into_iter()
                    .flat_map(|f| [&f.name, &f.amount, &f.date]),
            )
    }
    pub(super) fn composing(&self, cx: &App) -> bool {
        self.inputs().any(|input| input.read(cx).is_composing())
    }
    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.inputs()
            .any(|input| input.read(cx).focus_handle(cx).is_focused(w))
    }
    fn open(&mut self, manager: KeyManager, w: &mut Window, cx: &mut Context<Desk>) {
        self.exit();
        self.manager = Some(Arc::new(manager));
        let search = editor::input("搜索名称或分组", "", 256, w, cx);
        self._listen = Some(cx.subscribe_in(&search, w, |desk, field, event, w, cx| {
            let a = &mut desk.account;
            if a.page != Screen::Keys
                || a.keys.search.as_ref() != Some(field)
                || !matches!(a.keys.mode, Mode::List)
                || field.read(cx).is_composing()
                || a.busy
                || a.keys.loading()
            {
                return;
            }
            match event {
                InputEvent::PressEnter { .. } => desk.account_do(Do::Keys(Action::Search), w, cx),
                InputEvent::Change => {
                    a.keys.hide();
                    cx.notify();
                }
                _ => {}
            }
        }));
        self.search = Some(search);
    }

    fn row(&self, id: u64) -> Option<&Key> {
        self.page.as_ref()?.keys.iter().find(|key| key.id() == id)
    }

    // Ignore stale control events, including events from behind a confirmation.
    fn command(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Desk>,
    ) -> Result<Option<KeyJob>, Problem> {
        use self::Action::*;
        if self.loading() {
            return Ok(None);
        }
        let job = match (&mut self.mode, action) {
            (Mode::List, Select(id)) => {
                if let Some(shown) = &self.shown
                    && shown.value.id() == id
                    && shown.value.expose().is_some()
                {
                    shown.input.update(cx, |input, c| {
                        input.focus(w, c);
                        input.select_all(w, c);
                    });
                }
                return Ok(None);
            }
            (Mode::List, Show(id)) => {
                let hide = self.shown.as_ref().is_some_and(|s| s.value.id() == id);
                self.hide();
                if hide {
                    return Ok(None);
                }
                KeyJob::Show(self.row(id).ok_or(Problem::Unavailable)?.clone())
            }
            (Mode::List, Refresh) => KeyJob::List(self.query.clone()),
            (Mode::List, Clear | Search) => {
                let input = self.search.as_ref().ok_or(Problem::InvalidQuery)?;
                if action == Clear {
                    input.update(cx, |f, c| f.set_value("", w, c));
                }
                KeyJob::List(self.query.clone().search(&input.read(cx).value()))
            }
            (Mode::List, Page(page))
                if self.page.as_ref().is_some_and(|result| {
                    page > 0
                        && page.abs_diff(result.page) == 1
                        && page <= result.total.div_ceil(result.page_size)
                }) =>
            {
                KeyJob::List(self.query.clone().page(page))
            }
            (Mode::List, Size(size)) if matches!(size, 5 | 20 | 50) => KeyJob::List(Query {
                page_size: size,
                ..self.query.clone().page(1)
            }),
            (Mode::List, New | Edit(_)) if self.page.is_some() => {
                let key = match action {
                    Edit(id) => Some(self.row(id).ok_or(Problem::Unavailable)?.clone()),
                    _ => None,
                };
                self.mode = Mode::Editor(Box::new(Editor::new(key, None, w, cx)));
                KeyJob::Groups
            }
            (Mode::List, Revoke(id)) if self.replacement_error.is_none() => {
                KeyJob::Review(self.row(id).ok_or(Problem::Unavailable)?.clone())
            }
            // The service consumes this review once. Discard even a failed write's
            // review. A second attempt requires a new read and explicit approval.
            (Mode::Revoke(review), ConfirmRevoke) => {
                KeyJob::Revoke(review.take().ok_or(Problem::Unavailable)?)
            }
            (Mode::List, Replace(index)) if self.replacement_error.is_none() => {
                let Some(item) = self.replacements.get(index) else {
                    return Ok(None);
                };
                match item.state() {
                    ReplacementState::Expired => {
                        self.mode = Mode::Expired(Box::new(item.clone()));
                        self.hide();
                        return Ok(None);
                    }
                    ReplacementState::Configure => return Ok(None),
                    ReplacementState::Retry | ReplacementState::Unconfirmed => {
                        KeyJob::Retry(Box::new(item.clone()), false)
                    }
                }
            }
            (Mode::Expired(item), ConfirmReplacement) => KeyJob::Retry(item.clone(), true),
            (Mode::List, Enable(id)) => {
                let Some(key) = self.row(id).filter(|key| key.can_enable()) else {
                    return Ok(None);
                };
                self.mode = Mode::Enable(Box::new(key.clone()));
                self.hide();
                return Ok(None);
            }
            (Mode::Enable(key), Confirm) => KeyJob::Enable((**key).clone()),
            (Mode::List, Limits) | (Mode::Tools(_), Refresh) => {
                self.mode = Mode::Tools(Vec::new());
                KeyJob::Limits
            }
            (Mode::Tools(rows), Limit(index)) => {
                let tool = rows
                    .get(index)
                    .filter(|t| t.key().is_some())
                    .ok_or(Problem::NoToolKey)?;
                self.mode = Mode::Editor(Box::new(Editor::new(None, Some(tool.clone()), w, cx)));
                return Ok(None);
            }
            (Mode::Editor(form), Groups) if form.tool.is_none() => {
                form.groups.clear();
                KeyJob::Groups
            }
            (Mode::Editor(form), Group(i)) if form.groups.get(i).is_some() => {
                form.group.clone_from(&form.groups[i]);
                return Ok(None);
            }
            (Mode::Editor(form), Cap(cap)) if cap != editor::Cap::Keep || form.key.is_some() => {
                form.cap = cap;
                if cap == editor::Cap::Amount {
                    form.amount.update(cx, |i, c| i.focus(w, c));
                }
                return Ok(None);
            }
            (Mode::Editor(form), Term(term))
                if form.tool.is_none() && (term != editor::Term::Keep || form.key.is_some()) =>
            {
                form.term = term;
                if term == editor::Term::Custom {
                    form.date.update(cx, |i, c| i.focus(w, c));
                }
                return Ok(None);
            }
            (Mode::Editor(form), Save) => form.save(cx)?,
            _ => return Ok(None),
        };
        Ok(Some(job))
    }
}

impl Desk {
    pub(super) fn keys_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        let Some(owner) = a.profile().map(|p| p.account) else {
            self.keys_expired(w, cx);
            return Ok(());
        };
        if a.page == Screen::Keys && a.keys.owner != Some(owner) {
            a.keys.exit();
            a.page = Screen::Profile;
            return Err(Failure::Stale);
        }
        let state = &mut a.keys;
        let job = match action {
            Action::Configure(index)
                if a.page == Screen::Keys
                    && !state.loading()
                    && state.replacement_error.is_none()
                    && matches!(state.mode, Mode::List) =>
            {
                if let Some(item) = state.replacements.get(index)
                    && item.state() == ReplacementState::Configure
                {
                    let tool = item.tool();
                    self.run(Target::Manage(tool), w, cx);
                }
                return Ok(());
            }
            Action::Open if a.page == Screen::Profile => {
                let Some(manager) = a.session.as_ref().and_then(|s| s.keys().ok()) else {
                    self.keys_expired(w, cx);
                    return Ok(());
                };
                state.open(manager, w, cx);
                state.owner = Some(owner);
                a.page = Screen::Keys;
                KeyJob::List(Query::default())
            }
            Action::Back if a.page == Screen::Keys => {
                state.pending = None;
                if state.shown.is_some() {
                    state.hide();
                    return Ok(());
                }
                match std::mem::take(&mut state.mode) {
                    Mode::List => {
                        state.exit();
                        a.page = Screen::Profile;
                        return Ok(());
                    }
                    Mode::Editor(form) if form.tool.is_some() => {
                        state.mode = Mode::Tools(Vec::new());
                        KeyJob::Limits
                    }
                    _ => return Ok(()),
                }
            }
            _ if a.page == Screen::Keys => match state.command(action, w, cx) {
                Ok(Some(job)) => job,
                Ok(None) => return Ok(()),
                Err(error) => {
                    a.notice = Some(error.message());
                    return Ok(());
                }
            },
            _ => return Ok(()),
        };
        self.run_keys(job, w, cx);
        Ok(())
    }

    fn keys_expired(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let a = &mut self.account;
        a.busy = false;
        a.session = None;
        a.flow.sign_out();
        a.reset_form(Screen::Login, w, cx);
        a.notice = Some(Failure::SessionLost.message());
        self.sync_after_account_switch(w, cx);
        cx.notify();
    }
}
