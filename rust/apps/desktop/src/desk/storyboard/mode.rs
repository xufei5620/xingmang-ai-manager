//! A sample account is kept only in memory and uses a private temporary
//! directory. Never fall back to a sample after a live account error.
use super::*;
use xingmang_account_service::{Client, Login, Session as LoginSession, video::Videos};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Access {
    Practice,
    Live,
    Guest,
    Unsupported,
}

#[derive(Clone)]
pub(super) struct Scope {
    access: Access,
    owner: Option<AccountId>,
    marker: Weak<()>,
}

impl Scope {
    pub(super) fn practice(marker: Weak<()>, owner: Option<AccountId>) -> Self {
        let access = if owner.is_some_and(|o| !o.realm().supports_video()) {
            Access::Unsupported
        } else {
            Access::Practice
        };
        Self {
            access,
            owner,
            marker,
        }
    }

    fn live(marker: Weak<()>, owner: AccountId) -> Self {
        let access = if owner.realm().supports_video() {
            Access::Live
        } else {
            Access::Unsupported
        };
        Self {
            access,
            owner: Some(owner),
            marker,
        }
    }

    pub(super) fn matches(&self, other: &Self) -> bool {
        self.owner == other.owner
            && self.access == other.access
            && self.marker.ptr_eq(&other.marker)
            && self.marker.strong_count() > 0
    }

    fn check(&self) -> Outcome<()> {
        if self.marker.strong_count() == 0 {
            return Err(STALE.into());
        }
        match self.access {
            Access::Live | Access::Practice => Ok(()),
            Access::Guest => Err("请先登录星芒账号再使用分镜工作台。".into()),
            Access::Unsupported => Err("当前账号不支持视频分镜，已有工程仍保留。".into()),
        }
    }
}

pub(super) struct Stores {
    pub(super) projects: StoryboardStore,
    pub(super) videos: VideoLibrary,
    pub(super) tasks: VideoTaskStore,
    pub(super) sources: AssetLibrary,
    pub(super) chat: Chat,
    marker: Weak<()>,
    // Keep the synthetic login and its files alive until the last worker exits.
    sample: Option<(LoginSession, tempfile::TempDir)>,
}

impl Stores {
    pub(super) fn open(scope: Scope, online: Option<(Chat, AssetLibrary)>) -> Outcome<Self> {
        scope.check()?;
        let marker = scope.marker;
        let (chat, sources, base, sample) = match (scope.access, online) {
            (Access::Practice, None) => {
                let Login::Verified(session) = Client::sample(Realm::Xingmang)
                    .login("preview", "example", true)
                    .map_err(|_| UNAVAILABLE)?
                else {
                    return Err(UNAVAILABLE.into());
                };
                let chat = session.chat().map_err(|_| UNAVAILABLE)?;
                let temp = tempfile::Builder::new()
                    .prefix("xingmang-story-practice-")
                    .tempdir()
                    .map_err(|_| UNAVAILABLE)?;
                let base = temp.path().to_owned();
                let login = marker.clone();
                let sources =
                    AssetLibrary::new(&base, chat.account(), move || login.strong_count() > 0);
                (chat, sources, base, Some((session, temp)))
            }
            (Access::Live, Some((chat, sources)))
                if cfg!(all(
                    feature = "online-account",
                    not(any(test, feature = "ui-tests"))
                )) && Some(chat.account()) == scope.owner
                    && sources.account() == chat.account()
                    && chat.current() =>
            {
                let base = dirs::data_local_dir()
                    .filter(|p| p.is_absolute())
                    .ok_or(UNAVAILABLE)?;
                (chat, sources, base, None)
            }
            _ => return Err(STALE.into()),
        };
        let owner = chat.account();
        let guard = || {
            let login = marker.clone();
            let watch = chat.clone();
            move || login.strong_count() > 0 && watch.current()
        };
        let projects = StoryboardStore::new(&base, owner, guard());
        let videos = VideoLibrary::new(&base, owner, guard());
        let tasks = VideoTaskStore::new(&base, owner, guard());
        Ok(Self {
            projects,
            videos,
            tasks,
            sources,
            chat,
            marker,
            sample,
        })
    }

    pub(super) fn current(&self) -> bool {
        self.marker.strong_count() > 0 && self.chat.current()
    }

    pub(super) fn practice(&self) -> bool {
        self.sample.is_some()
    }

    pub(super) fn video_service(&self, id: &str) -> Videos {
        Videos::new(
            self.chat.clone(),
            self.videos.clone(),
            self.tasks.clone(),
            Some(xingmang_storage::storyboard::video_project_id(id)),
        )
        .with_sources(self.sources.clone())
    }
}

impl Session {
    pub(super) fn supported(&self) -> bool {
        self.scope.as_ref().is_some_and(|s| s.check().is_ok())
    }

    pub(super) fn offline(&self) -> bool {
        self.scope
            .as_ref()
            .is_none_or(|s| s.access == Access::Practice)
    }

    pub(super) fn account(&self) -> Option<AccountId> {
        self.scope
            .as_ref()
            .filter(|s| s.access == Access::Live)?
            .owner
    }

    pub(super) fn stores(&self) -> Outcome<Arc<Stores>> {
        let scope = self.scope.as_ref().ok_or(STALE)?;
        scope.check()?;
        self.stores
            .as_ref()
            .filter(|s| {
                s.current()
                    && s.marker.ptr_eq(&scope.marker)
                    && s.practice() == self.offline()
                    && (s.practice() || Some(s.projects.account()) == self.account())
            })
            .cloned()
            .ok_or_else(|| STALE.into())
    }
}

impl Desk {
    pub(super) fn story_scope(&self) -> Scope {
        if let Some((owner, marker)) = self.canvas_session() {
            Scope::live(marker, owner)
        } else if self.account.connected() {
            Scope {
                access: Access::Guest,
                owner: None,
                marker: self.account.profile_stamp(),
            }
        } else {
            Scope::practice(
                self.account.profile_stamp(),
                self.account.profile().map(|p| p.account),
            )
        }
    }

    pub(super) fn load_story(&mut self, w: &mut Window, cx: &mut Context<Self>) -> Outcome<()> {
        let scope = self.storyboard.scope.clone().ok_or(STALE)?;
        scope.check()?;
        let online = if let Some(owner) = self.storyboard.account() {
            let chat = self
                .account
                .chat_service()
                .filter(|client| client.account() == owner && client.current())
                .ok_or(STALE)?;
            let library = self.asset_library(w, cx)?;
            Some((chat, library))
        } else {
            None
        };
        let stamp = self.storyboard.stamp.clone();
        let operation = self.storyboard.begin("正在打开视频工程", false);
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    let stores = Arc::new(Stores::open(scope, online)?);
                    let home = stores.home(None, false)?;
                    Ok::<_, String>((stores, home))
                })
                .await;
            let _ = this.update_in(cx, |d, w, c| {
                if !d.finish_story_work(&stamp, &operation) {
                    return;
                }
                match result {
                    Ok((stores, home)) => {
                        d.storyboard.stores = Some(stores);
                        d.install_story(home, w, c);
                        d.refresh_story_models(w, c);
                    }
                    Err(error) => d.storyboard.fail(error),
                }
                c.notify();
            });
        })
        .detach();
        Ok(())
    }
}
