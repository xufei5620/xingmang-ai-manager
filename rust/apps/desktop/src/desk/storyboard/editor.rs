//! Local edits are validated before replacing the draft. Picker results are
//! attached by shot ID, never by a possibly stale list position.
use super::*;
use std::{
    path::PathBuf,
    sync::atomic::AtomicU64,
    time::{SystemTime, UNIX_EPOCH},
};
use xingmang_storage::{
    asset_library::Metadata,
    story::{Clip, ClipSource, MAX_SHOTS, Shot, seconds_choices},
    storyboard::clean_name,
};

const EDIT: &str = "当前镜头无法修改，请检查镜头状态和所选参数。";
const PICK: &str = "开头图选择失败，请重新选择。";

pub(super) fn next_id() -> String {
    static SERIAL: AtomicU64 = AtomicU64::new(0);
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let serial = SERIAL.fetch_add(1, Ordering::Relaxed);
    format!("s-{time:x}-{serial:x}")
}

fn editable(p: &Project, index: usize) -> Outcome<&Shot> {
    p.shots
        .get(index)
        .filter(|s| !s.is_busy() && !s.is_drawing())
        .ok_or_else(|| EDIT.into())
}

fn adjust_shot(p: &mut Project, action: Action, selected: &mut Option<usize>) -> Outcome<bool> {
    use Action::*;
    let mut reset = false;
    let ok = match action {
        Add => {
            if !p.can_add_shot() {
                return Err(format!("每个工程最多 {MAX_SHOTS} 个镜头。"));
            }
            *selected = Some(p.shots.len());
            reset = true;
            p.add_shot(&next_id())
        }
        Remove(i) => {
            let id = editable(p, i)?.id.clone();
            if !p.remove_shot(&id) {
                return Err(EDIT.into());
            }
            *selected = selected.and_then(|old| {
                let next = if old > i { old - 1 } else { old };
                p.shots.len().checked_sub(1).map(|last| next.min(last))
            });
            reset = true;
            true
        }
        Move(from, to) => {
            let id = editable(p, from)?.id.clone();
            editable(p, to)?;
            let step = if from < to { 1 } else { -1 };
            for _ in 0..from.abs_diff(to) {
                if !p.move_shot(&id, step) {
                    return Err(EDIT.into());
                }
            }
            *selected = Some(to);
            reset = true;
            true
        }
        Prompt(i, text) => {
            let shot = editable(p, i)?.clone();
            shot.prompt == text || p.edit_shot(&shot.id, &text, &shot.caption)
        }
        Caption(i, text) => {
            let shot = editable(p, i)?.clone();
            shot.caption == text || p.edit_shot(&shot.id, &shot.prompt, &text)
        }
        ShotSeconds(i, seconds) => {
            let shot = editable(p, i)?.clone();
            shot.seconds(&p.settings) == seconds || p.set_shot_seconds(&shot.id, seconds)
        }
        Trim(i, side, seconds) => {
            let id = editable(p, i)?.id.clone();
            p.set_trim(&id, side, seconds)
        }
        RemoveImage(i) => {
            let id = editable(p, i)?.id.clone();
            p.remove_image(&id)
        }
        RemoveClip(i) => {
            let id = editable(p, i)?.id.clone();
            p.remove_clip(&id)
        }
        _ => false,
    };
    ok.then_some(reset).ok_or_else(|| EDIT.into())
}

impl Session {
    pub(super) fn edit(&mut self, action: Action) -> Outcome<bool> {
        use Action::*;
        let item = self.item.as_ref().ok_or(STALE)?;
        let mut p = item.project.clone();
        let mut selected = self.selected;
        let mut settings = p.settings.clone();
        let mut reset = false;
        match action {
            Select(index) => {
                p.shots.get(index).ok_or(EDIT)?;
                self.selected = Some(index);
                return Ok(true);
            }
            Rename(name) => {
                if item.is_empty() {
                    return Err(EMPTY.into());
                }
                let name = clean_name(&name).ok_or("请填写工程名称。")?;
                self.item.as_mut().ok_or(STALE)?.name = Some(name);
                return Ok(false);
            }
            Idea(text) => settings.idea = text,
            ShotCount(count) => settings.shot_count = count,
            Seconds(seconds) if seconds_choices(&settings.video_model).contains(&seconds) => {
                settings.seconds_per_shot = seconds;
            }
            Aspect(aspect) => settings.aspect = aspect,
            Captions(enabled) => settings.captions = enabled,
            TextModel(group, model) => {
                self.check_route(Mode::Text, &group, &model)?;
                settings.text_group = group;
                settings.text_model = model;
            }
            VideoModel(group, model) => {
                self.check_route(Mode::Video, &group, &model)?;
                p.select_video_model(&model, &group);
                settings = p.settings.clone();
            }
            action => reset = adjust_shot(&mut p, action, &mut selected)?,
        }
        if settings != p.settings {
            settings.validate()?;
            p.change_settings(settings);
        }
        p.validate()?;
        self.item.as_mut().ok_or(STALE)?.project = p;
        self.selected = selected;
        Ok(reset)
    }

    fn destination(&self, index: usize) -> Outcome<(String, usize)> {
        let p = self.project().ok_or(STALE)?;
        let first = editable(p, index)?;
        let free = p.shots[index + 1..]
            .iter()
            .filter(|s| s.image.is_none() && !s.is_busy() && !s.is_drawing())
            .count();
        Ok((first.id.clone(), free + 1))
    }

    pub(super) fn insert_media(&mut self, shot: &str, media: Media) -> Outcome<bool> {
        let item = self.item.as_mut().ok_or(STALE)?;
        let mut p = item.project.clone();
        let mut reset = false;
        let updated = match media {
            Media::Images(ids) => p.assign_images(shot, &ids),
            Media::Clip(clip) => {
                reset = true;
                let source = ClipSource {
                    prompt: self
                        .projects
                        .iter()
                        .flat_map(|i| &i.project.shots)
                        .find(|s| s.clip.as_ref().is_some_and(|c| c.asset_id == clip.asset_id))
                        .map(|s| s.prompt.clone())
                        .unwrap_or_default(),
                    clip,
                    image_asset_id: None,
                };
                p.assign_clip(shot, &source)
            }
        };
        if !updated {
            return Err("镜头没有变化，请检查素材和镜头状态。".into());
        }
        p.validate()?;
        item.project = p;
        Ok(reset)
    }
}

pub(super) enum Source {
    Example(usize),
    Files(Vec<PathBuf>),
    Clip(String),
}

pub(super) enum Media {
    Images(Vec<String>),
    Clip(Clip),
}

impl Stores {
    pub(super) fn media(&self, source: Source) -> Outcome<Media> {
        if !self.current() {
            return Err(STALE.into());
        }
        let mut ids = Vec::new();
        match source {
            Source::Example(count) if self.practice() => {
                for index in 0..count.min(4) {
                    let bytes = crate::paint::example_png(index).map_err(|_| PICK)?;
                    let asset = self.sources.import_bytes(bytes, Metadata::default())?;
                    ids.push(asset.id.clone());
                }
            }
            Source::Files(paths)
                if !self.practice() && !paths.is_empty() && paths.len() <= MAX_SHOTS =>
            {
                for path in paths {
                    let asset = self.sources.import_file(&path, Metadata::default())?;
                    ids.push(asset.id.clone());
                }
            }
            Source::Clip(id) => {
                let asset = self.videos.metadata(&id)?;
                return Ok(Media::Clip(Clip::from(&asset)));
            }
            _ => return Err(PICK.into()),
        }
        Ok(Media::Images(ids))
    }
}

impl Desk {
    pub(super) fn borrow_story_clip(
        &mut self,
        index: usize,
        id: String,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Outcome<()> {
        let (shot, _) = self.storyboard.destination(index)?;
        if !self.storyboard.clips.iter().any(|asset| asset.id == id) {
            return Err(STALE.into());
        }
        self.story_media_job(shot, Source::Clip(id), w, cx)
    }

    pub(super) fn attach_story_images(
        &mut self,
        index: usize,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Outcome<()> {
        let (shot, count) = self.storyboard.destination(index)?;
        if self.storyboard.offline() {
            return self.story_media_job(shot, Source::Example(count), w, cx);
        }
        let dialog = cx.prompt_for_paths(gpui::PathPromptOptions {
            files: true,
            directories: false,
            multiple: count > 1,
            prompt: Some("添加开头图".into()),
        });
        let token = Arc::new(());
        self.storyboard.picker = Some(token.clone());
        let stamp = self.storyboard.stamp.clone();
        cx.spawn_in(w, async move |this, cx| {
            let answer = dialog.await;
            let _ = this.update_in(cx, |d, w, c| {
                if !d.story_current(&stamp)
                    || !d
                        .storyboard
                        .picker
                        .as_ref()
                        .is_some_and(|p| Arc::ptr_eq(&token, p))
                {
                    return;
                }
                d.storyboard.picker = None;
                let result = match answer {
                    Ok(Ok(Some(paths))) if paths.len() > count => Err(format!(
                        "从该镜头起最多还能放 {count} 张开头图，请重新选择。"
                    )),
                    Ok(Ok(Some(paths))) => d.story_media_job(shot, Source::Files(paths), w, c),
                    Ok(Ok(None)) => Ok(()),
                    _ => Err(PICK.into()),
                };
                if let Err(error) = result {
                    d.storyboard.fail(error);
                }
                d.schedule_story_save(w, c);
                c.notify();
            });
        })
        .detach();
        Ok(())
    }

    fn story_media_job(
        &mut self,
        shot: String,
        source: Source,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Outcome<()> {
        let s = &mut self.storyboard;
        let stores = s.stores()?;
        let stamp = s.stamp.clone();
        let operation = s.begin("正在读取镜头素材", false);
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { stores.media(source) })
                .await;
            let _ = this.update_in(cx, |d, w, c| {
                if !d.finish_story_work(&stamp, &operation) {
                    return;
                }
                match result.and_then(|media| d.storyboard.insert_media(&shot, media)) {
                    Ok(true) => d.sync_story_inputs(w, c),
                    Ok(false) => {}
                    Err(error) => d.storyboard.fail(error),
                }
                d.schedule_story_save(w, c);
                c.notify();
            });
        })
        .detach();
        Ok(())
    }
}
