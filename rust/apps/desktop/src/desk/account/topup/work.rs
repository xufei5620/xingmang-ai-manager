//! Read-only jobs. No order creation, redemption, or navigation runs from
//! an asynchronous response, a timer, or a window activation.
use super::*;

#[derive(PartialEq, Eq)]
pub(super) enum Step {
    Info,
    Quote(Selection),
    Review,
}

pub(super) struct Pending {
    pub step: Step,
    ticket: Arc<()>,
}

pub(super) enum Job {
    Info { force: bool },
    Quote(Info, Selection),
    Review(Box<(Selection, Choice, Option<Quote>)>),
}

enum Ready {
    Info(Info),
    Quote(Quote),
    Review(Box<Approval>),
}

impl Job {
    fn step(&self) -> Step {
        match self {
            Self::Info { .. } => Step::Info,
            Self::Quote(_, selection) => Step::Quote(selection.clone()),
            Self::Review(_) => Step::Review,
        }
    }

    fn perform(self, service: &Topup) -> Result<Ready, Problem> {
        match self {
            Self::Info { force } => {
                let info = if force {
                    service.refresh()?
                } else {
                    service.info()?
                };
                Ok(Ready::Info(info))
            }
            Self::Quote(info, key) => service
                .quote(&info, &key.method, key.amount)
                .map(Ready::Quote),
            Self::Review(input) => {
                let (selection, choice, shown) = *input;
                let review = service.review(choice, shown.as_ref())?;
                Ok(Ready::Review(Box::new(Approval { selection, review })))
            }
        }
    }
}

impl State {
    fn next_quote(&self, cx: &App) -> Option<Job> {
        if self.pending.is_some() || self.debounce.is_some() || self.nested() || self.composing(cx)
        {
            return None;
        }
        let info = self.info.as_ref()?;
        let method = self.current_method()?;
        let selected = self.selection(cx);
        // One in flight. The user's chosen amount has priority over the first
        // sixteen presets; invalid tiers never trigger a quote.
        selected
            .into_iter()
            .chain(
                info.presets()
                    .iter()
                    .take(PRESET_LIMIT)
                    .filter_map(|&amount| {
                        info.amount(&method.id, Some(amount), "")
                            .ok()
                            .map(|amount| Selection {
                                method: method.id.clone(),
                                amount,
                            })
                    }),
            )
            .find(|s| self.estimate(s).is_none())
            .map(|s| Job::Quote(info.clone(), s))
    }

    fn accept_review(&mut self, approval: Box<Approval>, w: &mut Window, cx: &mut Context<Desk>) {
        let key = &approval.selection;
        let quote = approval.review.quote();
        if self.selection(cx).as_ref() != Some(key)
            || quote.method() != key.method
            || quote.offer().amount != key.amount
        {
            self.cancel();
            return;
        }
        // Retire *all* estimates from the previous promotion before showing
        // the reviewed offer. A withdrawn gift must not survive cancellation.
        self.apply_info(approval.review.info().clone(), w, cx);
        if self.method.as_ref() != Some(&key.method) {
            self.cancel();
            return;
        }
        if self.selection(cx).as_ref() != Some(key) {
            self.set_amount(key.amount, w, cx);
        }
        if self.selection(cx).as_ref() != Some(key) {
            self.cancel();
            self.message = Some((false, "金额或渠道已变更，请重新核对。".into()));
            return;
        }
        self.quotes.push((key.clone(), Some(quote.clone())));
        self.mode = Mode::Review(approval);
    }
}

impl Desk {
    pub(super) fn topup_reload(&mut self, force: bool, w: &mut Window, cx: &mut Context<Self>) {
        if !self.topup_visible() || self.account.topup.loading() {
            return;
        }
        let state = &mut self.account.topup;
        state.cancel();
        state.info = None;
        state.quotes.clear();
        state.read_at = None;
        #[cfg(feature = "ui-tests")]
        {
            state.reads += 1;
        }
        self.run_topup_read(Job::Info { force }, w, cx);
    }

    pub(super) fn next_topup_quote(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.topup_visible()
            && let Some(job) = self.account.topup.next_quote(cx)
        {
            self.run_topup_read(job, w, cx);
        }
    }

    pub(super) fn run_topup_read(&mut self, job: Job, w: &mut Window, cx: &mut Context<Self>) {
        let state = &mut self.account.topup;
        let Some(service) = state.service.clone() else {
            return;
        };
        let generation = self.account.generation;
        let ticket = Arc::new(());
        state.pending = Some(Pending {
            ticket: ticket.clone(),
            step: job.step(),
        });
        cx.notify();
        if self.account.online {
            cx.spawn_in(w, async move |this, cx| {
                let reply = cx
                    .background_executor()
                    .spawn(async move { job.perform(&service) })
                    .await;
                let _ = this.update_in(cx, |desk, w, c| {
                    desk.finish_topup_read(ticket, generation, reply, w, c)
                });
            })
            .detach();
        } else {
            self.finish_topup_read(ticket, generation, job.perform(&service), w, cx);
        }
    }

    #[cfg(feature = "ui-tests")]
    pub(super) fn probe_obsolete_topup_read(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let generation = self.account.generation;
        let ticket = Arc::new(());
        self.account.topup.pending = Some(Pending {
            ticket: ticket.clone(),
            step: Step::Review,
        });
        let error = Problem::Service(Failure::SessionLost);
        self.finish_topup_read(Arc::new(()), generation, Err(error), w, cx);
        self.finish_topup_read(
            ticket.clone(),
            generation.wrapping_sub(1),
            Err(error),
            w,
            cx,
        );
        self.account.topup.cancel();
        self.finish_topup_read(ticket, generation, Err(error), w, cx);
    }

    fn finish_topup_read(
        &mut self,
        ticket: Arc<()>,
        generation: u64,
        reply: Result<Ready, Problem>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.topup_visible()
            || self.account.generation != generation
            || !self
                .account
                .topup
                .pending
                .as_ref()
                .is_some_and(|p| Arc::ptr_eq(&p.ticket, &ticket))
        {
            return;
        }
        let state = &mut self.account.topup;
        let Some(pending) = state.pending.take() else {
            return;
        };
        if reply
            .as_ref()
            .is_err_and(|p| p.failure() == Some(Failure::SessionLost))
            || !state.service.as_ref().is_some_and(Topup::current)
        {
            self.topup_expired(w, cx);
            return;
        }
        match (pending.step, reply) {
            (Step::Info, Ok(Ready::Info(info))) => state.apply_info(info, w, cx),
            (Step::Review, Ok(Ready::Review(approval))) => state.accept_review(approval, w, cx),
            (
                _,
                Err(
                    problem
                    @ (Problem::Hidden | Problem::Method | Problem::Service(Failure::Stale)),
                ),
            ) => {
                // A channel or promotion was revoked during the preview.
                // Retire its snapshot instead of showing even a partial offer.
                self.topup_problem(problem, w, cx);
            }
            (Step::Quote(key), result) => {
                let quote = match result {
                    Ok(Ready::Quote(q))
                        if q.method() == key.method && q.offer().amount == key.amount =>
                    {
                        Some(q)
                    }
                    _ => None,
                };
                state.quotes.push((key, quote));
            }
            (_, Err(error)) => self.topup_problem(error, w, cx),
            _ => return,
        }
        self.next_topup_quote(w, cx);
        cx.notify();
    }
}
