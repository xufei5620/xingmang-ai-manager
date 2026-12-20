//! Inventory is display evidence. Only the confirmation for this exact tool,
//! account generation and version can ask the native host to open it.
use super::theme::{ButtonKind, ToolsTheme};
use super::*;
use inventory::Installed;
use std::sync::Weak;

pub(super) const CANCELLED: &str = "已取消打开。";
pub(super) const CHANGED: &str = "应用或账号状态已变化，请重新检测后再打开。";

pub(in crate::desk) fn supported(tool: Tool) -> bool {
    matches!(tool, Tool::CodexDesktop | Tool::ClaudeDesktop)
        && cfg!(any(windows, target_os = "macos"))
        && desktop::current(tool).is_some()
}

fn version<'a>(tool: Tool, local: &'a Installed, os: &str) -> Option<&'a str> {
    let (value, fields, width) = match (tool, local, os) {
        (Tool::CodexDesktop | Tool::ClaudeDesktop, Installed::Registered(v), "windows") => {
            (v, 4, 5)
        }
        (Tool::CodexDesktop, Installed::Bundle(app), "macos")
            if matches!(app.name, "Codex" | "ChatGPT") =>
        {
            (&app.version, 3, 9)
        }
        (Tool::ClaudeDesktop, Installed::Bundle(app), "macos") if app.name == "Claude" => {
            (&app.version, 3, 9)
        }
        _ => return None,
    };
    (value.len() < fields * (width + 1)
        && value.split('.').count() == fields
        && value.split('.').all(|part| {
            (1..=width).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit())
        })
        && value.bytes().any(|b| matches!(b, b'1'..=b'9')))
    .then_some(value)
}

pub(super) struct Review {
    tool: Tool,
    local: Installed,
    owner: Weak<()>,
    serial: u64,
}

impl Review {
    fn current(&self, tool: Tool, serial: u64, owner: &Weak<()>, local: &Installed) -> bool {
        self.tool == tool
            && self.serial == serial
            && self.owner.ptr_eq(owner)
            && self.owner.strong_count() != 0
            && self.local == *local
    }

    pub(super) fn copy(&self) -> (&'static str, String, &'static str, &'static str) {
        let confirmed = version(self.tool, &self.local, std::env::consts::OS).unwrap_or("未知");
        (
            "打开本机桌面应用",
            format!("{}   ·   版本 {confirmed}", self.tool.title()),
            "将重新核对版本和签名，再请系统打开应用。应用沿用自己的账号和配置，星芒不会代为登录或关闭已有窗口。",
            "确认打开",
        )
    }

    pub(super) fn run(self, root: &Path, tool: Tool, stop: &Arc<AtomicBool>) -> Result<Receipt> {
        if tool != self.tool || !supported(tool) {
            return Err(CHANGED);
        }
        let confirmed = version(tool, &self.local, std::env::consts::OS).ok_or(CHANGED)?;
        if stop.load(Ordering::Acquire) || self.owner.strong_count() == 0 {
            return Err(CANCELLED);
        }
        dispatch(root, tool, confirmed, self.owner, Arc::clone(stop))
            .map(|message| Receipt::OpenedDesktop(tool, message))
    }
}

#[cfg(all(
    any(windows, target_os = "macos"),
    not(any(test, feature = "ui-tests"))
))]
fn dispatch(
    root: &Path,
    tool: Tool,
    confirmed: &str,
    owner: Weak<()>,
    stop: Arc<AtomicBool>,
) -> Result<&'static str> {
    #[cfg(target_os = "macos")]
    use xingmang_desktop_install::mac_open as native;
    #[cfg(windows)]
    use xingmang_desktop_install::win_packages::open as native;
    use xingmang_storage::tools::{Lock, ensure_private};

    ensure_private(root)?;
    let lock = Lock::acquire(root)?;
    let root = root.to_path_buf();
    // Both native hosts recheck this immediately before the OS handoff.
    // The Windows WinRT worker owns the lock through its final callback.
    let report = native::open(tool, confirmed, move || {
        stop.load(Ordering::Acquire) || owner.strong_count() == 0 || lock.check(&root).is_err()
    });
    if report.accepted {
        Ok(report.message())
    } else if report.outcome == native::Outcome::Cancelled {
        Err(CANCELLED)
    } else {
        Err(report.message())
    }
}

#[cfg(all(
    not(any(windows, target_os = "macos")),
    not(any(test, feature = "ui-tests"))
))]
fn dispatch(_: &Path, _: Tool, _: &str, _: Weak<()>, _: Arc<AtomicBool>) -> Result<&'static str> {
    Err("当前系统暂不支持打开桌面应用。")
}

#[cfg(any(test, feature = "ui-tests"))]
pub(super) const SIMULATED: &str = "已模拟提交打开请求，未启动本机应用。";

#[cfg(any(test, feature = "ui-tests"))]
pub(super) fn sample(tool: Tool) -> Result<Installed> {
    if !supported(tool) {
        return Err("界面测试不会查询本机应用。");
    }
    if cfg!(windows) {
        Ok(Installed::Registered("26.9.4.0".into()))
    } else {
        Ok(Installed::Bundle(
            xingmang_desktop_install::mac_inventory::App {
                version: "26.9.4".into(),
                name: if tool == Tool::CodexDesktop {
                    "Codex"
                } else {
                    "Claude"
                },
                personal: false,
            },
        ))
    }
}

#[cfg(any(test, feature = "ui-tests"))]
fn dispatch(
    _: &Path,
    tool: Tool,
    confirmed: &str,
    owner: Weak<()>,
    stop: Arc<AtomicBool>,
) -> Result<&'static str> {
    if stop.load(Ordering::Acquire) || owner.strong_count() == 0 {
        return Err(CANCELLED);
    }
    if version(tool, &sample(tool)?, std::env::consts::OS) != Some(confirmed) {
        return Err(CHANGED);
    }
    Ok(SIMULATED)
}

pub(super) fn button(
    tool: Tool,
    local: Option<&Installed>,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Option<Stateful<Div>> {
    version(tool, local?, std::env::consts::OS)?;
    supported(tool).then(|| {
        theme.control(
            "desktop-open",
            Desk::request_desktop_open,
            Some(I::Play),
            "打开",
            ButtonKind::Primary,
            cx,
        )
    })
}

impl Desk {
    pub(super) fn request_desktop_open(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(tool) = self.desktop_selected(cx).filter(|&tool| supported(tool)) else {
            return;
        };
        let m = &mut self.manager;
        let Some((_, local)) = m.installed_desktop.as_ref().filter(|(t, local)| {
            *t == tool && version(tool, local, std::env::consts::OS).is_some()
        }) else {
            m.mark(CHANGED, true);
            cx.notify();
            return;
        };
        if self.account.busy {
            m.mark("账号正在更新，请稍后再打开。", true);
            cx.notify();
            return;
        }
        m.pending = Some(Pending::OpenDesktop(Box::new(Review {
            tool,
            local: local.clone(),
            owner: self.account.profile_stamp(),
            serial: m.serial,
        })));
        m.status = None;
        self.scrolls[Page::Manage as usize].scroll_to_item(0);
        w.focus(&self.focus, cx);
        cx.notify();
    }

    pub(super) fn approve_desktop_open(&self, review: Box<Review>, cx: &App) -> Option<Work> {
        let tool = self.desktop_selected(cx)?;
        let (current, local) = self.manager.installed_desktop.as_ref()?;
        if self.account.busy
            || !supported(tool)
            || *current != tool
            || !review.current(
                tool,
                self.manager.serial,
                &self.account.profile_stamp(),
                local,
            )
        {
            return None;
        }
        Some(Work::OpenDesktop(review))
    }
}

#[cfg(feature = "ui-tests")]
pub(super) async fn exercise(
    main: AnyWindowHandle,
    desk: &Entity<Desk>,
    report: &mut crate::desk::checks::Report<'_>,
    cx: &mut AsyncApp,
) -> gpui::Result<()> {
    use super::proof::settled;
    use crate::desk::checks::key;

    for tool in [Tool::CodexDesktop, Tool::ClaudeDesktop] {
        if !supported(tool) || !cx.update(|c| desk.read(c).tools.contains(&tool)) {
            continue;
        }
        main.update(cx, |_, w, c| {
            desk.update(c, |s, c| {
                s.choose_manager_tool(tool, w, c);
                s.probe_desktop(w, c);
            })
        })?;
        settled(desk, cx).await?;
        main.update(cx, |_, w, c| -> gpui::Result<()> {
            report.test(
                desk.read(c).home_installed(tool) && !desk.read(c).manager.confirming(),
                "desktop discovery alone never approves an open request",
            )?;
            desk.update(c, |s, c| s.request_desktop_open(w, c));
            report.test(
                matches!(&desk.read(c).manager.pending, Some(Pending::OpenDesktop(r)) if r.tool == tool),
                "the manager requests a review of the detected desktop version",
            )?;
            if tool == Tool::CodexDesktop {
                report.capture("tools-desktop-open-review", w, c)?;
            }
            key("escape", w, c);
            report.test(!desk.read(c).manager.confirming() && !desk.read(c).manager.busy(),
                "escape dismisses desktop activation before dispatch")?;
            desk.update(c, |s, c| {
                s.request_desktop_open(w, c);
                s.manager.installed_desktop = None;
                s.approve_tool(w, c);
            });
            report.test(!desk.read(c).manager.busy() && desk.read(c).manager.status == Some((CHANGED, true)),
                "an inventory change invalidates the pending approval")?;
            desk.update(c, |s, c| {
                s.visit(Page::Home, w, c);
                s.home_main(tool, w, c);
            });
            Ok(())
        })??;
        settled(desk, cx).await?;
        main.update(cx, |_, w, c| -> gpui::Result<()> {
            report.test(
                matches!(&desk.read(c).manager.pending, Some(Pending::OpenDesktop(r)) if r.tool == tool),
                "home rechecks the desktop and asks before opening",
            )?;
            let before = desk.read(c).manager.serial;
            desk.update(c, |s, c| {
                s.approve_tool(w, c);
                s.approve_tool(w, c);
            });
            report.test(desk.read(c).manager.serial == before + 1,
                "repeated approval cannot enqueue two desktop activations")?;
            Ok(())
        })??;
        settled(desk, cx).await?;
        report.test(
            cx.update(|c| desk.read(c).manager.status == Some((SIMULATED, false))),
            "desktop approval reaches the synthetic host only",
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use Tool::{ClaudeDesktop, CodexDesktop};
    use inventory::Installed;

    fn mac() -> Installed {
        Installed::Bundle(xingmang_desktop_install::mac_inventory::App {
            name: "Claude",
            version: "1.2.3".into(),
            personal: false,
        })
    }

    #[test]
    fn only_verified_evidence_for_the_current_platform_can_reach_review() {
        let registered = Installed::Registered("1.2.3.4".into());
        for tool in [ClaudeDesktop, CodexDesktop] {
            assert_eq!(version(tool, &registered, "windows"), Some("1.2.3.4"));
            assert_eq!(version(tool, &registered, "macos"), None);
            assert_eq!(version(tool, &registered, "linux"), None);
            for item in [
                Installed::Missing,
                Installed::Unsigned("1.2.3.4".into()),
                Installed::Verified("1.2.3.4".into()),
                Installed::Registered("".into()),
                Installed::Registered("1.2.3.4\n".into()),
            ] {
                assert_eq!(version(tool, &item, "windows"), None);
            }
        }
        assert_eq!(version(ClaudeDesktop, &mac(), "macos"), Some("1.2.3"));
        assert_eq!(version(CodexDesktop, &mac(), "macos"), None);
        for tool in [
            Tool::WorkBuddy,
            Tool::AntigravityDesktop,
            Tool::Claude,
            Tool::Codex,
        ] {
            assert_eq!(version(tool, &registered, "windows"), None);
            assert_eq!(version(tool, &mac(), "macos"), None);
        }
    }

    #[test]
    fn approval_expires_when_tool_serial_account_version_or_location_changes() {
        let account = Arc::new(());
        let owner = Arc::downgrade(&account);
        let review = Review {
            tool: ClaudeDesktop,
            local: mac(),
            owner: owner.clone(),
            serial: 7,
        };
        assert!(review.current(ClaudeDesktop, 7, &owner, &mac()));
        assert!(!review.current(CodexDesktop, 7, &owner, &mac()));
        assert!(!review.current(ClaudeDesktop, 8, &owner, &mac()));
        assert!(!review.current(ClaudeDesktop, 7, &Arc::downgrade(&Arc::new(())), &mac()));
        let Installed::Bundle(mut updated) = mac() else {
            unreachable!()
        };
        updated.personal = true;
        assert!(!review.current(
            ClaudeDesktop,
            7,
            &owner,
            &Installed::Bundle(updated.clone())
        ));
        updated.personal = false;
        updated.version = "1.2.4".into();
        assert!(!review.current(ClaudeDesktop, 7, &owner, &Installed::Bundle(updated)));
        drop(account);
        assert!(!review.current(ClaudeDesktop, 7, &owner, &mac()));
    }

    #[test]
    fn simulated_dispatch_rechecks_cancellation_and_never_accesses_a_real_root() {
        if !supported(CodexDesktop) {
            return;
        }
        let account = Arc::new(());
        let make = || Review {
            tool: CodexDesktop,
            local: sample(CodexDesktop).unwrap(),
            owner: Arc::downgrade(&account),
            serial: 9,
        };
        let stop = Arc::new(AtomicBool::new(false));
        let root = Path::new("synthetic-unusable-path");
        assert!(matches!(
            make().run(root, CodexDesktop, &stop),
            Ok(Receipt::OpenedDesktop(CodexDesktop, SIMULATED))
        ));
        assert!(make().run(root, ClaudeDesktop, &stop).is_err());
        stop.store(true, Ordering::Release);
        assert!(matches!(
            make().run(root, CodexDesktop, &stop),
            Err(CANCELLED)
        ));
        stop.store(false, Ordering::Release);
        let stale = make();
        drop(account);
        assert!(matches!(
            stale.run(root, CodexDesktop, &stop),
            Err(CANCELLED)
        ));
    }
}
