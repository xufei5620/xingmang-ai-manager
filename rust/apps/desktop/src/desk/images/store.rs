//! Local asset handles stay within this login. A paid grant can outlive the
//! login, but it can only add generated pictures to that original library.
use super::*;
use gpui::{ClipboardEntry, ClipboardItem, Image, ImageFormat, PathPromptOptions};
use std::path::PathBuf;
use xingmang_account_service::image::{ImageStore, PaidStore};
use xingmang_media::{MAX_IMAGE_BYTES, Transform};
use xingmang_storage::asset_library::{Metadata, PaidSave, Source};

pub(super) struct Local(pub(super) AssetLibrary);
struct Paid(PaidSave);

impl ImageStore for Local {
    fn prepare(&self, account: AccountId) -> Result<Arc<dyn PaidStore>, Problem> {
        if self.0.account() != account {
            return Err(Problem::Output);
        }
        let grant = self.0.prepare_paid(None).map_err(|_| Problem::Output)?;
        Ok(Arc::new(Paid(grant)))
    }

    fn read(&self, account: AccountId, id: &str) -> Result<Picture, Problem> {
        if self.0.account() != account {
            return Err(Problem::Source);
        }
        self.0.picture(id).map_err(|_| Problem::Source)
    }
}

impl PaidStore for Paid {
    fn save(&self, picture: &Picture, prompt: &str, after_stop: bool) -> Result<String, Problem> {
        self.0
            .save_paid(
                picture,
                Metadata {
                    source: Source::Generated,
                    prompt: Some(prompt.to_owned()),
                    after_stop,
                    ..Default::default()
                },
            )
            .map_err(|_| Problem::Save)
    }
}

fn example_id(index: usize) -> String {
    format!("practice-{index:034}")
}

pub(super) fn example(index: usize) -> Result<Asset, Problem> {
    let png = crate::paint::example_png(index).map_err(|_| Problem::InvalidImage)?;
    let mut picture = Picture::decode(png).map_err(|_| Problem::InvalidImage)?;
    if index >= 3 {
        picture = picture
            .transform(Transform::FlipHorizontal)
            .map_err(|_| Problem::InvalidImage)?;
    }
    // Practice ids live only in the synthetic session, never in the library.
    Ok(Asset {
        id: example_id(index),
        picture,
        relay_request_id: None,
    })
}

enum Input {
    Files(Vec<PathBuf>),
    Clipboard(Vec<u8>),
    Copy(String),
    Export(String, PathBuf),
    Example(usize),
    Cancelled,
}

enum Output {
    Sources(Vec<Asset>),
    Copy(ClipboardItem),
    Exported,
    Cancelled,
}

const CHANGED: &str = "账号或图片已变化，请重新选择。";
const CLIPBOARD: &str = "剪贴板里没有可用的图片，请先复制一张 PNG、JPEG 或静态 WebP 图片。";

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

// The asynchronous picker never authorizes reading a file after the panel has
// changed. Keep only a weak reference so that leaving the page revokes the pick.
pub(super) struct Transfer {
    token: Weak<()>,
    login: Option<Weak<()>>,
    library: Option<AssetLibrary>,
    room: usize,
}

impl Transfer {
    pub(super) fn current(&self) -> bool {
        self.token.strong_count() != 0
            && self
                .login
                .as_ref()
                .is_none_or(|marker| marker.strong_count() != 0)
    }

    fn execute(&self, input: Input) -> Result<Output, &'static str> {
        if !self.current() {
            return Err(CHANGED);
        }
        let library = || self.library.as_ref().ok_or(CHANGED);
        match input {
            Input::Cancelled => Ok(Output::Cancelled),
            Input::Example(index) if self.library.is_none() => Ok(Output::Sources(vec![
                example(index).map_err(Problem::message)?,
            ])),
            Input::Example(_) => Err(CHANGED),
            Input::Files(paths) => {
                if paths.is_empty() || paths.len() > self.room {
                    return Err(Problem::Source.message());
                }
                let library = library()?;
                let mut sources = vec![];
                for path in paths {
                    if !self.current() {
                        return Err(CHANGED);
                    }
                    let asset = library.import_file(&path, Metadata::default())?;
                    let picture = library.preview(&asset)?;
                    sources.push(Asset {
                        id: asset.id.clone(),
                        picture,
                        relay_request_id: None,
                    });
                }
                Ok(Output::Sources(sources))
            }
            Input::Clipboard(bytes) => {
                let library = library()?;
                let asset = library.import_bytes(bytes, Metadata::default())?;
                let picture = library.preview(&asset)?;
                Ok(Output::Sources(vec![Asset {
                    id: asset.id.clone(),
                    picture,
                    relay_request_id: None,
                }]))
            }
            Input::Copy(id) => {
                let picture = library()?.picture(&id)?;
                let format = ImageFormat::from_mime_type(picture.mime()).ok_or(CHANGED)?;
                Ok(Output::Copy(
                    Image::from_bytes(format, picture.original().to_vec()).into(),
                ))
            }
            Input::Export(id, mut path) => {
                let picture = library()?.picture(&id)?;
                if !path.is_absolute() || path.file_name().is_none() {
                    return Err("请选择本地图片文件名。");
                }
                if path.extension().is_none() {
                    path.as_mut_os_string()
                        .push(format!(".{}", picture.extension()));
                }
                xingmang_storage::create_picture_checked(&path, &picture, || self.current())
                    .map_err(|_| "图片未另存，请检查格式并选择未使用的文件名。")?;
                Ok(Output::Exported)
            }
        }
    }
}

impl Session {
    pub(super) fn add_sources(&mut self, incoming: Vec<Asset>) -> Result<(), &'static str> {
        if self.sources.len() + incoming.len() > 4 {
            return Err(Problem::Source.message());
        }
        let mut ids = Vec::new();
        let mut bytes = 0;
        for asset in self.sources.iter().chain(&incoming) {
            bytes += asset.picture.original().len();
            if ids.contains(&asset.id) || bytes > 64 * 1024 * 1024 {
                return Err(Problem::Source.message());
            }
            ids.push(asset.id.clone());
        }
        self.sources.extend(incoming);
        self.request.sources = ids;
        Ok(())
    }

    pub(super) fn transfer(&mut self) -> Transfer {
        let token = Arc::new(());
        let transfer = Transfer {
            token: Arc::downgrade(&token),
            login: self.scope.as_ref().map(|s| s.marker.clone()),
            library: self.library.clone(),
            room: 4usize.saturating_sub(self.sources.len()),
        };
        self.transfer = Some(token);
        transfer
    }
}

impl Desk {
    pub(super) fn image_transfer(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), &'static str> {
        let state = &mut self.images;
        if state.busy() {
            return Err("请等待当前操作完成。");
        }
        if matches!(action, Action::Attach | Action::Paste) && state.sources.len() >= 4 {
            return Err(Problem::Source.message());
        }
        let offline = state.offline();
        if !offline && state.library.is_none() {
            return Err(CHANGED);
        }
        let copying = matches!(action, Action::Copy(_));
        type PendingInput = std::pin::Pin<Box<dyn Future<Output = Result<Input, &'static str>>>>;
        let operation: PendingInput = match action {
            Action::Attach if offline => {
                let index = (0..4)
                    .find(|&i| !state.request.sources.contains(&example_id(i)))
                    .ok_or(Problem::Source.message())?;
                Box::pin(async move { Ok(Input::Example(index)) })
            }
            Action::Attach => {
                let picker = cx.prompt_for_paths(PathPromptOptions {
                    files: true,
                    directories: false,
                    multiple: state.sources.len() < 3,
                    prompt: Some("添加参考图".into()),
                });
                Box::pin(async move {
                    match picker.await {
                        Ok(Ok(Some(paths))) => Ok(Input::Files(paths)),
                        Ok(Ok(None)) => Ok(Input::Cancelled),
                        _ => Err("无法打开文件选择器，请稍后重试。"),
                    }
                })
            }
            Action::Paste if !offline => {
                let read = cx.read_from_clipboard_async();
                Box::pin(async move {
                    let item = read.await.ok().flatten().ok_or(CLIPBOARD)?;
                    Ok(Input::Clipboard(clipboard_image(item)?))
                })
            }
            Action::Copy(id) | Action::Export(id) if !offline => {
                let asset = state.assets.iter().find(|a| a.id == id).ok_or(CHANGED)?;
                if copying {
                    Box::pin(async move { Ok(Input::Copy(id)) })
                } else {
                    let name = format!("星芒图片.{}", asset.picture.extension());
                    let picker =
                        cx.prompt_for_new_path(&dirs::home_dir().unwrap_or_default(), Some(&name));
                    Box::pin(async move {
                        match picker.await {
                            Ok(Ok(Some(path))) => Ok(Input::Export(id, path)),
                            Ok(Ok(None)) => Ok(Input::Cancelled),
                            _ => Err("未能打开保存窗口，请重试。"),
                        }
                    })
                }
            }
            _ => return Err("练习模式不读取剪贴板，也不导出图片。"),
        };
        let transfer = state.transfer();
        let stamp = state.stamp.clone();
        cx.spawn_in(w, async move |this, cx| {
            let input = operation.await;
            if !matches!(
                this.update_in(cx, |d, _, _| d.image_current(&stamp) && transfer.current()),
                Ok(true)
            ) {
                return;
            }
            let (result, transfer) = cx
                .background_executor()
                .spawn(async move { (input.and_then(|input| transfer.execute(input)), transfer) })
                .await;
            let _ = this.update_in(cx, |d, w, c| {
                if !d.image_current(&stamp) || !transfer.current() {
                    return;
                }
                let state = &mut d.images;
                state.transfer = None;
                match result {
                    Ok(Output::Cancelled) => {}
                    Ok(Output::Sources(sources)) => {
                        if let Err(error) = state.add_sources(sources) {
                            state.notice = Some(error.into());
                        }
                    }
                    Ok(Output::Copy(item)) => {
                        c.write_to_clipboard(item);
                        state.receipt = Some("已将图片交给系统剪贴板。".into());
                    }
                    Ok(Output::Exported) => {
                        state.receipt = Some("已另存图片，素材库原件已保留。".into())
                    }
                    Err(error) => state.notice = Some(error.into()),
                }
                d.sync_image_previews(w);
                c.notify();
            });
        })
        .detach();
        Ok(())
    }
}
