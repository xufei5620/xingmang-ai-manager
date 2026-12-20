use super::*;

pub(super) fn editor(
    masked: bool,
    max: usize,
    initial: &str,
    placeholder: &'static str,
    w: &mut Window,
    cx: &mut Context<Desk>,
) -> Entity<InputState> {
    cx.new(|c| {
        let mut state = InputState::new(w, c)
            .placeholder(placeholder)
            .masked(masked)
            .validate(move |s, _| s.len() <= max && !s.chars().any(char::is_control));
        if !initial.is_empty() {
            state.set_value(initial.to_owned(), w, c);
        }
        state
    })
}

impl State {
    pub(in crate::desk::account) fn composing(&self, cx: &App) -> bool {
        self.active_controls()
            .any(|input| input.read(cx).is_composing())
    }

    pub(in crate::desk::account) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.active_controls()
            .any(|input| input.read(cx).focus_handle(cx).is_focused(w))
    }

    // A close request can hide an editor mid-composition. Its draft survives
    // cancellation, but its IME state must not block the confirmation buttons.
    fn active_controls(&self) -> impl Iterator<Item = &Entity<InputState>> {
        self.controls()
            .filter(|input| self.trigger(input).is_some())
            .chain(self.display.iter())
    }

    fn controls(&self) -> impl Iterator<Item = &Entity<InputState>> {
        [
            &self.email,
            &self.token,
            &self.password,
            &self.confirm,
            &self.factor,
        ]
        .into_iter()
    }

    fn trigger(&self, input: &Entity<InputState>) -> Option<Action> {
        match self.stage {
            Stage::Email if input == &self.email => Some(Action::Send),
            Stage::Code if input == &self.token => Some(Action::Reset),
            Stage::Password if input == &self.password || input == &self.confirm => {
                Some(Action::Choose)
            }
            Stage::Factor if input == &self.factor => Some(Action::Verify),
            _ => None,
        }
    }

    pub(super) fn subscribe(&mut self, w: &mut Window, cx: &mut Context<Desk>) {
        self.listeners = self
            .controls()
            .map(|input| {
                cx.subscribe_in(input, w, |desk, input, event, w, c| {
                    let a = &desk.account;
                    if a.page != Screen::Recovery
                        || a.busy
                        || a.ask
                        || !a.editable()
                        || desk.nav.page() != Page::Account
                        || desk.command.active.is_some()
                        || desk.drawer
                        || input.read(c).is_composing()
                    {
                        return;
                    }
                    let Some(action) = a.recovery.trigger(input) else {
                        return;
                    };
                    match event {
                        InputEvent::PressEnter { .. } => {
                            desk.account_do(Do::Recovery(action), w, c)
                        }
                        InputEvent::Change => {
                            desk.account.notice = None;
                            c.notify();
                        }
                        _ => {}
                    }
                })
            })
            .collect();
    }

    /// Dropping the old editor discards both text and its undo history.
    pub(super) fn discard_edits(&mut self, w: &mut Window, cx: &mut Context<Desk>) {
        self.display = None;
        match self.stage {
            Stage::Email => self.email = editor(false, 1024, "", "注册时绑定的邮箱", w, cx),
            Stage::Code => self.token = editor(true, 8192, "", "邮件里的重置码或完整链接", w, cx),
            Stage::Password => {
                self.password = editor(true, 256, "", "新密码，8 至 20 位", w, cx);
                self.confirm = editor(true, 256, "", "再次输入新密码", w, cx);
            }
            Stage::Factor => {
                self.factor = editor(
                    true,
                    2048,
                    "",
                    if self.backup {
                        "备用码"
                    } else {
                        "6 位数字"
                    },
                    w,
                    cx,
                )
            }
            _ => return,
        }
        self.subscribe(w, cx);
    }

    /// A sensitive clipboard needs conditional expiry and an error receipt.
    /// Ordinary clipboard writes provide neither. Until a host offers those,
    /// explicitly requesting copy selects the read-only text for manual copy.
    pub(super) fn show(
        &mut self,
        select: bool,
        w: &mut Window,
        cx: &mut Context<Desk>,
    ) -> Result<(), Failure> {
        if !select && self.display.is_some() {
            self.display = None;
            return Ok(());
        }
        let pass = self.temp.as_ref().ok_or(Failure::Stale)?.reveal();
        if pass.is_empty() {
            return Err(Failure::Stale);
        }
        let input = self.display.get_or_insert_with(|| {
            cx.new(|c| {
                let mut field = InputState::new(w, c);
                field.set_value(pass.to_owned(), w, c);
                field.validate(|_, _| false)
            })
        });
        if select {
            input.update(cx, |field, c| {
                field.focus(w, c);
                field.select_all(w, c);
            });
        }
        Ok(())
    }
}

impl Desk {
    pub(in crate::desk) fn focus_recovery_input(&self, w: &mut Window, cx: &mut Context<Self>) {
        let a = &self.account;
        if a.page != Screen::Recovery
            || a.busy
            || a.ask
            || !a.editable()
            || self.nav.page() != Page::Account
        {
            return;
        }
        let state = &a.recovery;
        let input = match state.stage {
            Stage::Email => &state.email,
            Stage::Code => &state.token,
            Stage::Password => &state.password,
            Stage::Factor => &state.factor,
            _ => return,
        };
        input.update(cx, |input, c| input.focus(w, c));
    }
}
