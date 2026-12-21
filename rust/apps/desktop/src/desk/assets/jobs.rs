use super::*;
use xingmang_canvas_core::Board;
use xingmang_media::Transform;
use xingmang_storage::project_center::Snapshot;

const EXAMPLE_ERROR: &str = "未能完成示例图片，请刷新素材库查看已载入的内容。";

pub(super) enum Change {
    Example,
    Import(PathBuf),
    Export(Asset, PathBuf),
    Favorite(Asset),
    Restore(Asset),
    Rename(Asset, String),
    Tags(Asset, Vec<String>),
    Copy(Asset, String),
}

impl Change {
    fn progress(&self) -> &'static str {
        match self {
            Self::Example => "正在绘制示例图片",
            Self::Import(_) => "正在导入图片",
            Self::Export(..) => "正在另存原图",
            Self::Copy(..) => "正在添加到画布项目",
            _ => "正在保存更改",
        }
    }
}

struct Listing {
    page: AssetPage,
    thumbnails: Vec<Option<Arc<RenderImage>>>,
    projects: Vec<(String, String)>,
}

fn pending(ticket: &Weak<()>) -> Outcome<()> {
    (ticket.strong_count() != 0).then_some(()).ok_or(STALE)
}

impl Stores {
    fn list(
        &self,
        query: &Query,
        ticket: &Weak<()>,
        cached: &[(Asset, Arc<RenderImage>)],
    ) -> Outcome<Listing> {
        pending(ticket)?;
        let mut page = self.library.list(query)?;
        let projects = match self.projects.list() {
            Ok(list) => list
                .active
                .into_iter()
                .map(|p| (p.id.clone(), p.name.clone()))
                .collect(),
            Err(_) => {
                page.incomplete = true;
                vec![]
            }
        };
        // Never keep the full originals for a page. Decode serially on the
        // worker to bound peak memory even when every input is a large image.
        let mut thumbnails = Vec::with_capacity(page.items.len());
        for item in &page.items {
            pending(ticket)?;
            let image = cached
                .iter()
                .find(|(prior, _)| {
                    prior.id == item.id
                        && prior.picture_id == item.picture_id
                        && prior.project_id == item.project_id
                })
                .map(|(_, image)| image.clone())
                .or_else(|| {
                    self.library
                        .preview(item)
                        .ok()
                        .map(|picture| preview_image(&picture))
                });
            page.incomplete |= image.is_none();
            thumbnails.push(image);
        }
        pending(ticket)?;
        Ok(Listing {
            page,
            thumbnails,
            projects,
        })
    }

    pub(super) fn change(&self, change: Change, ticket: &Weak<()>) -> Outcome<&'static str> {
        pending(ticket)?;
        let lib = &self.library;
        match change {
            Change::Example => {
                self.examples(ticket)?;
                Ok("已载入三张示例图片，回收站中另有一张可恢复的示例。")
            }
            Change::Import(path) => {
                self.permit_dialog()?;
                lib.import_file(&path, Metadata::default())?;
                Ok("已导入素材库，同一张图片只保留一份。")
            }
            Change::Export(item, mut path) => {
                self.permit_dialog()?;
                let picture = lib.preview(&item)?;
                if !path.is_absolute() || path.file_name().is_none() {
                    return Err("请选择新的本地图片文件名。");
                }
                if path.extension().is_none() {
                    path.as_mut_os_string()
                        .push(format!(".{}", picture.extension()));
                }
                xingmang_storage::create_picture_checked(&path, &picture, || {
                    self.login.strong_count() != 0 && ticket.strong_count() != 0
                })
                .map_err(|_| "未能另存原图，请使用相同的图片格式并选择尚未使用的文件名。")?;
                Ok("原图已另存。")
            }
            Change::Favorite(item) if item.deleted_at.is_none() => {
                lib.favorite(&item, !item.favorite)?;
                Ok(if item.favorite {
                    "已取消收藏。"
                } else {
                    "已收藏。"
                })
            }
            Change::Restore(item) if item.deleted_at.is_some() => {
                lib.restore(&item)?;
                Ok("图片已恢复。")
            }
            Change::Rename(item, name) if item.deleted_at.is_none() => {
                lib.rename(&item, &name)?;
                Ok("作品名称已保存。")
            }
            Change::Tags(item, tags) if item.deleted_at.is_none() => {
                lib.tags(&item, &tags)?;
                Ok("标签已保存。")
            }
            Change::Copy(item, project) if item.deleted_at.is_none() => {
                lib.copy_to_project(&item, &project)?;
                Ok("已添加到画布项目的素材库。")
            }
            _ => Err(STALE),
        }
    }

    // Restricted to a brand-new disposable fixture. No production action is
    // allowed to remove a record or even send an existing image to the trash.
    fn examples(&self, ticket: &Weak<()>) -> Outcome<()> {
        if self.temporary.is_none() || self.library.capacity()?.entries != 0 {
            return Err("只能在空白的离线素材库中载入示例。");
        }
        let lib = &self.library;
        for (art, title) in [
            (2, "山海来信 · 晨光"),
            (0, "山海来信 · 暮色"),
            (1, "山海来信 · 星夜"),
        ] {
            pending(ticket)?;
            let bytes = crate::paint::example_png(art).map_err(|_| EXAMPLE_ERROR)?;
            let picture = Picture::decode(bytes).map_err(|_| EXAMPLE_ERROR)?;
            let mut source = Metadata {
                name: title.into(),
                ..Default::default()
            };
            if art == 2 {
                let other = picture
                    .transform(Transform::FlipHorizontal)
                    .map_err(|_| EXAMPLE_ERROR)?;
                let copy = lib.save(
                    &other,
                    Metadata {
                        name: "山海来信 · 倒影".into(),
                        ..Default::default()
                    },
                )?;
                lib.trash(&copy)?;
            } else {
                source.source = Source::Generated;
                source.prompt = Some("群山环绕湖岸，水面倒映天空的光".into());
                source.run_id = Some("sample-lake".into());
                source.node_id = Some(format!("landscape-{art}"));
            }
            let image = lib.save(&picture, source)?;
            if art == 1 {
                lib.tags(&image, &["山海".into(), "星夜".into()])?;
                let snapshot = Snapshot::capture(&Board::blank(), Some(image.cover()))
                    .map_err(|_| EXAMPLE_ERROR)?;
                self.projects
                    .create("山海来信", snapshot)
                    .map_err(|_| EXAMPLE_ERROR)?;
            }
        }
        Ok(())
    }
}

impl Desk {
    pub(super) fn load_assets(
        &mut self,
        notice: Option<&'static str>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.assets.open {
            return;
        }
        let Some(scope) = self.assets.scope.clone() else {
            return;
        };
        if !scope.practice
            && let Err(message) = self.asset_library(w, cx)
        {
            self.assets.cancel_request();
            self.assets.clear_page(w);
            self.assets.message = Some(message);
            cx.notify();
            return;
        }
        let stores = self.assets.stores.clone();
        let query = self.assets.query.clone();
        // Reuse only previews already on this page after a successful edit.
        // Explicit refresh always reads the source and checks the digest again.
        let cached: Vec<_> = self
            .assets
            .page
            .iter()
            .filter(|_| notice.is_some())
            .flat_map(|page| &page.items)
            .zip(&self.assets.thumbnails)
            .filter_map(|(item, image)| Some((item.clone(), image.clone()?)))
            .collect();
        let ticket = self.assets.begin("正在读取素材库");
        cx.notify();
        cx.spawn_in(w, async move |this, cx| {
            let lookup = ticket.clone();
            let (stores, result) = cx
                .background_executor()
                .spawn(async move {
                    let stores = stores
                        .map(Ok)
                        .unwrap_or_else(|| Stores::practice(&scope).map(Arc::new));
                    let listing = match &stores {
                        Ok(s) => s.list(&query, &lookup, &cached),
                        Err(e) => Err(*e),
                    };
                    (stores.ok(), listing)
                })
                .await;
            let _ = this.update_in(cx, |s, w, c| {
                if !s.assets.open || !s.owns_asset_request(&ticket) {
                    return;
                }
                s.assets.stores = stores;
                s.assets.busy = None;
                let selected = s.assets.chosen().ok().cloned();
                s.assets.clear_except(
                    w,
                    result
                        .as_ref()
                        .map_or(&[], |list| list.thumbnails.as_slice()),
                );
                match result {
                    Ok(list) => {
                        let index = selected.as_ref().and_then(|old| {
                            list.page
                                .items
                                .iter()
                                .position(|a| a.id == old.id && a.project_id == old.project_id)
                        });
                        s.assets.query.offset = list.page.offset;
                        s.assets.page = Some(list.page);
                        s.assets.projects = list.projects;
                        s.assets.thumbnails = list.thumbnails;
                        s.assets.message = notice;
                        if let Some(index) = index {
                            if s.assets.select(index, selected.as_ref(), w, c).is_ok() {
                                s.read_asset_usage(w, c);
                            }
                        } else if selected.is_some() {
                            s.scrolls[Page::Create as usize].set_offset(Point::default());
                            w.focus(&s.focus, c);
                        }
                    }
                    Err(message) => {
                        s.assets.message = Some(if notice.is_some() {
                            "操作已完成，但未能重新读取素材库，请刷新核对。"
                        } else {
                            message
                        });
                    }
                }
                s.schedule_asset_search(w, c);
                c.notify();
            });
        })
        .detach();
    }

    pub(super) fn read_asset_usage(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(stores) = self.assets.stores.clone() else {
            return;
        };
        let Ok(item) = self.assets.chosen().cloned() else {
            return;
        };
        self.assets.usage_loading = true;
        let ticket = Arc::downgrade(&self.assets.request);
        let check = ticket.clone();
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    pending(&check).ok()?;
                    // Only the persisted project counts can be shown. A running
                    // canvas, candidates and unsaved conversation are not available
                    // here. This partial view must NEVER be used to allow deletion.
                    stores
                        .library
                        .usage(
                            &item,
                            &References {
                                account: stores.library.account(),
                                workflow: None,
                                candidate_ids: &[],
                                chat_ids: &[],
                            },
                        )
                        .ok()
                })
                .await;
            let _ = this.update_in(cx, |s, _, c| {
                if s.assets.open && s.owns_asset_request(&ticket) {
                    s.assets.usage = result;
                    s.assets.usage_loading = false;
                    c.notify();
                }
            });
        })
        .detach();
    }

    pub(super) fn change_asset(&mut self, change: Change, w: &mut Window, cx: &mut Context<Self>) {
        let Some(stores) = self.assets.stores.clone() else {
            return;
        };
        let export = matches!(&change, Change::Export(..));
        let importing = matches!(&change, Change::Import(_));
        let ticket = self.assets.begin(change.progress());
        self.assets.writers += 1;
        self.assets.submitted = true;
        cx.notify();
        cx.spawn_in(w, async move |this, cx| {
            let check = ticket.clone();
            let result = cx
                .background_executor()
                .spawn(async move { stores.change(change, &check) })
                .await;
            let _ = this.update_in(cx, |s, w, c| {
                s.assets.writers -= 1;
                if !s.owns_asset_request(&ticket) {
                    c.notify();
                    return;
                }
                s.assets.busy = None;
                s.assets.submitted = false;
                match result {
                    Ok(message) if s.assets.open && (!export || s.assets.page.is_none()) => {
                        if importing {
                            s.assets.query = Query {
                                limit: PAGE_SIZE,
                                ..Default::default()
                            };
                            s.assets
                                .search
                                .update(c, |field, cx| field.set_value("", w, cx));
                            s.scrolls[Page::Create as usize].set_offset(Point::default());
                        }
                        s.load_assets(Some(message), w, c);
                    }
                    Err(message) if s.assets.open && s.assets.page.is_none() => {
                        s.notice = Some(message);
                        s.load_assets(None, w, c);
                    }
                    Ok(message) | Err(message) => {
                        s.assets.message = Some(message);
                        if !s.assets.open {
                            s.notice = Some(message);
                        } else {
                            s.schedule_asset_search(w, c);
                        }
                    }
                }
                c.notify();
            });
        })
        .detach();
    }
}
