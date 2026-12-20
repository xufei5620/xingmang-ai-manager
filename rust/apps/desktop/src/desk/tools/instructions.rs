//! A single draft, followed by a separate per-tool review. The editor
//! only ever receives the text the user saved through this feature.
use super::theme::{ButtonKind, Tone, ToolsTheme};
use super::*;
use gpui_component::input::{Textarea, TextareaState};
use profiles::{
    instructions::{Editor, Results, Review},
    standing::{self, Outcome},
};

pub(super) struct Form {
    editor: Box<Editor>,
    pub input: Entity<TextareaState>,
    pub error: Option<&'static str>,
}

#[derive(IntoElement)]
struct TextareaField {
    state: Entity<TextareaState>,
    theme: ToolsTheme,
}

impl RenderOnce for TextareaField {
    fn render(self, w: &mut Window, cx: &mut App) -> impl IntoElement {
        let _watch = w.use_keyed_state(
            ("tools-textarea-field", self.state.entity_id()),
            cx,
            |_, c| c.observe(&self.state, |_, _, c| c.notify()),
        );
        let focused = self.state.read(cx).focus_handle(cx).is_focused(w);
        let editor = Textarea::new(&self.state)
            .aria_label("给 AI 的长期嘱咐")
            .w_full()
            .font_family(FONT)
            .text_size(px(13.5))
            .text_color(rgb(self.theme.text))
            .bg(rgb(self.theme.input_bg))
            .rounded(px(7.));
        self.theme.field_shell(focused).child(editor)
    }
}

impl Form {
    pub fn new(editor: Box<Editor>, w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let input = cx.new(|c| {
            TextareaState::new(w, c)
                .soft_wrap(true)
                .auto_grow(4, 6)
                .placeholder("例如，先解释改动会影响哪些文件，再开始修改。")
                .default_value(editor.text().to_owned())
        });
        w.focus(&input.read(cx).focus_handle(cx), cx);
        Self {
            editor,
            input,
            error: None,
        }
    }
    pub fn submit(&self, cx: &App) -> Result<Zeroizing<String>> {
        let value = self.input.read(cx).value();
        standing::validate(&value).map(Zeroizing::new)
    }
    pub fn review(self, value: Zeroizing<String>) -> Work {
        Work::ReviewNotes(self.editor, value)
    }
    pub fn render(&self, width: f32, theme: ToolsTheme, cx: &Context<Desk>) -> Div {
        let field = TextareaField {
            state: self.input.clone(),
            theme,
        };
        let security_note = theme.banner(
            I::ShieldCheck,
            Tone::Warn,
            "说明和备份以明文保存在本机。请勿填写密码或密钥。",
        );
        theme
            .card_for(width)
            .child(theme.section_header(I::BookOpen, "给 AI 的长期嘱咐", None))
            .child(theme.detail_text(
                "同步到预览区的 Claude Code、Codex CLI 和 Grok CLI。最多 2000 字，留空可移除上次写入的段落。",
            ))
            .child(field)
            .when_some(
                self.error.filter(|_| self.submit(cx).is_err()),
                |d, error| d.child(theme.banner(I::CircleAlert, Tone::Bad, error)),
            )
            .child(security_note)
            .child(theme.divider())
            .child(actions(Some("预览修改"), theme, cx))
    }
}

fn actions(button: Option<&'static str>, theme: ToolsTheme, cx: &Context<Desk>) -> Div {
    let close_kind = if button.is_some() {
        ButtonKind::Secondary
    } else {
        ButtonKind::Primary
    };
    ToolsTheme::wrap_row(8.)
        .when_some(button, |r, label| {
            r.child(theme.control(
                "notes-next",
                Desk::approve_tool,
                Some(I::Check),
                label,
                ButtonKind::Primary,
                cx,
            ))
        })
        .child(theme.control(
            "notes-close",
            Desk::dismiss_tool,
            Some(I::X),
            if button.is_some() { "取消" } else { "关闭" },
            close_kind,
            cx,
        ))
}

fn outcome_presentation(out: Outcome, before: bool) -> (&'static str, Tone, I) {
    match out {
        Outcome::Written => (if before { "将写入" } else { "已写入" }, Tone::Ok, I::Check),
        Outcome::Removed => (
            if before { "将清除" } else { "已清除" },
            Tone::Accent,
            I::Check,
        ),
        Outcome::Unchanged => ("无需修改", Tone::Neutral, I::Circle),
        Outcome::Skipped(_) => ("已跳过", Tone::Warn, I::TriangleAlert),
        Outcome::Failed(_) => ("未完成", Tone::Bad, I::CircleAlert),
    }
}

fn status(tool: Tool, out: Outcome, before: bool, detail: String, theme: ToolsTheme) -> Div {
    let (label, tone, icon) = outcome_presentation(out, before);
    let head = ToolsTheme::wrap_row(8.)
        .child(glyph(icon, 14.).text_color(rgb(theme.tone_colors(tone).0)))
        .child(theme.title(tool.title()))
        .when(!detail.is_empty(), |d| d.child(theme.detail_text(detail)))
        .child(gap())
        .child(theme.badge(label, tone));
    theme
        .subcard()
        .gap(px(6.))
        .child(head)
        .when_some(out.reason(), |d, reason| {
            d.child(theme.banner(I::TriangleAlert, tone, reason))
        })
}
pub(super) fn preview(plan: &Review, width: f32, theme: ToolsTheme, cx: &Context<Desk>) -> Div {
    theme
        .card_for(width)
        .child(theme.section_header(
            I::BookOpen,
            if plan.clear() {
                "清除长期嘱咐"
            } else {
                "确认长期嘱咐"
            },
            None,
        ))
        .children(plan.preview().into_iter().map(|p| {
            let mut detail = p.name.unwrap_or("暂时无法读取").to_owned();
            if p.backup {
                detail.push_str("  ·  先备份");
            }
            if p.removes_file {
                detail.push_str("  ·  仅含此段，将移除文件");
            }
            status(p.tool, p.outcome, true, detail, theme)
        }))
        .child(theme.detail_text(
            "只改星芒管理的段落，保留原有说明。各工具独立保存，部分失败时请检查结果。",
        ))
        .child(theme.divider())
        .child(actions(
            Some(if plan.clear() {
                "确认清除"
            } else {
                "确认保存"
            }),
            theme,
            cx,
        ))
}
pub(super) fn results(out: &Results, width: f32, theme: ToolsTheme, cx: &Context<Desk>) -> Div {
    let notice = if out.remembered {
        theme.banner(
            I::CircleCheck,
            Tone::Ok,
            "已更新预览区的偏好记录。请重新打开工具。",
        )
    } else {
        theme.banner(
            I::TriangleAlert,
            Tone::Warn,
            "偏好记录未更新，请核对上面的结果后再试。",
        )
    };
    theme
        .card_for(width)
        .child(theme.section_header(I::BookOpen, "长期嘱咐更新结果", None))
        .children(
            out.tools
                .iter()
                .map(|(tool, change)| status(*tool, *change, false, String::new(), theme)),
        )
        .child(notice)
        .child(theme.divider())
        .child(actions(None, theme, cx))
}
