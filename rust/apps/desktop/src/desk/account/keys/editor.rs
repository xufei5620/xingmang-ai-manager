use super::*;
use jiff::Timestamp;
use xingmang_account_service::keys::limit_name_edit;
use xingmang_billing_core::calendar::Calendar;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Cap {
    Keep,
    Amount,
    Unlimited,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Term {
    Keep,
    Never,
    Days30,
    Days90,
    Custom,
}

pub(in crate::desk::account) struct Editor {
    pub key: Option<Key>,
    pub tool: Option<Arc<ToolLimit>>,
    pub name: Entity<InputState>,
    pub amount: Entity<InputState>,
    pub date: Entity<InputState>,
    pub groups: Vec<String>,
    pub group: String,
    pub cap: Cap,
    pub term: Term,
    _listen: Subscription,
}

pub(super) fn input(
    placeholder: &'static str,
    initial: &str,
    limit: usize,
    w: &mut Window,
    cx: &mut Context<Desk>,
) -> Entity<InputState> {
    cx.new(|c| {
        let mut field = InputState::new(w, c)
            .placeholder(placeholder)
            .validate(move |s, _| s.len() <= limit && !s.chars().any(char::is_control));
        field.set_value(initial.to_owned(), w, c);
        field
    })
}

fn custom_expiry(text: &str, calendar: &Calendar) -> Result<Expiry, Problem> {
    let stamp = calendar
        .local_seconds(&text.trim().replace(' ', "T"), true)
        .filter(|&stamp| stamp > calendar.now())
        .ok_or(Problem::Date)?;
    Ok(Expiry::At(stamp as u64))
}

impl Editor {
    pub(super) fn new(
        key: Option<Key>,
        tool: Option<Arc<ToolLimit>>,
        w: &mut Window,
        cx: &mut Context<Desk>,
    ) -> Self {
        let initial = key.as_ref().map_or("", |row| row.name.as_str());
        let name = input("用途或项目名称", initial, 8 * 1024, w, cx);
        let mut previous = initial.to_owned();
        let listen = cx.subscribe_in(&name, w, move |desk, field, event, w, cx| {
            let a = &mut desk.account;
            if !matches!(event, InputEvent::Change)
                || a.page != Screen::Keys
                || a.busy
                || !matches!(&a.keys.mode, Mode::Editor(form) if form.name == *field)
                || field.read(cx).is_composing()
            {
                return;
            }
            let next = field.read(cx).value();
            if let Some(edit) = limit_name_edit(a.realm, &previous, &next) {
                previous.clone_from(&edit.value);
                field.update(cx, |f, c| {
                    f.set_value(edit.value, w, c);
                    f.set_selected_range(edit.caret..edit.caret, c);
                });
            } else {
                previous = next.to_string();
            }
            cx.notify();
        });
        let create = key.is_none() && tool.is_none();
        let amount = input(
            "输入剩余额度（美元）",
            if create { "10" } else { "" },
            64,
            w,
            cx,
        );
        let date = input("YYYY-MM-DD HH:MM", "", 16, w, cx);
        let group = key
            .as_ref()
            .map(|row| row.group.clone())
            .unwrap_or_default();
        let cap = if key.is_some() {
            Cap::Keep
        } else {
            Cap::Amount
        };
        let term = if key.is_some() {
            Term::Keep
        } else {
            Term::Never
        };
        Self {
            key,
            tool,
            name,
            amount,
            date,
            groups: Vec::new(),
            group,
            cap,
            term,
            _listen: listen,
        }
    }

    pub(in crate::desk::account) fn available(&self) -> bool {
        self.tool.is_some() || self.groups.contains(&self.group)
    }

    pub(super) fn apply_groups(&mut self, groups: Vec<String>) {
        // A selected group which disappears must never be silently replaced.
        if self.group.is_empty()
            && self.key.is_none()
            && let Some(first) = groups.first()
        {
            self.group.clone_from(first);
        }
        self.groups = groups;
    }

    pub(super) fn save(&self, cx: &App) -> Result<KeyJob, Problem> {
        let limit = match self.cap {
            Cap::Keep => None,
            Cap::Unlimited => Some(Limit::Unlimited),
            Cap::Amount => Some(Limit::Dollars(
                self.amount.read(cx).value().trim().to_owned(),
            )),
        };
        if let Some(tool) = &self.tool {
            return Ok(KeyJob::SetLimit(
                tool.clone(),
                limit.ok_or(Problem::Amount)?,
            ));
        }
        let name = self.name.read(cx).value().trim().to_owned();
        if name.is_empty() {
            return Err(Problem::Name);
        }
        if !self.available() {
            return Err(Problem::Group);
        }
        let expiry = match self.term {
            Term::Keep => None,
            Term::Never => Some(Expiry::Never),
            Term::Days30 => Some(Expiry::Days30),
            Term::Days90 => Some(Expiry::Days90),
            Term::Custom => {
                let calendar =
                    Calendar::local(Timestamp::now().as_second()).map_err(|_| Problem::Date)?;
                Some(custom_expiry(&self.date.read(cx).value(), &calendar)?)
            }
        };
        if let Some(key) = &self.key {
            let changes = Changes {
                name: (name != key.name).then_some(name),
                group: (self.group != key.group).then(|| self.group.clone()),
                limit,
                expiry,
            };
            Ok(KeyJob::Edit(Box::new((key.clone(), changes))))
        } else {
            Ok(KeyJob::Create(NewKey {
                name,
                group: self.group.clone(),
                limit: limit.ok_or(Problem::Amount)?,
                expiry: expiry.ok_or(Problem::Date)?,
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_deadlines_follow_local_time_without_accepting_past_or_nonexistent_minutes() {
        let now = "2026-03-08T05:00:00Z"
            .parse::<Timestamp>()
            .unwrap()
            .as_second();
        let calendar = Calendar::in_zone(now, "America/New_York").unwrap();
        for invalid in [
            "",
            "2026-03-07",
            "2026-03-08 00:00",
            "2026-03-08 02:45",
            "2026-02-29",
            "2026-03-09 25:00",
        ] {
            assert!(matches!(
                custom_expiry(invalid, &calendar),
                Err(Problem::Date)
            ));
        }
        for (local, elapsed) in [("2026-03-08 03:15", 8100), ("2026-03-08", 23 * 3600 - 1)] {
            assert!(custom_expiry(local, &calendar).unwrap() == Expiry::At(now as u64 + elapsed));
        }
    }
}
