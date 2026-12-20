//! The AGY list, status strips and quota choices use the desk's own
//! account theme and service rows rather than a second presentation model.
use super::super::keys::{Action, Cap, Editor, Mode, State, Term};
use super::*;
use xingmang_account_service::keys::{Key, KeyStatus};
use xingmang_billing_core::{calendar::Calendar, usage::usage_cost_text};

mod editor;
mod list;
mod revoke;

struct View<'a, 'b> {
    desk: &'a Desk,
    cx: &'a Context<'b, Desk>,
    style: AccountTheme,
    state: &'a State,
    compact: bool,
}

impl Desk {
    pub(in crate::desk::account) fn keys_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let state = &self.account.keys;
        let view = View {
            desk: self,
            cx,
            style,
            state,
            compact: width < 760.,
        };
        let (title, back) = match &state.mode {
            Mode::List => (
                "密钥管理",
                if state.shown.is_some() {
                    "隐藏密钥"
                } else {
                    "账号概览"
                },
            ),
            Mode::Tools(_) => ("每个工具的额度上限", "密钥管理"),
            Mode::Editor(form) if form.tool.is_some() => ("调整工具额度", "工具额度"),
            Mode::Editor(form) if form.key.is_some() => ("编辑密钥", "取消"),
            Mode::Editor(_) => ("新建密钥", "取消"),
            Mode::Enable(_) => ("启用密钥", "取消"),
            Mode::Revoke(_) => ("撤销密钥", "取消"),
            Mode::Expired(_) => ("更换已过期的密钥", "取消"),
        };
        let header = row()
            .gap(px(10.))
            .flex_wrap()
            .child(
                view.action("keys-back", Action::Back)
                    .h(px(30.))
                    .px(px(6.))
                    .text_size(px(13.))
                    .text_color(rgb(style.detail))
                    .child(glyph(I::ChevronLeft, 15.))
                    .child(back),
            )
            .child(style.title(title))
            .child(gap())
            .when(state.loading(), |d| {
                d.child(style.note(if self.account.busy {
                    "正在提交，请稍候…"
                } else {
                    "正在读取…"
                }))
            })
            .when(matches!(state.mode, Mode::List), |d| {
                d.child(view.button(
                    "keys-limits",
                    Action::Limits,
                    I::SlidersHorizontal,
                    "工具额度",
                    false,
                ))
                .when(state.page.is_some(), |d| {
                    d.child(view.button("keys-new", Action::New, I::Plus, "新建密钥", true))
                })
            });
        let body = match &state.mode {
            Mode::List => view.list(),
            Mode::Revoke(review) => view.revoke(review.as_deref()),
            Mode::Expired(item) => view.replace_expired(item),
            Mode::Editor(form) => view.editor(form),
            Mode::Tools(rows) => view.tools(rows),
            Mode::Enable(key) => panel(style)
                .p(px(20.))
                .gap(px(14.))
                .child(style.title(key.name.clone()).truncate())
                .child(
                    style
                        .note(format!("{}  ·  {}", key.masked, key.group))
                        .truncate(),
                )
                .child(style.note(
                    "启用后，持有这把密钥的应用可继续使用账号额度。提交前会复核剩余额度和有效期。",
                ))
                .child(row().child(gap()).child(view.button(
                    "keys-confirm",
                    Action::Confirm,
                    I::Check,
                    "确认启用",
                    true,
                ))),
        };
        stack().w_full().gap(px(12.)).child(header).child(body)
    }
}

impl View<'_, '_> {
    fn action(&self, id: impl Into<ElementId>, action: Action) -> Stateful<Div> {
        if self.state.loading() && action != Action::Back {
            return row().id(id).gap(px(6.)).opacity(0.55).flex_shrink_0();
        }
        self.desk.account_action(id, Do::Keys(action), self.cx)
    }

    fn button(
        &self,
        id: impl Into<ElementId>,
        action: Action,
        icon: I,
        text: &'static str,
        primary: bool,
    ) -> Stateful<Div> {
        self.style
            .button(self.action(id, action), icon, text, primary)
    }

    fn input(&self, field: &Entity<InputState>, label: &'static str) -> Input {
        let style = self.style;
        Styled::h(
            Input::new(field)
                .aria_label(label)
                .disabled(self.state.loading())
                .tab_index(0),
            px(35.),
        )
        .w_full()
        .font_family(FONT)
        .text_size(px(13.))
        .rounded(px(7.))
        .text_color(rgb(style.text))
        .border_1()
        .border_color(rgb(style.border))
        .bg(rgb(style.pick(0xffffff, 0x101116)))
    }
}

fn allowance(key: &Key) -> String {
    let left = if key.unlimited {
        "不限额度".to_owned()
    } else {
        format!("剩余 {}", usage_cost_text(key.remaining))
    };
    format!("已用 {}  ·  {left}", usage_cost_text(key.used))
}

fn date(calendar: Option<&Calendar>, stamp: Option<u64>, missing: &'static str) -> String {
    let Some(seconds) = stamp else {
        return missing.into();
    };
    calendar
        .and_then(|time| time.local_time(seconds as i64))
        .unwrap_or_else(|| "时间不可用".into())
}
