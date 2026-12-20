use super::*;

// The native handoff counts UTF-16 units like the original input. A loaded
// legacy name may already exceed this limit; only a new edit is restricted.
pub(in crate::desk::account) const DISPLAY_NAME_MAX: usize = 20;

#[derive(Default)]
pub(in crate::desk::account) enum Form {
    #[default]
    Security,
    Display {
        saved: String,
        input: Entity<InputState>,
        reload: Option<Problem>,
    },
    Password([Entity<InputState>; 3]),
}

fn editor(
    label: &'static str,
    initial: &str,
    password: bool,
    w: &mut Window,
    cx: &mut Context<Desk>,
) -> Entity<InputState> {
    cx.new(|c| {
        let mut input = InputState::new(w, c).placeholder(label).masked(password);
        if !initial.is_empty() {
            input.set_value(initial.to_owned(), w, c);
        }
        let limit = if password { 256 } else { DISPLAY_NAME_MAX };
        input.validate(move |s, _| {
            !s.chars().any(char::is_control) && s.encode_utf16().count() <= limit
        })
    })
}

pub(in crate::desk::account) fn trim_display_name(name: &str) -> &str {
    name.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
}

impl Form {
    pub(super) fn display(session: &Session, w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let saved = session.display_name().unwrap_or_default().to_owned();
        let input = editor("最多 20 个字", &saved, false, w, cx);
        Self::Display {
            saved,
            input,
            reload: None,
        }
    }

    pub(super) fn password(realm: Realm, w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let range = if realm == Realm::Legacy {
            "6 至 256 位"
        } else {
            "8 至 20 位"
        };
        Self::Password(
            ["现在使用的密码", range, "再次输入新密码"].map(|label| editor(label, "", true, w, cx)),
        )
    }

    fn inputs(&self) -> &[Entity<InputState>] {
        match self {
            Self::Display {
                input,
                reload: None,
                ..
            } => std::slice::from_ref(input),
            Self::Password(fields) => fields,
            _ => &[],
        }
    }

    pub(super) fn focus(&self, w: &mut Window, cx: &mut Context<Desk>) {
        if let Some(first) = self.inputs().first() {
            first.update(cx, |field, c| field.focus(w, c));
        }
    }

    pub(super) fn dirty(&self, cx: &App) -> bool {
        match self {
            // A submitted name awaiting a fresh read is not an unsaved edit.
            Self::Display {
                reload: Some(_), ..
            } => false,
            Self::Display { saved, input, .. } => {
                trim_display_name(saved) != trim_display_name(&input.read(cx).value())
            }
            Self::Password(fields) => fields
                .iter()
                .any(|input| !input.read(cx).value().is_empty()),
            Self::Security => false,
        }
    }

    pub(in crate::desk::account) fn name(&self, cx: &App) -> Result<String, Problem> {
        let Self::Display {
            saved,
            input,
            reload: None,
        } = self
        else {
            return Err(Failure::Stale.into());
        };
        let value = input.read(cx).value();
        validate_display_name(saved, &value)?;
        Ok(trim_display_name(&value).to_owned())
    }

    pub(super) fn credentials(&self, realm: Realm, cx: &App) -> Result<[Secret; 3], Problem> {
        let Self::Password(fields) = self else {
            return Err(Failure::Stale.into());
        };
        let values = fields
            .each_ref()
            .map(|field| Secret::new(field.read(cx).value().to_string()));
        validate_password_change(realm, &values[0], &values[1], &values[2])?;
        Ok(values)
    }

    pub(super) fn example(&self, w: &mut Window, cx: &mut Context<Desk>) {
        match self {
            Self::Display {
                saved,
                input,
                reload: None,
            } => {
                let sample = if trim_display_name(saved) == "海边的星光" {
                    "晚风工作室"
                } else {
                    "海边的星光"
                };
                input.update(cx, |field, c| field.set_value(sample, w, c));
            }
            Self::Password(fields) => {
                for (field, sample) in
                    fields
                        .iter()
                        .zip(["example-old", "example-new", "example-new"])
                {
                    field.update(cx, |input, c| input.set_value(sample, w, c));
                }
            }
            _ => {}
        }
    }
}

impl State {
    pub(super) fn edit(&mut self, form: Form, focus: bool, w: &mut Window, cx: &mut Context<Desk>) {
        self.form = form;
        self.listeners = self
            .form
            .inputs()
            .iter()
            .map(|input| {
                cx.subscribe_in(input, w, |desk, field, event, w, c| {
                    let a = &desk.account;
                    if a.page != Screen::Personal
                        || a.busy
                        || !a.editable()
                        || a.personal.dialog.is_some()
                        || !a.personal.form.inputs().contains(field)
                        || field.read(c).is_composing()
                        || desk.nav.page() != Page::Account
                        || desk.drawer
                        || desk.command.active.is_some()
                    {
                        return;
                    }
                    match event {
                        InputEvent::Change => {
                            desk.account.notice = None;
                            c.notify();
                        }
                        InputEvent::PressEnter { .. } => {
                            let action = match &a.personal.form {
                                Form::Display { .. } => Action::SaveName,
                                Form::Password(fields) if field == &fields[2] => {
                                    Action::ChangePassword
                                }
                                Form::Password(fields) => {
                                    let next = if field == &fields[0] { 1 } else { 2 };
                                    fields[next].update(c, |f, c| f.focus(w, c));
                                    return;
                                }
                                Form::Security => return,
                            };
                            desk.account_do(Do::Personal(action), w, c);
                        }
                        _ => {}
                    }
                })
            })
            .collect();
        if focus {
            self.form.focus(w, cx);
        }
    }

    pub(in crate::desk::account) fn composing(&self, cx: &App) -> bool {
        self.dialog.is_none()
            && self
                .form
                .inputs()
                .iter()
                .any(|field| field.read(cx).is_composing())
    }

    pub(in crate::desk::account) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.dialog.is_none()
            && self
                .form
                .inputs()
                .iter()
                .any(|field| field.read(cx).focus_handle(cx).is_focused(w))
    }
}

#[cfg(test)]
mod tests {
    use super::trim_display_name as trimmed;

    #[test]
    fn dirty_check_ignores_only_outer_display_spacing() {
        assert_eq!(trimmed("\u{feff}  名 字  "), "名 字");
        assert_ne!(trimmed("名 字"), trimmed("名字"));
        assert_eq!(trimmed("    "), "");
    }
}
