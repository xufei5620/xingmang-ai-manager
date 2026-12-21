//! The workbench never takes a path from the library view. The only source
//! and destination paths come from the native dialogs in events.rs.
use super::*;
use state::{Scope, Stores, current, parse_tags};
use std::{
    path::{Path, PathBuf},
    sync::Weak,
    time::Duration,
};
use xingmang_account_core::{AccountId, Realm};
use xingmang_media::Picture;
use xingmang_storage::{
    asset_library::{
        Asset, AssetLibrary, Metadata, Page as AssetPage, Query, References, Sort, Source, Usage,
        View,
    },
    project_center::ProjectCenter,
};

mod events;
mod jobs;
#[cfg(feature = "ui-tests")]
mod probe;
mod state;
#[cfg(test)]
mod tests;
mod view;

#[cfg(feature = "ui-tests")]
pub(super) use probe::exercise;

type Outcome<T> = std::result::Result<T, &'static str>;
const STALE: &str = "账号或素材已变化，请刷新后再试。";
const UNAVAILABLE: &str = "无法打开当前账号的素材库，请检查本地保存位置。";
const SAMPLE_ONLY: &str = "离线练习只使用示例图片。";
const PAGE_SIZE: usize = 12;

#[derive(Clone, Copy)]
enum AssetAction {
    Refresh,
    Import,
    Example,
    Search,
    Clear,
    View(View),
    Sort(Sort),
    Source(Option<Source>),
    Tag(usize),
    ClearTag,
    SamePrompt,
    SameRun,
    SameNode,
    Previous,
    Next,
    Select(usize),
    ClosePreview,
    Favorite(usize),
    SaveName,
    SaveTags,
    Restore(usize),
    CopyToProject(usize),
    Back,
    Export,
}

pub(super) struct Assets {
    open: bool,
    scope: Option<Scope>,
    stores: Option<Arc<Stores>>,
    // Workers only get a weak request. Replacing it invalidates late native
    // dialog results, delayed searches and preview callbacks independently of login.
    request: Arc<()>,
    writers: usize,
    submitted: bool,
    picking: bool,
    debounce: Option<Task<()>>,
    query: Query,
    page: Option<AssetPage>,
    selected: Option<usize>,
    thumbnails: Vec<Option<Arc<RenderImage>>>,
    preview: Option<Arc<RenderImage>>,
    usage: Option<Usage>,
    usage_loading: bool,
    projects: Vec<(String, String)>,
    search: Entity<InputState>,
    name: Entity<InputState>,
    tags: Entity<InputState>,
    _subscription: Subscription,
    busy: Option<&'static str>,
    message: Option<&'static str>,
    list_offset: Point<Pixels>,
}

impl Desk {
    fn asset_scope(&self) -> Scope {
        if let Some((account, login)) = self.canvas_session() {
            Scope {
                account: Some(account),
                login,
                practice: false,
            }
        } else {
            Scope {
                account: self.account.profile().map(|p| p.account),
                login: self.account.profile_stamp(),
                practice: true,
            }
        }
    }

    fn owns_asset_request(&self, ticket: &Weak<()>) -> bool {
        current(&self.assets.request, ticket) && self.assets.current(&self.asset_scope())
    }

    /// Bind a single observation and import budget to the actual login. The
    /// generation worker must obtain its paid-save capability before submission.
    pub(super) fn asset_library(
        &mut self,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Outcome<AssetLibrary> {
        self.sync_assets(w, cx);
        if self.assets.scope.is_none() {
            self.assets.scope = Some(self.asset_scope());
        }
        let scope = self.assets.scope.as_ref().ok_or(STALE)?;
        if scope.practice || !scope.matches(&self.asset_scope()) {
            return Err(STALE);
        }
        if self.assets.stores.is_none() {
            self.assets.stores = Some(Arc::new(Stores::account(scope)?));
        }
        Ok(self
            .assets
            .stores
            .as_ref()
            .ok_or(UNAVAILABLE)?
            .library
            .clone())
    }

    pub(super) fn sync_assets(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(previous) = &self.assets.scope else {
            return;
        };
        let scope = self.asset_scope();
        if previous.matches(&scope) {
            return;
        }
        // Replace the input entities as well. Clearing text alone would leave
        // the preceding account's names and tags in the editor's undo stack.
        self.assets.clear_page(w);
        let mut next = Assets::new(w, cx);
        next.writers = self.assets.writers;
        next.open = self.assets.open;
        next.scope = Some(scope);
        self.assets = next;
        if self.assets.open {
            w.focus(&self.focus, cx);
            self.load_assets(None, w, cx);
        }
        cx.notify();
    }

    pub(super) fn open_assets(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.nav.page() != Page::Create || self.composing(cx) || self.assets.open {
            return;
        }
        self.leave_images(w, cx);
        self.leave_movie(w, cx);
        self.leave_story(w, cx);
        self.leave_chat(w, cx);
        self.sync_assets(w, cx);
        self.assets.scope = Some(self.asset_scope());
        self.assets.open = true;
        self.scrolls[Page::Create as usize].set_offset(Point::default());
        w.focus(&self.focus, cx);
        if self.assets.busy.is_none() {
            self.load_assets(None, w, cx);
        }
        cx.notify();
    }

    pub(super) fn leave_assets(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.assets.open {
            return;
        }
        self.assets.open = false;
        self.assets.debounce = None;
        self.assets.clear_page(w);
        // An already submitted save finishes under its original login guard.
        // A picker that has not returned yet does not count as a submission.
        if !self.assets.submitted {
            self.assets.cancel_request();
        }
        self.scrolls[Page::Create as usize].set_offset(Point::default());
        w.focus(&self.focus, cx);
        cx.notify();
    }
}
