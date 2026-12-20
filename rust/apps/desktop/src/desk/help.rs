//! Local draft and customer support. Support is reached by scanning the QR
//! code or copying its fixed link. Opening this page performs no I/O.
use super::*;
use gpui_component::input::{Textarea, TextareaState};
use message::Kind;
use std::time::Duration;

mod message;
mod view;

// Keep this pair in step with branding::support_qr and electron/relay-sites.ts.
// The current native build is bound to one site, even when signed out.
const SUPPORT: &str = if cfg!(feature = "legacy-account") {
    "https://work.weixin.qq.com/kfid/kfcffe6f62fdaa0ccf4"
} else {
    "https://work.weixin.qq.com/kfid/kfc3ac7eece5344c034"
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum CopyItem {
    Message,
    Link,
    Version,
    Report,
}

pub(super) struct Feedback {
    description: Entity<TextareaState>,
    contact: Entity<InputState>,
    _changes: [Subscription; 2],
    kind: Kind,
    attach: bool,
    preview: bool,
    error: Option<&'static str>,
    copied: Option<CopyItem>,
    flash: Option<Task<()>>,
}

impl Feedback {
    pub(super) fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let description = cx.new(|c| {
            TextareaState::new(w, c)
                .rows(4)
                .soft_wrap(true)
                .placeholder("例如，点击「打开」后终端窗口闪退")
        });
        let contact = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("微信号或邮箱，将一并复制")
                .validate(|s, _| s.chars().count() <= 120 && !s.chars().any(char::is_control))
        });
        let changed = cx.subscribe_in(&description, w, |s, _, ev, _, c| {
            if matches!(ev, InputEvent::Change) {
                s.help.reset_notice(c);
            }
        });
        let contact_changed = cx.subscribe_in(&contact, w, |s, _, ev, _, c| {
            if matches!(ev, InputEvent::Change) {
                s.help.reset_notice(c);
            }
        });
        Self {
            description,
            contact,
            _changes: [changed, contact_changed],
            kind: Kind::Issue,
            attach: false,
            preview: false,
            error: None,
            copied: None,
            flash: None,
        }
    }

    pub(super) fn composing(&self, cx: &App) -> bool {
        self.description.read(cx).is_composing() || self.contact.read(cx).is_composing()
    }

    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.description.read(cx).focus_handle(cx).is_focused(w)
            || self.contact.read(cx).focus_handle(cx).is_focused(w)
    }

    fn reset_notice(&mut self, cx: &mut Context<Desk>) {
        self.flash = None;
        self.error = None;
        self.copied = None;
        cx.notify();
    }
}

impl Desk {
    pub(super) fn help_page(&self, width: f32, cx: &Context<Self>) -> Div {
        self.feedback_content(width, cx)
    }

    fn support_version() -> String {
        let package = if cfg!(feature = "legacy-account") {
            "历史账号"
        } else {
            "星芒账号"
        };
        let platform = match std::env::consts::OS {
            "windows" => "Windows",
            "macos" => "macOS",
            "linux" => "Linux",
            other => other,
        };
        let architecture = match std::env::consts::ARCH {
            "aarch64" => "ARM64",
            "x86_64" => "x64",
            other => other,
        };
        format!(
            "星芒 AI {} · {package}版\n{platform} · {architecture}",
            env!("CARGO_PKG_VERSION"),
        )
    }

    // The planner snapshot contains only three-state evidence, no locations,
    // versions, environment values or errors. Never trigger a scan for feedback.
    fn feedback_report(&self) -> String {
        let mut lines = vec![Self::support_version()];
        if self.scanning() {
            lines.push("正在检查本机入口，暂不附带结果。".into());
        } else if let Some(scan) = &self.scan {
            lines.push("本机入口检查".into());
            for tool in &self.tools {
                lines.push(format!("{}　{}", tool.title(), scan.tool(*tool).label()));
            }
            for runtime in RUNTIMES {
                lines.push(format!(
                    "{}　{}",
                    runtime.title(),
                    scan.runtime(runtime).label()
                ));
            }
        } else {
            lines.push("尚未进行本机入口检查。".into());
        }
        lines.join("\n")
    }

    fn feedback_tab(&mut self, preview: bool, w: &mut Window, cx: &mut Context<Self>) {
        if self.help.composing(cx) {
            return;
        }
        self.help.preview = preview;
        self.help.reset_notice(cx);
        self.scrolls[Page::Help as usize].scroll_to_item(0);
        w.focus(&self.focus, cx);
    }

    fn copy_feedback(&mut self, item: CopyItem, w: &mut Window, cx: &mut Context<Self>) {
        if self.help.composing(cx) {
            return;
        }
        self.help.reset_notice(cx);
        let text = match item {
            CopyItem::Link => SUPPORT.to_owned(),
            CopyItem::Version => Self::support_version(),
            CopyItem::Report => self.feedback_report(),
            CopyItem::Message => {
                let form = &self.help;
                let description = form.description.read(cx).value();
                let contact = form.contact.read(cx).value();
                let report = form.attach.then(|| self.feedback_report());
                match message::build(form.kind, &description, &contact, report.as_deref()) {
                    Ok(message) => message,
                    Err(error) => {
                        self.help.error = Some(error);
                        if description.trim().is_empty() {
                            w.focus(&self.help.description.read(cx).focus_handle(cx), cx);
                        }
                        return;
                    }
                }
            }
        };
        if cfg!(any(test, feature = "ui-tests")) {
            return;
        }
        cx.write_to_clipboard(ClipboardItem::new_string(text));
        self.help.copied = Some(item);
        // Replacing the task cancels the previous flash on rapid repeat clicks.
        self.help.flash = Some(cx.spawn_in(w, async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(1500))
                .await;
            let _ = this.update_in(cx, |s, _, c| {
                s.help.copied = None;
                c.notify();
            });
        }));
    }
}
