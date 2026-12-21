use super::*;

#[derive(Clone)]
pub(super) struct Scope {
    pub account: Option<AccountId>,
    pub login: Weak<()>,
    pub practice: bool,
}

impl Scope {
    pub fn matches(&self, next: &Self) -> bool {
        self.account == next.account
            && self.practice == next.practice
            && self.login.ptr_eq(&next.login)
            && self.login.strong_count() != 0
    }
}

pub(super) struct Stores {
    pub login: Weak<()>,
    pub library: AssetLibrary,
    pub projects: ProjectCenter,
    // The last worker holds the directory alive until it releases its files.
    pub temporary: Option<tempfile::TempDir>,
}

impl Stores {
    pub fn at(scope: &Scope, base: &Path, temporary: Option<tempfile::TempDir>) -> Outcome<Self> {
        if !base.is_absolute()
            || !scope.matches(scope)
            || scope.practice != temporary.is_some()
            || temporary.as_ref().is_some_and(|dir| dir.path() != base)
        {
            return Err(UNAVAILABLE);
        }
        let owner = if scope.practice {
            scope.account.or_else(|| AccountId::new(Realm::Xingmang, 1))
        } else {
            scope.account
        }
        .ok_or(STALE)?;
        let login = scope.login.clone();
        let projects = scope.login.clone();
        Ok(Self {
            login: scope.login.clone(),
            library: AssetLibrary::new(base, owner, move || login.strong_count() != 0),
            projects: ProjectCenter::new(base, owner, move || projects.strong_count() != 0),
            temporary,
        })
    }

    pub fn account(scope: &Scope) -> Outcome<Self> {
        // Mirror the canvas project host. A test build or practice login must
        // never discover an installed account's storage, even via a fallback.
        if scope.practice
            || !cfg!(all(
                feature = "online-account",
                not(any(test, feature = "ui-tests"))
            ))
        {
            return Err(UNAVAILABLE);
        }
        let base = dirs::data_local_dir().ok_or(UNAVAILABLE)?;
        Self::at(scope, &base, None)
    }

    pub fn practice(scope: &Scope) -> Outcome<Self> {
        if !scope.practice || !scope.matches(scope) {
            return Err(STALE);
        }
        let temp = tempfile::Builder::new()
            .prefix("xingmang-library-practice-")
            .tempdir()
            .map_err(|_| "无法创建练习用的临时素材库。")?;
        let base = temp.path().to_owned();
        Self::at(scope, &base, Some(temp))
    }

    pub fn permit_dialog(&self) -> Outcome<()> {
        if self.login.strong_count() == 0 {
            Err(STALE)
        } else if self.temporary.is_some() || cfg!(any(test, feature = "ui-tests")) {
            Err(SAMPLE_ONLY)
        } else {
            Ok(())
        }
    }
}

pub(super) fn current(request: &Arc<()>, ticket: &Weak<()>) -> bool {
    Arc::downgrade(request).ptr_eq(ticket)
}

pub(super) fn parse_tags(text: &str) -> Vec<String> {
    text.split([',', '，'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

impl Assets {
    pub(in crate::desk) fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let search = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("搜索名称、描述或标签")
                .validate(|s, _| s.encode_utf16().count() <= 128)
        });
        let name = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("作品名称")
                .validate(|s, _| s.encode_utf16().count() <= 120)
        });
        let tags = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("多个标签用逗号分隔")
                .validate(|s, _| s.encode_utf16().count() <= 512)
        });
        let subscription = cx.subscribe_in(&search, w, |desk, input, event, w, c| {
            if &desk.assets.search == input
                && desk.assets.open
                && matches!(event, InputEvent::Change)
                && !input.read(c).is_composing()
            {
                desk.schedule_asset_search(w, c);
            }
        });
        Self {
            open: false,
            scope: None,
            stores: None,
            request: Arc::new(()),
            writers: 0,
            submitted: false,
            picking: false,
            debounce: None,
            query: Query {
                limit: PAGE_SIZE,
                ..Default::default()
            },
            page: None,
            selected: None,
            thumbnails: Vec::new(),
            preview: None,
            usage: None,
            usage_loading: false,
            projects: Vec::new(),
            search,
            name,
            tags,
            _subscription: subscription,
            busy: None,
            message: None,
            list_offset: Point::default(),
        }
    }

    pub(in crate::desk) fn is_open(&self) -> bool {
        self.open
    }

    pub(in crate::desk) fn composing(&self, cx: &App) -> bool {
        self.open
            && [&self.search, &self.name, &self.tags]
                .iter()
                .any(|f| f.read(cx).is_composing())
    }

    pub(in crate::desk) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.open
            && [&self.search, &self.name, &self.tags]
                .iter()
                .any(|f| f.read(cx).focus_handle(cx).is_focused(w))
    }

    pub(in crate::desk) fn writing(&self) -> bool {
        self.writers > 0
    }

    pub(super) fn current(&self, scope: &Scope) -> bool {
        self.scope.as_ref().is_some_and(|s| s.matches(scope))
    }

    pub(super) fn offline(&self) -> bool {
        self.scope.as_ref().is_none_or(|s| s.practice)
    }

    pub(super) fn begin(&mut self, busy: &'static str) -> Weak<()> {
        self.request = Arc::new(());
        self.picking = false;
        self.usage_loading = false;
        self.message = None;
        self.busy = Some(busy);
        Arc::downgrade(&self.request)
    }

    pub(super) fn cancel_request(&mut self) {
        self.request = Arc::new(());
        self.picking = false;
        self.usage_loading = false;
        self.busy = None;
    }

    pub(super) fn get(&self, index: usize) -> Outcome<&Asset> {
        self.page
            .as_ref()
            .and_then(|p| p.items.get(index))
            .ok_or(STALE)
    }

    pub(super) fn chosen(&self) -> Outcome<&Asset> {
        self.get(self.selected.ok_or(STALE)?)
    }

    pub(super) fn unselect(&mut self) {
        self.selected = None;
        self.preview = None;
        self.usage = None;
        self.usage_loading = false;
    }

    pub(super) fn clear_page(&mut self, w: &mut Window) {
        self.clear_except(w, &[]);
    }

    pub(super) fn clear_except(&mut self, w: &mut Window, keep: &[Option<Arc<RenderImage>>]) {
        self.unselect();
        self.page = None;
        self.projects.clear();
        for image in self.thumbnails.drain(..).flatten() {
            if !keep.iter().flatten().any(|next| Arc::ptr_eq(next, &image)) {
                let _ = w.drop_image(image);
            }
        }
    }

    pub(super) fn select(
        &mut self,
        index: usize,
        previous: Option<&Asset>,
        w: &mut Window,
        cx: &mut Context<Desk>,
    ) -> Outcome<()> {
        let item = self.get(index)?;
        // A metadata save reloads the observed row. Keep the other field's
        // draft (including its editing history) if its stored value is intact.
        if previous.is_none_or(|old| old.name != item.name) {
            self.name
                .update(cx, |field, c| field.set_value(item.name.clone(), w, c));
        }
        if previous.is_none_or(|old| old.tags != item.tags) {
            self.tags
                .update(cx, |field, c| field.set_value(item.tags.join("，"), w, c));
        }
        self.selected = Some(index);
        self.preview = self.thumbnails.get(index).cloned().flatten();
        self.usage = None;
        self.usage_loading = false;
        Ok(())
    }
}
