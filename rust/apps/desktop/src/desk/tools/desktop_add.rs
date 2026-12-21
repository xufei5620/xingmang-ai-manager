//! A receipt is sufficient for inspection only. Every deployment requires a
//! second user action bound to the same account and the same visible bytes.
use super::first_install::Mode;
use super::*;
use desktop_source::production_enabled;
use distribution::desktop_sources::Source;
use xingmang_account_service::installation::Installation;
use xingmang_desktop_install::first_install as native;

#[derive(Clone)]
pub(super) struct Confirmation {
    pub review: desktop_source::Review,
    pub verified: official::Receipt,
}

pub(super) struct Job {
    confirmation: Confirmation,
    session: Installation,
    pub gate: Arc<native::Gate>,
}

pub(super) fn completion(source: Source) -> &'static str {
    match source {
        Source::Official => "已从官网安装并复检本机版本。未写入中转地址或密钥。",
        Source::Bucket => "已从星芒下载源安装并复检本机版本。未写入中转地址或密钥。",
        Source::StaleBucket => "已从星芒备用清单安装并复检本机版本。未写入中转地址或密钥。",
        Source::Winget(_) => "来源无法确认，请重新检测本机。",
    }
}

impl Desk {
    pub(super) fn current_desktop_package(&self) -> Option<&official::Receipt> {
        let item = self.manager.verified.as_ref()?;
        (item.review.current(self) && item.review.accepts(&item.verified)).then_some(&item.verified)
    }

    pub(super) fn add_mode(&self) -> Mode {
        let m = &self.manager;
        if !native::supported(m.tool) {
            return Mode::Unavailable;
        }
        if let Some((tool, item)) = &m.installed_desktop
            && *tool == m.tool
            && item != &inventory::Installed::Missing
        {
            return Mode::Occupied;
        }
        if !production_enabled() || !self.account.connected() {
            return Mode::Preview;
        }
        if self.account.profile().is_none() {
            return Mode::NeedAccount;
        }
        if !matches!(m.installed_desktop,Some((t,inventory::Installed::Missing)) if t==m.tool) {
            return Mode::NeedProbe;
        }
        if self.current_desktop_package().is_none() {
            return Mode::NeedPackage;
        }
        Mode::Ready
    }

    pub(super) fn request_desktop_add(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.desktop_action(cx).is_none() || self.add_mode() != Mode::Ready {
            return;
        }
        let Some(item) = self.manager.verified.clone() else {
            return;
        };
        self.manager.pending = Some(Pending::AddDesktop(item));
        self.scrolls[Page::Manage as usize].scroll_to_item(0);
        w.focus(&self.focus, cx);
        cx.notify();
    }
    pub(super) fn prepare_desktop_add(&self, item: Confirmation, cx: &App) -> Option<Work> {
        if self.desktop_action(cx).is_none()
            || self.add_mode() != Mode::Ready
            || !item.review.current(self)
            || self.current_desktop_package() != Some(&item.verified)
        {
            return None;
        }
        let (session, _, true) = self.account.installation()? else {
            return None;
        };
        Some(Work::AddDesktop(Box::new(Job {
            confirmation: item,
            session,
            gate: Arc::default(),
        })))
    }
}

impl Job {
    pub(super) fn source_label(&self) -> &'static str {
        desktop_source::source_label(self.confirmation.verified.source)
    }

    pub(super) fn run(
        &self,
        root: &Path,
        tool: Tool,
        stop: &AtomicBool,
        package: &Mutex<official::Stage>,
    ) -> Result<Receipt> {
        if !production_enabled() || tool != self.confirmation.review.tool {
            return Err("预览模式不会安装桌面应用。");
        }
        if !self
            .confirmation
            .review
            .accepts(&self.confirmation.verified)
        {
            return Err(desktop_source::CHANGED);
        }
        let live = || self.confirmation.review.owner.strong_count() != 0 && self.session.current();
        let authorize = || {
            if stop.load(Ordering::Acquire) {
                return Err(native::CANCELLED);
            }
            if !live() {
                return Err("账号已变化，请重新登录并确认安装。");
            }
            match self.session.eligibility() {
                _ if stop.load(Ordering::Acquire) => Err(native::CANCELLED),
                Eligibility::Allowed if live() => Ok(()),
                Eligibility::Empty => Err("当前账号没有可用余额或有效订阅，请充值后再安装。"),
                _ => Err("暂时无法确认当前账号的安装资格，请稍后重试。"),
            }
        };
        let request = native::Request {
            tool,
            root,
            verified: &self.confirmation.verified,
            gate: &self.gate,
            stop,
        };
        let progress = |stage| {
            if let Ok(mut current) = package.lock() {
                *current = stage;
            }
        };
        let outcome = match self.confirmation.verified.source {
            Source::Official => request.run(authorize, progress),
            Source::Bucket | Source::StaleBucket if desktop::bucket_supported(tool) => {
                request.run_with_bucket(&install::Broker(&self.session), authorize, progress)
            }
            _ => Err(desktop_source::CHANGED),
        }?;
        Ok(Receipt::AddedDesktop(
            tool,
            self.confirmation.verified.source,
            outcome,
        ))
    }
}
