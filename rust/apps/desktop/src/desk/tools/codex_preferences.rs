//! Codex Desktop and CLI share a preview profile. The UI only receives the
//! language, never profile text, authentication data or a machine path.
use super::theme::{ButtonKind, Tone, ToolsTheme};
use super::*;
use profiles::codex_prefs::{ConfiguredLocale, Locale};
use std::sync::Weak;
use xingmang_account_service::installation::Installation;

const STALE: &str = "账号或语言设置已变化，请重新读取预览区的语言偏好。";
const INTERRUPTED: &str = "语言设置操作已中断，请重新读取预览区确认结果。";
const NOTE: &str = "只修改预览区的桌面端语言，不会更改或重启实际应用。Codex CLI 和桌面端共用预览配置。保存时会用当前配置替换上一份备份，配置和备份可能含有明文密钥。";

fn label(value: Option<ConfiguredLocale>) -> &'static str {
    match value {
        None => "未读取",
        Some(ConfiguredLocale::Unset) => "未设置",
        Some(ConfiguredLocale::Explicit(Locale::Chinese)) => "简体中文",
        Some(ConfiguredLocale::Explicit(Locale::System)) => "跟随系统",
        Some(ConfiguredLocale::Other) => "其他语言",
    }
}

pub(super) struct Readout {
    value: ConfiguredLocale,
    owner: Weak<()>,
}

pub(super) struct Review {
    before: ConfiguredLocale,
    choice: Locale,
    owner: Weak<()>,
    generation: u64,
}

impl Review {
    pub(super) fn copy(&self) -> (&'static str, String, &'static str, &'static str) {
        (
            "确认修改 Codex 桌面端语言",
            format!(
                "预览区   ·   {}  →  {}",
                label(Some(self.before)),
                label(Some(ConfiguredLocale::Explicit(self.choice))),
            ),
            NOTE,
            "确认保存",
        )
    }

    fn current(&self, owner: &Weak<()>, generation: u64) -> bool {
        self.generation == generation && self.owner.ptr_eq(owner) && self.owner.strong_count() > 0
    }
}

enum Request {
    Read(Option<Locale>),
    Apply(Review),
}

pub(super) struct Job {
    session: Installation,
    generation: u64,
    request: Request,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Outcome {
    Read,
    Review(Locale),
    Saved(bool),
}

fn proposal(current: ConfiguredLocale, choice: Option<Locale>) -> Outcome {
    match choice {
        None => Outcome::Read,
        Some(next) if current == ConfiguredLocale::Explicit(next) => Outcome::Saved(false),
        Some(next) => Outcome::Review(next),
    }
}

pub(super) struct Response {
    value: ConfiguredLocale,
    generation: u64,
    outcome: Outcome,
}

impl Job {
    pub(super) fn run(&self, root: &Path, tool: Tool, stop: &AtomicBool) -> Result<Response> {
        let current = || {
            !stop.load(Ordering::Acquire)
                && self.session.current()
                && self.session.account().realm() == realm()
        };
        if tool != Tool::CodexDesktop || !current() {
            return Err(INTERRUPTED);
        }
        // The preference reader must not create a missing preview directory.
        xingmang_storage::tools::check_directory(root)
            .map_err(|_| "无法读取预览区，请先完成 Codex 配置。")?;
        let before = self.session.read_codex_locale(root)?;
        if !current() {
            return Err(INTERRUPTED);
        }
        let (value, outcome) = match &self.request {
            Request::Read(choice) => (before, proposal(before, *choice)),
            Request::Apply(review) => {
                if before != review.before
                    || review.generation != self.generation
                    || review.owner.strong_count() == 0
                {
                    return Err(STALE);
                }
                // The account service rechecks ownership and cancellation in
                // the transaction, verifies the backup and reads back the file.
                let changed =
                    self.session
                        .apply_codex_locale(root, self.generation, review.choice, stop)?;
                (
                    ConfiguredLocale::Explicit(review.choice),
                    Outcome::Saved(changed),
                )
            }
        };
        if !current() {
            return Err(INTERRUPTED);
        }
        Ok(Response {
            value,
            generation: self.generation,
            outcome,
        })
    }
}

impl Desk {
    pub(super) fn codex_preferences(&self, theme: ToolsTheme, cx: &Context<Self>) -> Option<Div> {
        if self.manager.tool != Tool::CodexDesktop {
            return None;
        }
        let value = self.manager.codex_locale.as_ref().and_then(|item| {
            (self.account.profile().is_some() && item.owner.ptr_eq(&self.account.profile_stamp()))
                .then_some(item.value)
        });
        let read = theme.control(
            "codex-locale-read",
            |s, w, c| s.request_codex_locale(None, w, c),
            Some(I::RefreshCw),
            if value.is_some() {
                "重新读取"
            } else {
                "读取"
            },
            ButtonKind::Link,
            cx,
        );
        let choices = [
            ("codex-locale-zh", Locale::Chinese),
            ("codex-locale-system", Locale::System),
        ]
        .into_iter()
        .map(|(id, choice)| {
            let item = Some(ConfiguredLocale::Explicit(choice));
            let selected = value == item;
            theme
                .segment(
                    theme.action(
                        id,
                        move |s, w, c| s.request_codex_locale(Some(choice), w, c),
                        cx,
                    ),
                    selected,
                )
                .child(glyph(
                    if selected { I::CircleCheck } else { I::Circle },
                    15.,
                ))
                .child(label(item))
        });
        Some(
            stack()
                .gap(px(8.))
                .child(theme.divider())
                .child(
                    ToolsTheme::wrap_row(7.)
                        .child(theme.title("桌面端语言"))
                        .child(theme.badge(
                            label(value),
                            if value.is_some() {
                                Tone::Info
                            } else {
                                Tone::Neutral
                            },
                        ))
                        .child(gap())
                        .child(read),
                )
                .child(theme.segment_group().children(choices))
                .child(theme.note("选择语言后先核对，再保存到预览区。不会修改或重启实际应用。")),
        )
    }

    pub(super) fn request_codex_locale(
        &mut self,
        choice: Option<Locale>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.desktop_selected(cx) != Some(Tool::CodexDesktop) {
            return;
        }
        let Some((session, generation, _)) = self.account.installation() else {
            self.manager.codex_locale = None;
            self.manager
                .mark("请先登录，再读取或修改预览区的语言偏好。", true);
            cx.notify();
            return;
        };
        let job = Job {
            session,
            generation,
            request: Request::Read(choice),
        };
        self.work_on_tool(Work::CodexLocale(Box::new(job)), w, cx);
    }

    pub(super) fn approve_codex_locale(
        &mut self,
        review: Review,
        cx: &mut Context<Self>,
    ) -> Option<Work> {
        if self.desktop_selected(cx) == Some(Tool::CodexDesktop)
            && let Some((session, generation, _)) = self.account.installation()
            && review.current(&self.account.profile_stamp(), generation)
        {
            return Some(Work::CodexLocale(Box::new(Job {
                session,
                generation,
                request: Request::Apply(review),
            })));
        }
        self.manager.codex_locale = None;
        self.manager.mark(STALE, true);
        cx.notify();
        None
    }

    pub(super) fn finish_codex_locale(&mut self, job: &Active, response: Response) {
        let m = &mut self.manager;
        if self.nav.page() != Page::Manage
            || m.tool != Tool::CodexDesktop
            || job.status != Activity::CodexLocale
            || job.cancel.load(Ordering::Acquire)
            || !job.stamp.ptr_eq(&self.account.profile_stamp())
            || !self
                .account
                .installation()
                .is_some_and(|(_, generation, _)| generation == response.generation)
        {
            m.summary = None;
            m.mark(INTERRUPTED, true);
            return;
        }
        m.codex_locale = Some(Readout {
            value: response.value,
            owner: job.stamp.clone(),
        });
        match response.outcome {
            Outcome::Read => m.mark("已读取预览区语言偏好，没有写入。", false),
            Outcome::Review(choice) => {
                m.pending = Some(Pending::CodexLocale(Review {
                    before: response.value,
                    choice,
                    generation: response.generation,
                    owner: job.stamp.clone(),
                }));
            }
            Outcome::Saved(false) => m.mark("预览区已使用该语言。配置和备份保持不变。", false),
            Outcome::Saved(true) => {
                if let Some(summary) = &mut m.summary {
                    summary.has_main = true;
                    summary.has_backup = true;
                }
                m.mark("已保存并读回预览区语言偏好，修改前的配置已备份。", false);
            }
        }
    }
}

#[cfg(feature = "ui-tests")]
pub(super) async fn exercise(
    main: AnyWindowHandle,
    desk: &Entity<Desk>,
    report: &mut crate::desk::checks::Report<'_>,
    private: &Path,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    use super::proof::settled;
    use crate::desk::checks::key;
    use std::io::Error;
    use xingmang_storage::profile_tx::{ConfigStore, Profile};

    // Keep this exercise's backup independent of the other profile drills.
    let root = private.join("codex-locale-trial");
    let store = ConfigStore::new(root.clone(), Profile::Codex);
    let snapshot = || store.snapshot().map_err(Error::other);
    let read = || profiles::codex_prefs::isolated::read_locale(&root);
    report.test(
        cx.update(|c| {
            !desk.read(c).account.connected() && desk.read(c).account.profile().is_some()
        }),
        "desktop language exercise uses the sample account",
    )?;
    main.update(cx, |_, w, c| {
        desk.update(c, |s, c| {
            s.choose_manager_tool(Tool::CodexDesktop, w, c);
            s.manager.root = Some(root.clone());
            s.request_codex_locale(None, w, c);
        });
    })?;
    settled(desk, cx).await?;
    report.test(
        !root.exists() && cx.update(|c| matches!(desk.read(c).manager.status, Some((_, true)))),
        "reading a missing locale does not create a profile",
    )?;
    main.update(cx, |_, w, c| desk.update(c, |s, c| s.preview_profile(w, c)))?;
    settled(desk, cx).await?;
    main.update(cx, |_, w, c| desk.update(c, |s, c| s.approve_tool(w, c)))?;
    settled(desk, cx).await?;
    let original = snapshot()?;
    report.test(
        original.auth().is_some() && read() == Ok(ConfiguredLocale::Unset),
        "preview profile starts with no desktop override",
    )?;
    main.update(cx, |_, w, c| {
        desk.update(c, |s, c| s.request_codex_locale(None, w, c))
    })?;
    settled(desk, cx).await?;
    report.test(
        cx.update(|c| {
            desk.read(c)
                .manager
                .codex_locale
                .as_ref()
                .is_some_and(|v| v.value == ConfiguredLocale::Unset)
        }) && snapshot()? == original,
        "explicit read leaves the preview and backup unchanged",
    )?;
    for cancel in [true, false] {
        main.update(cx, |_, w, c| {
            desk.update(c, |s, c| {
                s.request_codex_locale(Some(Locale::Chinese), w, c)
            })
        })?;
        settled(desk, cx).await?;
        main.update(cx, |_, w, c| -> gpui::Result<()> {
            report.test(
                matches!(&desk.read(c).manager.pending, Some(Pending::CodexLocale(review)) if review.choice == Locale::Chinese)
                    && snapshot()? == original,
                "language review waits for separate approval",
            )?;
            if cancel {
                report.capture("tools-codex-locale-review", w, c)?;
                key("escape", w, c);
                report.test(
                    !desk.read(c).manager.confirming() && snapshot()? == original,
                    "escape preserves the pre-review profile and backup",
                )?;
            } else {
                desk.update(c, |s, c| s.approve_tool(w, c));
            }
            Ok(())
        })??;
        settled(desk, cx).await?;
    }
    let chinese = snapshot()?;
    report.test(
        read() == Ok(ConfiguredLocale::Explicit(Locale::Chinese))
            && chinese.has_backup()
            && chinese.auth() == original.auth()
            && chinese.saved_source() == original.saved_source(),
        "approved desktop language preserves the original account and source",
    )?;
    main.update(cx, |_, w, c| {
        desk.update(c, |s, c| {
            s.request_codex_locale(Some(Locale::Chinese), w, c)
        })
    })?;
    settled(desk, cx).await?;
    report.test(
        cx.update(|c| {
            let m = &desk.read(c).manager;
            !m.confirming() && matches!(m.status, Some((_, false)))
        }) && snapshot()? == chinese,
        "selecting the same language does not replace the previous backup",
    )?;
    main.update(cx, |_, w, c| {
        desk.update(c, |s, c| {
            s.request_codex_locale(Some(Locale::System), w, c);
            s.manager.leave(w, c);
        });
    })?;
    settled(desk, cx).await?;
    report.test(
        cx.update(|c| {
            let m = &desk.read(c).manager;
            !m.confirming() && m.codex_locale.is_none()
        }) && snapshot()? == chinese,
        "leaving a language review cancels late results",
    )?;
    main.update(cx, |_, w, c| {
        desk.update(c, |s, c| s.work_on_tool(Work::Undo, w, c))
    })?;
    settled(desk, cx).await?;
    main.update(cx, |_, w, c| desk.update(c, |s, c| s.approve_tool(w, c)))?;
    settled(desk, cx).await?;
    let restored = snapshot()?;
    report.test(
        restored.main() == original.main() && restored.auth() == original.auth(),
        "one restore recovers the profile preceding the locale change",
    )?;
    main.update(cx, |_, _, c| {
        desk.update(c, |s, _| s.manager.root = Some(private.to_owned()))
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_explicitly_changing_a_locale_opens_a_review() {
        for value in [
            ConfiguredLocale::Unset,
            ConfiguredLocale::Other,
            ConfiguredLocale::Explicit(Locale::System),
            ConfiguredLocale::Explicit(Locale::Chinese),
        ] {
            assert_eq!(proposal(value, None), Outcome::Read);
            for choice in [Locale::System, Locale::Chinese] {
                let expected = if value == ConfiguredLocale::Explicit(choice) {
                    Outcome::Saved(false)
                } else {
                    Outcome::Review(choice)
                };
                assert_eq!(proposal(value, Some(choice)), expected);
            }
        }
        assert_ne!(label(None), label(Some(ConfiguredLocale::Unset)));
        assert_ne!(
            label(Some(ConfiguredLocale::Other)),
            label(Some(ConfiguredLocale::Unset))
        );
    }

    #[test]
    fn confirmation_expires_on_relogin_or_account_change() {
        let owner = Arc::new(());
        let stamp = Arc::downgrade(&owner);
        let review = Review {
            before: ConfiguredLocale::Other,
            choice: Locale::Chinese,
            owner: stamp.clone(),
            generation: 7,
        };
        assert!(review.current(&stamp, 7));
        assert!(!review.current(&stamp, 8));
        assert!(!review.current(&Arc::downgrade(&Arc::new(())), 7));
        drop(owner);
        assert!(!review.current(&stamp, 7));
        let (_, detail, note, _) = review.copy();
        assert!(detail.contains("其他语言") && detail.contains("简体中文"));
        assert!(note.contains("上一份备份") && note.contains("预览区"));
    }
}
