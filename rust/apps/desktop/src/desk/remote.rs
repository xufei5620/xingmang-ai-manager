//! Offline readiness and session-local folder choices. This view owns no
//! credentials, remote transport, permissions or process-launch capability.
use super::*;
use std::cell::OnceCell;

mod folders;
mod view;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Tab {
    #[default]
    Feishu,
    Weixin,
    General,
}

impl Tab {
    const ALL: [Self; 3] = [Self::Feishu, Self::Weixin, Self::General];

    fn title(self) -> &'static str {
        match self {
            Self::Feishu => "飞书",
            Self::Weixin => "微信",
            Self::General => "通用设置",
        }
    }

    fn next(self, key: &str) -> Option<Self> {
        let count = Self::ALL.len();
        Some(match key {
            "right" | "down" => Self::ALL[(self as usize + 1) % count],
            "left" | "up" => Self::ALL[(self as usize + count - 1) % count],
            "home" => Self::Feishu,
            "end" => Self::General,
            _ => return None,
        })
    }
}

#[derive(Default)]
pub(super) struct Remote {
    tab: Tab,
    focus: OnceCell<[FocusHandle; Tab::ALL.len()]>,
    folders: folders::Choices,
    picking: Option<Arc<()>>,
    problem: Option<&'static str>,
    guide: bool,
}

#[derive(Clone, Copy)]
enum FolderChoice {
    Select(folders::Id),
    Remove(folders::Id),
    Clear,
}

impl Remote {
    pub(super) fn leave(&mut self) {
        self.picking = None;
        self.guide = false;
        self.tab = Tab::default();
    }

    fn handle(&self, tab: Tab, cx: &App) -> &FocusHandle {
        &self
            .focus
            .get_or_init(|| std::array::from_fn(|_| cx.focus_handle()))[tab as usize]
    }

    fn accepts_picker(&self, tag: &Arc<()>) -> bool {
        self.tab == Tab::General
            && self
                .picking
                .as_ref()
                .is_some_and(|ticket| Arc::ptr_eq(ticket, tag))
    }

    fn finish_picker(
        &mut self,
        tag: &Arc<()>,
        result: Result<Option<folders::Folder>, &'static str>,
    ) {
        if !self.accepts_picker(tag) {
            return;
        }
        self.picking = None;
        self.problem = match result {
            Ok(Some(folder)) => self.folders.add(folder).err(),
            Ok(None) => None,
            Err(message) => Some(message),
        };
    }
}

impl Desk {
    fn remote_active(&self) -> bool {
        self.nav.page() == Page::Remote && !self.drawer && self.command.active.is_none()
    }

    fn remote_tab(&mut self, tab: Tab, w: &mut Window, cx: &mut Context<Self>) {
        if !self.remote_active() {
            return;
        }
        if self.remote.tab != tab {
            self.remote.tab = tab;
            self.remote.picking = None;
        }
        w.focus(self.remote.handle(tab, cx), cx);
        cx.notify();
    }

    fn pick_remote_folder(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.remote_active()
            || self.remote.tab != Tab::General
            || self.remote.picking.is_some()
            || self.remote.folders.items.len() >= folders::MAX
        {
            return;
        }
        let tag = Arc::new(());
        self.remote.picking = Some(tag.clone());
        self.remote.problem = None;
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("预选项目文件夹".into()),
        });
        cx.spawn_in(w, async move |this, cx| {
            let result = match picker.await {
                Ok(Ok(Some(mut paths))) if paths.len() == 1 => {
                    // A dialog can outlive this page. Ignore a stale choice
                    // before requesting any metadata and after the I/O.
                    let current = this.update_in(cx, |s, _, _| {
                        s.nav.page() == Page::Remote && s.remote.accepts_picker(&tag)
                    });
                    if !matches!(current, Ok(true)) {
                        return;
                    }
                    let path = paths.remove(0);
                    cx.background_executor()
                        .spawn(async move { folders::Folder::inspect(path) })
                        .await
                        .map(Some)
                }
                Ok(Ok(None)) => Ok(None),
                Ok(Ok(Some(paths))) if paths.is_empty() => Ok(None),
                _ => Err("无法完成选择，请重试或改选其他项目。"),
            };
            let _ = this.update_in(cx, |s, _, c| {
                if s.nav.page() == Page::Remote {
                    s.remote.finish_picker(&tag, result);
                    c.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn remote_choice(&mut self, choice: FolderChoice, cx: &mut Context<Self>) {
        if !self.remote_active() || self.remote.tab != Tab::General || self.remote.picking.is_some()
        {
            return;
        }
        let folders = &mut self.remote.folders;
        match choice {
            FolderChoice::Select(id) => folders.select(id),
            FolderChoice::Remove(id) => folders.remove(id),
            FolderChoice::Clear => *folders = folders::Choices::default(),
        }
        self.remote.problem = None;
        cx.notify();
    }

    pub(super) fn remote_page(&self, width: f32, cx: &Context<Self>) -> Div {
        view::page(self, width, cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tabs_wrap_and_only_consume_navigation_keys() {
        assert_eq!(Tab::default(), Tab::Feishu);
        assert_eq!(Tab::Feishu.next("right"), Some(Tab::Weixin));
        assert_eq!(Tab::Weixin.next("down"), Some(Tab::General));
        assert_eq!(Tab::General.next("right"), Some(Tab::Feishu));
        assert_eq!(Tab::Feishu.next("left"), Some(Tab::General));
        assert_eq!(Tab::Weixin.next("up"), Some(Tab::Feishu));
        assert_eq!(Tab::General.next("home"), Some(Tab::Feishu));
        assert_eq!(Tab::Weixin.next("end"), Some(Tab::General));
        assert_eq!(Tab::Weixin.next("tab"), None);
    }

    #[test]
    fn cancelled_and_late_choices_preserve_local_selection() {
        let ticket = Arc::new(());
        let mut remote = Remote {
            tab: Tab::General,
            picking: Some(ticket.clone()),
            ..Default::default()
        };
        let folder = |id| folders::Folder {
            id: (0, id),
            path: format!("test-{id}").into(),
        };
        remote.finish_picker(&ticket, Ok(Some(folder(1))));
        remote.picking = Some(Arc::new(()));
        remote.finish_picker(&ticket, Err("旧错误"));
        assert!(remote.problem.is_none());
        let second = remote.picking.clone().unwrap();
        remote.finish_picker(&second, Ok(None));
        assert_eq!(remote.folders.current, Some((0, 1)));
        remote.picking = Some(second.clone());
        remote.leave();
        remote.tab = Tab::General;
        remote.finish_picker(&second, Ok(Some(folder(2))));
        assert_eq!(remote.folders.items.len(), 1);
        assert_eq!(remote.folders.current, Some((0, 1)));
    }
}
