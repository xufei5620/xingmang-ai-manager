//! Pickers grant one operation on this panel and this login. Practice creates
//! its own temporary library, never a path beneath a signed-in account.
use super::*;
use gpui::{ClipboardEntry, ClipboardItem, ImageFormat, PathPromptOptions};
use std::path::PathBuf;
use xingmang_account_core::Realm;
use xingmang_account_service::{chat::Chat, video::sample_clip};
use xingmang_media::{MAX_IMAGE_BYTES, Picture};
use xingmang_storage::{
    asset_library::{AssetLibrary, Metadata},
    video_library::VideoLibrary,
    video_tasks::VideoTaskStore,
};

const CLIPBOARD: &str = "请先复制一张 PNG、JPEG 或静态 WebP 图片。";
const SOURCE: &str = "视频只支持一张开头图，请先移除已有图片。";
const SAMPLE: &str = "未能准备练习片段，请检查临时目录和磁盘空间。";

#[derive(Clone)]
pub(super) struct Files {
    pub(super) videos: VideoLibrary,
    sources: Option<AssetLibrary>,
    temporary: Option<Arc<tempfile::TempDir>>,
}

impl Files {
    pub(super) fn account(
        scope: &Scope,
        chat: Chat,
        sources: AssetLibrary,
    ) -> Result<(Self, Videos), &'static str> {
        let owner = scope.account.ok_or(STALE)?;
        if !cfg!(all(
            feature = "online-account",
            not(any(test, feature = "ui-tests"))
        )) || !scope.live
            || !scope.current()
            || !owner.realm().supports_video()
            || chat.account() != owner
            || !chat.current()
            || sources.account() != owner
        {
            return Err(STALE);
        }
        let base = dirs::data_local_dir()
            .filter(|path| path.is_absolute())
            .ok_or(NO_HISTORY)?;
        let login = scope.marker.clone();
        let watch = chat.clone();
        let videos = VideoLibrary::new(&base, owner, move || {
            login.strong_count() != 0 && watch.current()
        });
        let login = scope.marker.clone();
        let watch = chat.clone();
        let tasks = VideoTaskStore::new(&base, owner, move || {
            login.strong_count() != 0 && watch.current()
        });
        let client = Videos::new(chat, videos.clone(), tasks, None).with_sources(sources.clone());
        Ok((
            Self {
                videos,
                sources: Some(sources),
                temporary: None,
            },
            client,
        ))
    }

    pub(super) fn practice(login: Weak<()>) -> Result<(Self, VideoAsset), &'static str> {
        if login.strong_count() == 0 {
            return Err(STALE);
        }
        let temp = tempfile::Builder::new()
            .prefix("xingmang-video-practice-")
            .tempdir()
            .map_err(|_| SAMPLE)?;
        let owner = AccountId::new(Realm::Xingmang, 1).ok_or(SAMPLE)?;
        let videos = VideoLibrary::new(temp.path(), owner, move || login.strong_count() != 0);
        let mut writer = videos.begin_write()?;
        writer.write_chunk(sample_clip())?;
        let asset = writer.finish()?;
        Ok((
            Self {
                videos,
                sources: None,
                temporary: Some(Arc::new(temp)),
            },
            asset,
        ))
    }

    fn belongs_to(&self, state: &Session) -> bool {
        match state.account() {
            Some(account) => {
                self.temporary.is_none()
                    && self.videos.account() == account
                    && self
                        .sources
                        .as_ref()
                        .is_some_and(|s| s.account() == account)
                    && state.current_service().is_ok()
            }
            None => self.temporary.is_some() && self.sources.is_none(),
        }
    }
}

pub(super) fn clipboard_image(item: ClipboardItem) -> Result<Vec<u8>, &'static str> {
    item.into_entries()
        .find_map(|entry| match entry {
            ClipboardEntry::Image(image)
                if matches!(
                    image.format,
                    ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::Webp
                ) && (1..=MAX_IMAGE_BYTES).contains(&image.bytes.len()) =>
            {
                Some(image.bytes)
            }
            _ => None,
        })
        .ok_or(CLIPBOARD)
}

pub(super) fn example_frame() -> Result<Asset, &'static str> {
    let bytes = crate::paint::example_png(2).map_err(|_| SAMPLE)?;
    Ok(Asset {
        id: format!("practice-{:034}", 1),
        picture: Picture::decode(bytes).map_err(|_| SAMPLE)?,
        relay_request_id: None,
    })
}

enum Input {
    Example,
    File(PathBuf),
    Clipboard(Vec<u8>),
    Export(String, PathBuf),
    Cancelled,
}

enum Output {
    Source(Asset),
    Exported,
    Cancelled,
}

pub(super) struct Transfer {
    token: Weak<()>,
    login: Weak<()>,
    files: Option<Files>,
}

impl Transfer {
    pub(super) fn current(&self) -> bool {
        self.token.strong_count() != 0 && self.login.strong_count() != 0
    }

    pub(super) fn export(&self, id: &str, mut path: PathBuf) -> Result<(), &'static str> {
        if !self.current() {
            return Err(STALE);
        }
        if !path.is_absolute() || path.file_name().is_none() {
            return Err("请为视频选择本地文件名。");
        }
        if path.extension().is_none() {
            path.as_mut_os_string().push(".mp4");
        }
        self.files
            .as_ref()
            .ok_or(STALE)?
            .videos
            .export_checked(id, &path, || self.current())
    }

    fn execute(&self, input: Input) -> Result<Output, &'static str> {
        if !self.current() {
            return Err(STALE);
        }
        match input {
            Input::Cancelled => Ok(Output::Cancelled),
            Input::Example if self.files.as_ref().is_none_or(|f| f.temporary.is_some()) => {
                example_frame().map(Output::Source)
            }
            Input::Example => Err(STALE),
            Input::Export(id, path) => {
                self.export(&id, path)?;
                Ok(Output::Exported)
            }
            Input::File(_) | Input::Clipboard(_) => {
                let sources = self
                    .files
                    .as_ref()
                    .and_then(|f| f.sources.as_ref())
                    .ok_or(STALE)?;
                let source = match input {
                    Input::File(path) if path.is_absolute() => {
                        sources.import_file(&path, Metadata::default())?
                    }
                    Input::Clipboard(bytes) => sources.import_bytes(bytes, Metadata::default())?,
                    _ => return Err("请选择一张本地图片。"),
                };
                let picture = sources.preview(&source)?;
                Ok(Output::Source(Asset {
                    id: source.id.clone(),
                    picture,
                    relay_request_id: None,
                }))
            }
        }
    }
}

impl Session {
    pub(super) fn can_export(&self) -> bool {
        !cfg!(any(test, feature = "ui-tests"))
            && !self.busy()
            && !self.assets.is_empty()
            && self.scope.as_ref().is_some_and(Scope::current)
            && self
                .files
                .as_ref()
                .is_some_and(|files| files.belongs_to(self))
    }

    pub(super) fn add_source(&mut self, asset: Asset) -> Result<(), &'static str> {
        if !self.sources.is_empty() || !self.request.image_asset_ids.is_empty() {
            return Err(SOURCE);
        }
        if !self.supports_start_image() {
            return Err(MODEL);
        }
        self.request.image_asset_ids.push(asset.id.clone());
        self.sources.push(asset);
        Ok(())
    }

    pub(super) fn remove_source(&mut self, index: usize) -> Result<(), &'static str> {
        if self.sources.get(index).is_none() || self.request.image_asset_ids.get(index).is_none() {
            return Err(Problem::Source.message());
        }
        self.sources.remove(index);
        self.request.image_asset_ids.remove(index);
        Ok(())
    }

    pub(super) fn transfer(&mut self) -> Result<Transfer, &'static str> {
        let scope = self.scope.as_ref().filter(|s| s.current()).ok_or(STALE)?;
        if self.busy()
            || self.files.as_ref().is_some_and(|f| !f.belongs_to(self))
            || (scope.live && self.files.is_none())
        {
            return Err(STALE);
        }
        let token = Arc::new(());
        let transfer = Transfer {
            token: Arc::downgrade(&token),
            login: scope.marker.clone(),
            files: self.files.clone(),
        };
        self.transfer = Some(token);
        Ok(transfer)
    }
}

impl Desk {
    pub(super) fn movie_transfer(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), &'static str> {
        let state = &mut self.movie;
        if matches!(action, Action::Attach | Action::Paste) {
            if !state.sources.is_empty() {
                return Err(SOURCE);
            }
            if !state.supports_start_image() {
                return Err(MODEL);
            }
        }
        let example = state.offline() && matches!(action, Action::Attach);
        if !example
            && (cfg!(any(test, feature = "ui-tests"))
                || !state
                    .files
                    .as_ref()
                    .is_some_and(|files| files.belongs_to(state)))
        {
            return Err("请先确认账号和本机保存位置。");
        }
        type PendingInput = std::pin::Pin<Box<dyn Future<Output = Result<Input, &'static str>>>>;
        let operation: PendingInput = match action {
            Action::Attach if example => Box::pin(async { Ok(Input::Example) }),
            Action::Attach => {
                let picker = cx.prompt_for_paths(PathPromptOptions {
                    files: true,
                    directories: false,
                    multiple: false,
                    prompt: Some("添加开头图".into()),
                });
                Box::pin(async move {
                    match picker.await {
                        Ok(Ok(Some(mut paths))) if paths.len() == 1 => {
                            Ok(Input::File(paths.remove(0)))
                        }
                        Ok(Ok(None)) => Ok(Input::Cancelled),
                        _ => Err("未能选择开头图，请重新选择一张图片。"),
                    }
                })
            }
            Action::Paste if !state.offline() => {
                let read = cx.read_from_clipboard_async();
                Box::pin(async move {
                    let item = read.await.ok().flatten().ok_or(CLIPBOARD)?;
                    clipboard_image(item).map(Input::Clipboard)
                })
            }
            Action::Export(id) if state.can_export() && state.assets.iter().any(|a| a.id == id) => {
                let name = if state.offline() {
                    "星芒练习片段.mp4"
                } else {
                    "星芒视频.mp4"
                };
                let picker =
                    cx.prompt_for_new_path(&dirs::home_dir().unwrap_or_default(), Some(name));
                Box::pin(async move {
                    match picker.await {
                        Ok(Ok(Some(path))) => Ok(Input::Export(id, path)),
                        Ok(Ok(None)) => Ok(Input::Cancelled),
                        _ => Err("未能打开保存窗口，请重试。"),
                    }
                })
            }
            _ => return Err("当前无法执行所选文件操作。"),
        };
        let transfer = state.transfer()?;
        let stamp = state.stamp.clone();
        cx.spawn_in(w, async move |this, cx| {
            let input = operation.await;
            if !matches!(
                this.update_in(cx, |d, _, _| {
                    if !d.movie_current(&stamp) || !transfer.current() {
                        return false;
                    }
                    d.movie.workers += 1;
                    true
                }),
                Ok(true)
            ) {
                return;
            }
            let (result, transfer) = cx
                .background_executor()
                .spawn(async move { (input.and_then(|input| transfer.execute(input)), transfer) })
                .await;
            let _ = this.update_in(cx, |d, w, c| {
                d.movie.workers = d.movie.workers.saturating_sub(1);
                if !d.movie_current(&stamp) || !transfer.current() {
                    c.notify();
                    return;
                }
                let state = &mut d.movie;
                state.transfer = None;
                match result {
                    Ok(Output::Cancelled) => {}
                    Ok(Output::Source(asset)) => {
                        if let Err(error) = state.add_source(asset) {
                            state.notice = Some(error.into());
                        }
                    }
                    Ok(Output::Exported) => {
                        state.receipt = Some("已将视频另存为 MP4 文件。".into())
                    }
                    Err(error) => state.notice = Some(error.into()),
                }
                d.sync_movie_previews(w);
                c.notify();
            });
        })
        .detach();
        Ok(())
    }
}
