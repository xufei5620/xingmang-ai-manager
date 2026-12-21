//! Pricing is a read-only billing tab. Loading it must not lock calls or
//! replace the current range, page or filters in the billing controller.
use super::*;
use xingmang_account_service::pricing::{PriceKind, PriceList, PriceRow};

mod controls;
mod format;
#[cfg(feature = "ui-tests")]
pub(super) mod probe;
mod view;

const PAGE_SIZE: usize = 20;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Action {
    Open,
    Retry,
    Groups,
    Group(Option<usize>),
    Clear,
    Page(usize),
}

#[derive(Default)]
enum Load {
    #[default]
    Idle,
    Pending(Arc<()>),
    Ready(PriceList),
    Failed,
}

#[derive(Default)]
pub(super) struct State {
    active: bool,
    load: Load,
    committed_query: SharedString,
    search: Option<Entity<InputState>>,
    _listener: Option<Subscription>,
    group: Option<String>,
    pub(super) groups_open: bool,
    group_focus: Option<FocusHandle>,
    page: usize,
    #[cfg(feature = "ui-tests")]
    reads: usize,
}

impl State {
    pub(super) fn active(&self) -> bool {
        self.active
    }

    pub(super) fn exit(&mut self) {
        // Discard a late completion, retain an already loaded table within
        // this login. Panel::reset_form replaces the entire state on rotation.
        self.active = false;
        if matches!(self.load, Load::Pending(_)) {
            self.load = Load::Idle;
        }
        self.groups_open = false;
    }

    pub(super) fn composing(&self, cx: &App) -> bool {
        self.active
            && self
                .search
                .as_ref()
                .is_some_and(|s| s.read(cx).is_composing())
    }

    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.active
            && self
                .search
                .as_ref()
                .is_some_and(|s| s.read(cx).focus_handle(cx).is_focused(w))
    }

    fn prepare_search(&mut self, w: &mut Window, cx: &mut Context<Desk>) {
        if self.search.is_some() {
            return;
        }
        let input = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("搜索模型或分组")
                .validate(|s, _| s.len() <= 512 && !s.chars().any(char::is_control))
        });
        self._listener = Some(cx.subscribe_in(&input, w, |desk, field, event, _, c| {
            let a = &mut desk.account;
            if a.page != Screen::Billing
                || !a.prices.active
                || a.prices.search.as_ref() != Some(field)
                || field.read(c).is_composing()
                || !matches!(event, InputEvent::Change)
            {
                return;
            }
            a.prices.committed_query = field.read(c).value();
            a.prices.page = 0;
            a.prices.groups_open = false;
            c.notify();
        }));
        self.search = Some(input);
    }

    fn data(&self) -> Option<&PriceList> {
        match &self.load {
            Load::Ready(data) if data.current() => Some(data),
            _ => None,
        }
    }

    fn query(&self, cx: &App) -> SharedString {
        // The editor exposes the uncommitted marked text in value(). Keep
        // the previous result set while the user is choosing IME candidates.
        self.search
            .as_ref()
            .map(|s| s.read(cx))
            .filter(|input| !input.is_composing())
            .map(|input| input.value())
            .unwrap_or_else(|| self.committed_query.clone())
    }

    fn filtered<'a>(&self, data: &'a PriceList, cx: &App) -> Vec<&'a PriceRow> {
        matching(data.rows(), self.group.as_deref(), &self.query(cx))
    }

    fn filter(&mut self, action: Action, w: &mut Window, cx: &mut Context<Desk>) {
        // Escape must still dismiss a picker whose quote expired while open.
        if action == Action::Groups && self.groups_open {
            self.groups_open = false;
            return;
        }
        let Some(data) = self.data() else { return };
        match action {
            Action::Groups if data.groups().len() > 1 => {
                self.groups_open = true;
                let focus = self.group_focus.get_or_insert_with(|| cx.focus_handle());
                w.focus(focus, cx);
                return;
            }
            Action::Group(index) if self.groups_open => {
                self.group = if let Some(index) = index {
                    let Some(name) = data.groups().get(index) else {
                        return;
                    };
                    Some(name.clone())
                } else {
                    None
                };
            }
            Action::Clear => {
                self.group = None;
                self.committed_query = SharedString::default();
                if let Some(field) = &self.search {
                    field.update(cx, |input, c| input.set_value("", w, c));
                }
            }
            Action::Page(page) if !self.groups_open => {
                if page.abs_diff(self.page) == 1
                    && page < self.filtered(data, cx).len().div_ceil(PAGE_SIZE)
                {
                    self.page = page;
                }
                return;
            }
            _ => return,
        }
        self.page = 0;
        self.groups_open = false;
    }
}

fn matching<'a>(rows: &'a [PriceRow], group: Option<&str>, text: &str) -> Vec<&'a PriceRow> {
    let needle = text.trim().to_lowercase();
    rows.iter()
        .filter(|row| group.is_none_or(|g| row.group == g))
        .filter(|row| {
            needle.is_empty()
                || row.model.to_lowercase().contains(&needle)
                || row.group.to_lowercase().contains(&needle)
        })
        .collect()
}

impl Desk {
    pub(super) fn prices_action(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        if a.realm != Realm::Xingmang
            || a.page != Screen::Billing
            || !a.billing.can_open_panel()
            || matches!(a.prices.load, Load::Pending(_))
        {
            return Ok(());
        }
        if a.profile().is_none() {
            self.prices_session_lost(w, cx);
            return Ok(());
        }
        let retry = match action {
            Action::Open if !a.prices.active => false,
            Action::Retry if a.prices.active && a.prices.data().is_none() => true,
            _ => {
                if a.prices.active {
                    a.prices.filter(action, w, cx);
                }
                return Ok(());
            }
        };
        let service = a.session.as_ref().ok_or(Failure::SessionLost)?.pricing()?;
        a.tasks.exit();
        a.prices.active = true;
        if !retry
            && (matches!(a.prices.load, Load::Failed)
                || a.prices.data().is_some_and(|list| service.accepts(list)))
        {
            return Ok(());
        }
        let generation = a.generation;
        let ticket = Arc::new(());
        a.prices.load = Load::Pending(ticket.clone());
        a.prices.page = 0;
        a.prices.groups_open = false;
        #[cfg(feature = "ui-tests")]
        {
            a.prices.reads += 1;
        }
        let read = move || {
            if retry {
                service.retry()
            } else {
                service.read()
            }
        };
        if a.online {
            cx.spawn_in(w, async move |this, cx| {
                let result = cx.background_executor().spawn(async move { read() }).await;
                let _ = this.update_in(cx, |s, w, c| {
                    s.finish_prices(ticket, generation, result, w, c)
                });
            })
            .detach();
        } else {
            self.finish_prices(ticket, generation, read(), w, cx);
        }
        Ok(())
    }

    fn finish_prices(
        &mut self,
        ticket: Arc<()>,
        generation: u64,
        result: Result<Option<PriceList>, Failure>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let a = &mut self.account;
        if self.nav.page() != Page::Account
            || a.page != Screen::Billing
            || a.realm != Realm::Xingmang
            || !a.prices.active
            || a.generation != generation
            || !matches!(&a.prices.load, Load::Pending(active) if Arc::ptr_eq(active, &ticket))
        {
            return;
        }
        a.prices.load = Load::Failed;
        if matches!(result, Err(Failure::SessionLost)) || a.profile().is_none() {
            self.prices_session_lost(w, cx);
        } else if let Ok(Some(list)) = result
            && !list.rows().is_empty()
            && a.session
                .as_ref()
                .and_then(|s| s.pricing().ok())
                .is_some_and(|p| p.accepts(&list))
        {
            if a.prices
                .group
                .as_ref()
                .is_some_and(|g| !list.groups().contains(g))
            {
                a.prices.group = None;
            }
            a.prices.prepare_search(w, cx);
            a.prices.load = Load::Ready(list);
        }
        cx.notify();
    }

    fn prices_session_lost(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let a = &mut self.account;
        a.session = None;
        a.flow.sign_out();
        a.reset_form(Screen::Login, w, cx);
        a.notice = Some(Failure::SessionLost.message());
        self.sync_after_account_switch(w, cx);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaving_drops_a_pending_read_but_retains_a_retryable_error() {
        let mut state = State {
            active: true,
            groups_open: true,
            load: Load::Pending(Arc::new(())),
            ..Default::default()
        };
        state.exit();
        assert!(!state.active() && !state.groups_open && matches!(state.load, Load::Idle));
        state.load = Load::Failed;
        state.exit();
        assert!(matches!(state.load, Load::Failed));
    }

    #[test]
    fn search_matches_model_or_group_and_intersects_exact_group() {
        let rows = [
            PriceRow {
                model: "星图-Pro".into(),
                group: "GPT".into(),
                ratio: 1.0,
                kind: PriceKind::Tiered,
            },
            PriceRow {
                model: "星图-Pro".into(),
                group: "GPT高级".into(),
                ratio: 1.5,
                kind: PriceKind::Tiered,
            },
            PriceRow {
                model: "其他".into(),
                group: "测试".into(),
                ratio: 1.0,
                kind: PriceKind::Tiered,
            },
        ];
        assert_eq!(matching(&rows, None, "  ").len(), 3);
        assert_eq!(matching(&rows, None, " 星图-pRO ").len(), 2);
        assert_eq!(matching(&rows, None, "gpt").len(), 2);
        assert_eq!(matching(&rows, Some("GPT"), "星图").len(), 1);
        assert!(matching(&rows, Some("测试"), "Pro").is_empty());
    }
}
