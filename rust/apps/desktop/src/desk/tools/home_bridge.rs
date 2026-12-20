//! Home uses the same reviews as the manager. An entry on PATH, a package
//! receipt or a past inventory result can never authorize a launch or install.
use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    Launch,
    Inspect,
    Install,
    Probe { offer_package: bool },
}

fn primary(tool: Tool, installed: bool, evidence: Option<Evidence>) -> Action {
    let review = matches!(evidence, Some(Evidence::Found | Evidence::Unconfirmed));
    if TOOLS_MANAGED.contains(&tool) {
        if installed {
            Action::Launch
        } else if review {
            Action::Inspect
        } else {
            Action::Install
        }
    } else {
        Action::Probe {
            offer_package: tool != Tool::WorkBuddy && !review && !installed,
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum FollowUp {
    Folder(Tool),
    Desktop(Tool, bool),
    OpenDesktop(Tool),
}

fn confirmed(local: &inventory::Installed) -> bool {
    use inventory::Installed::*;
    matches!(local, Registered(_) | Verified(_) | Bundle(_))
}

impl Manager {
    pub(super) fn record_desktop(&mut self, tool: Tool, local: inventory::Installed) {
        // Keep only a display bit across pages. A missing result must always
        // be obtained again before the manager can offer a first install.
        self.home_desktops[tool as usize] = confirmed(&local);
        self.installed_desktop = Some((tool, local));
    }
}

impl Desk {
    pub(in crate::desk) fn home_installed(&self, t: Tool) -> bool {
        self.tools.contains(&t)
            && if TOOLS_MANAGED.contains(&t) {
                self.manager.finished.iter().any(|(tool, _)| *tool == t)
            } else {
                self.manager.home_desktops[t as usize]
            }
    }

    fn home_cli_can_request_launch(&self, t: Tool) -> bool {
        TOOLS_MANAGED.contains(&t)
            && self.home_installed(t)
            && !self.manager.returned.contains(&t.into())
    }

    pub(in crate::desk) fn home_cli_online(&self, t: Tool) -> bool {
        self.home_cli_can_request_launch(t)
            && self.account.connected()
            && !cfg!(feature = "ui-tests")
            && distribution::launch::supported()
    }

    pub(in crate::desk) fn home_cli_trial(&self, t: Tool) -> bool {
        self.home_cli_can_request_launch(t) && !self.account.connected()
    }

    fn home_select(&mut self, t: Tool, w: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.nav.page() != Page::Home
            || self.composing(cx)
            || !self.tools.contains(&t)
            || !managed(t)
            || self.manager.confirming()
            || self.manager.composing(cx)
        {
            return false;
        }
        self.run(Target::Manage(t), w, cx);
        self.desktop_selected(cx) == Some(t)
    }

    pub(in crate::desk) fn home_more(&mut self, t: Tool, w: &mut Window, cx: &mut Context<Self>) {
        self.home_select(t, w, cx);
    }

    pub(in crate::desk) fn home_main(&mut self, t: Tool, w: &mut Window, cx: &mut Context<Self>) {
        let evidence = self.scan.as_ref().map(|s| s.tool(t));
        let installed = self.home_installed(t);
        // A stale negative must never offer a first install; a fresh probe
        // is required before acting on a previous session's hint.
        if self.scan.as_ref().is_some_and(Detection::is_cached) && !installed {
            self.detect(w, cx);
            self.notice = Some("正在重新检测本机，请在检测完成后再选择工具。");
            return;
        }
        let action = primary(t, installed, evidence);
        if !self.home_select(t, w, cx) {
            return;
        }
        match action {
            Action::Launch => self.request_cli(w, cx),
            Action::Inspect if evidence == Some(Evidence::Unconfirmed) => self
                .manager
                .mark("尚未确认安装状态。请重新检测，或复检预览区的版本。", true),
            Action::Inspect => self.manager.mark(
                "已发现程序入口。请核对配置，或复检预览区的版本后再打开。",
                false,
            ),
            Action::Install if self.scanning() => {
                self.manager
                    .mark("正在检测本机，请等检测完成后再安装。", false);
            }
            Action::Install => match distribution::package_for(t, self.manager.channel) {
                Err(reason) => self.manager.mark(reason, true),
                Ok(_) => self.request_official(w, cx),
            },
            Action::Probe { offer_package } => {
                if t != Tool::WorkBuddy && desktop::current(t).is_none() {
                    self.manager
                        .mark("当前系统暂不支持检测或安装此应用。", true);
                } else {
                    let offer_package = offer_package && !self.scanning();
                    self.probe_desktop(w, cx);
                    if let Some(job) = &mut self.manager.active
                        && job.status == Activity::LocalDesktop
                    {
                        job.home = Some(if installed && desktop_open::supported(t) {
                            FollowUp::OpenDesktop(t)
                        } else {
                            FollowUp::Desktop(t, offer_package)
                        });
                    }
                }
            }
        }
        cx.notify();
    }

    pub(in crate::desk) fn home_folder(&mut self, t: Tool, w: &mut Window, cx: &mut Context<Self>) {
        if !self.home_cli_online(t) || !self.home_select(t, w, cx) {
            return;
        }
        self.request_cli(w, cx);
        if let Some(job) = &mut self.manager.active
            && job.status == Activity::Project
        {
            job.home = Some(FollowUp::Folder(t));
        }
    }

    pub(super) fn finish_home_action(
        &mut self,
        next: FollowUp,
        job: &Active,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // finish_tool already checked the serial and removed this exact job.
        // Never carry the user's click across navigation or account changes.
        if self.nav.page() != Page::Manage
            || job.cancel.load(Ordering::Acquire)
            || !job.stamp.ptr_eq(&self.account.profile_stamp())
            || self.manager.busy()
            || self.manager.composing(cx)
            || self.manager.status.is_some()
        {
            return;
        }
        match next {
            FollowUp::Folder(t)
                if self.manager.tool == t
                    && job.status == Activity::Project
                    && self.home_cli_online(t)
                    && matches!(self.manager.pending, Some(Pending::Location(_))) =>
            {
                self.choose_existing(w, cx);
            }
            FollowUp::OpenDesktop(t)
                if job.status == Activity::LocalDesktop && self.desktop_selected(cx) == Some(t) =>
            {
                // Even a fresh probe can only offer a review, never activate
                // an application or turn a failed launch into an install.
                self.request_desktop_open(w, cx);
            }
            FollowUp::Desktop(t, offer_package)
                if job.status == Activity::LocalDesktop && self.desktop_selected(cx) == Some(t) =>
            {
                let m = &mut self.manager;
                if m.home_desktops[t as usize] {
                    let note = if desktop_open::supported(t) {
                        "已检测到桌面应用。核对下方版本后，可点「打开」。"
                    } else {
                        "已检测到桌面应用。暂不支持在这里打开，请从系统启动。可在下方核对配置。"
                    };
                    m.mark(note, false);
                } else if offer_package
                    && t != Tool::WorkBuddy
                    && matches!(m.installed_desktop, Some((tool, inventory::Installed::Missing)) if tool == t)
                {
                    // Only opens the package review. The verified package and
                    // a separate, account-bound install approval are still required.
                    self.request_package(w, cx);
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_entry_alone_never_installs_or_launches() {
        for tool in TOOLS_MANAGED {
            for evidence in [Evidence::Found, Evidence::Unconfirmed] {
                assert_eq!(primary(*tool, false, Some(evidence)), Action::Inspect);
                assert_eq!(primary(*tool, true, Some(evidence)), Action::Launch);
            }
            for evidence in [None, Some(Evidence::NotDetected)] {
                assert_eq!(primary(*tool, false, evidence), Action::Install);
                assert_eq!(primary(*tool, true, evidence), Action::Launch);
            }
        }
    }

    #[test]
    fn only_an_explicit_first_install_can_offer_package_review_after_a_probe() {
        for tool in [
            Tool::CodexDesktop,
            Tool::ClaudeDesktop,
            Tool::AntigravityDesktop,
            Tool::WorkBuddy,
        ] {
            for installed in [false, true] {
                for (evidence, may_offer) in [
                    (None, true),
                    (Some(Evidence::NotDetected), true),
                    (Some(Evidence::Unconfirmed), false),
                    (Some(Evidence::Found), false),
                ] {
                    assert_eq!(
                        primary(tool, installed, evidence),
                        Action::Probe {
                            offer_package: !installed && may_offer && tool != Tool::WorkBuddy,
                        }
                    );
                }
            }
        }
    }

    #[test]
    fn unverified_files_are_not_installations() {
        use inventory::Installed::*;
        assert!(!confirmed(&Missing));
        assert!(!confirmed(&Unsigned("1.2".into())));
        assert!(confirmed(&Verified("1.2".into())));
        assert!(confirmed(&Registered("1.2".into())));
    }
}
