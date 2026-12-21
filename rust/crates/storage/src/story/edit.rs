use super::*;

impl Project {
    /// Caller obtains confirmation before replacing an existing storyboard.
    /// Build the whole replacement first so a bad ID leaves the previous plan intact.
    pub fn apply_plan(
        &mut self,
        title: &str,
        shots: &[(String, String)],
        mut create_id: impl FnMut() -> String,
    ) -> bool {
        if shots.is_empty() {
            return false;
        }
        let mut replacement = Vec::new();
        for (index, (prompt, caption)) in shots.iter().take(MAX_SHOTS).enumerate() {
            let id = create_id();
            if !valid_id(&id) || replacement.iter().any(|s: &Shot| s.id == id) {
                return false;
            }
            replacement.push(Shot {
                prompt: limited(prompt, MAX_PROMPT_LENGTH),
                caption: limited(caption, MAX_CAPTION_LENGTH),
                image: self.shots.get(index).and_then(|s| s.image.clone()),
                ..Shot::new(id)
            });
        }
        self.title = limited(title, MAX_TITLE_LENGTH);
        self.shots = replacement;
        self.exported = None;
        true
    }

    pub fn can_add_shot(&self) -> bool {
        self.shots.len() < MAX_SHOTS
    }

    fn can_insert(&self, id: &str) -> bool {
        self.can_add_shot() && valid_id(id) && !self.shots.iter().any(|s| s.id == id)
    }

    pub fn add_shot(&mut self, id: &str) -> bool {
        if !self.can_insert(id) {
            return false;
        }
        self.shots.push(Shot::new(id));
        self.exported = None;
        true
    }

    pub fn remove_shot(&mut self, id: &str) -> bool {
        let Some(index) = self.shots.iter().position(|s| s.id == id) else {
            return false;
        };
        if self.shots[index].is_busy() || self.shots[index].is_drawing() {
            return false;
        }
        self.shots.remove(index);
        self.exported = None;
        true
    }

    pub fn edit_shot(&mut self, id: &str, prompt: &str, caption: &str) -> bool {
        let Some(shot) = self.shots.iter_mut().find(|s| s.id == id) else {
            return false;
        };
        if shot.is_busy()
            || prompt.encode_utf16().count() > MAX_PROMPT_LENGTH
            || caption.encode_utf16().count() > MAX_CAPTION_LENGTH
            || (shot.prompt == prompt && shot.caption == caption)
        {
            return false;
        }
        if shot.caption != caption {
            self.exported = None;
        }
        shot.prompt = prompt.into();
        shot.caption = caption.into();
        true
    }

    pub fn move_shot(&mut self, id: &str, offset: i8) -> bool {
        let Some(index) = self.shots.iter().position(|s| s.id == id) else {
            return false;
        };
        let Some(to) = index.checked_add_signed(isize::from(offset)) else {
            return false;
        };
        if !matches!(offset, -1 | 1) || to >= self.shots.len() {
            return false;
        }
        self.shots.swap(index, to);
        self.exported = None;
        true
    }

    pub fn set_shot_seconds(&mut self, id: &str, seconds: u8) -> bool {
        let Some(shot) = self.shots.iter_mut().find(|s| s.id == id) else {
            return false;
        };
        let next = (seconds != self.settings.seconds_per_shot).then_some(seconds);
        if shot.is_busy()
            || !choices(&self.settings.video_model).contains(&seconds)
            || shot.seconds == next
        {
            return false;
        }
        shot.seconds = next;
        if shot.reconcile_cuts(self.settings.seconds_per_shot) {
            self.exported = None;
        }
        true
    }

    pub fn select_video_model(&mut self, model: &str, group: &str) -> bool {
        let mut next = self.settings.clone();
        next.video_model = model.into();
        next.video_group = group.into();
        self.update_settings(next, true)
    }

    pub fn change_settings(&mut self, settings: Settings) -> bool {
        let changed_model = self.settings.video_model != settings.video_model;
        self.update_settings(settings, changed_model)
    }

    fn update_settings(&mut self, mut settings: Settings, changed_model: bool) -> bool {
        if settings.validate().is_err() {
            return false;
        }
        let previous = self.exported.as_ref().map(|_| self.compose_key());
        if changed_model {
            settings.seconds_per_shot =
                clamp_seconds(settings.seconds_per_shot, &settings.video_model);
        }
        let mut changed = settings != self.settings;
        for shot in &mut self.shots {
            let old_seconds = shot.seconds;
            if changed_model {
                shot.seconds = shot
                    .seconds
                    .map(|n| clamp_seconds(n, &settings.video_model))
                    .filter(|&n| n != settings.seconds_per_shot);
            }
            changed |= shot.seconds != old_seconds;
            changed |= shot.reconcile_cuts(settings.seconds_per_shot);
        }
        self.settings = settings;
        if previous.is_some_and(|key| self.compose_key() != key) {
            self.exported = None;
        }
        changed
    }

    pub fn assign_images(&mut self, id: &str, asset_ids: &[String]) -> bool {
        let Some(from) = self.shots.iter().position(|s| s.id == id) else {
            return false;
        };
        if self.shots[from].is_busy() || self.shots[from].is_drawing() {
            return false;
        }
        let mut images = asset_ids.iter().filter_map(|s| ShotImage::new(s));
        let mut changed = false;
        for (index, shot) in self.shots[from..].iter_mut().enumerate() {
            if index != 0 && (shot.image.is_some() || shot.is_busy() || shot.is_drawing()) {
                continue;
            }
            let Some(image) = images.next() else { break };
            if shot.image.as_ref() != Some(&image) {
                shot.image = Some(image);
                changed = true;
            }
        }
        changed
    }

    pub fn remove_image(&mut self, id: &str) -> bool {
        self.shots
            .iter_mut()
            .find(|s| s.id == id)
            .is_some_and(|s| !s.is_busy() && !s.is_drawing() && s.image.take().is_some())
    }

    pub fn append_clip(&mut self, id: &str, source: &ClipSource) -> bool {
        if !self.can_insert(id) || !source.clip.is_valid() {
            return false;
        }
        self.shots.push(Shot {
            prompt: limited(&plain_text(&source.prompt), MAX_PROMPT_LENGTH),
            image: source.image_asset_id.as_deref().and_then(ShotImage::new),
            clip: Some(source.clip.clone()),
            borrowed: true,
            status: ShotStatus::Done,
            ..Shot::new(id)
        });
        self.exported = None;
        true
    }

    pub fn assign_clip(&mut self, id: &str, source: &ClipSource) -> bool {
        let Some(shot) = self.shots.iter_mut().find(|s| s.id == id) else {
            return false;
        };
        if shot.is_busy() || shot.is_drawing() || !source.clip.is_valid() {
            return false;
        }
        if trim(&shot.prompt).is_empty() {
            shot.prompt = limited(&plain_text(&source.prompt), MAX_PROMPT_LENGTH);
        }
        // A borrowed clip doesn't settle a pending or uncertain paid request.
        shot.clip = Some(source.clip.clone());
        shot.borrowed = true;
        shot.trim_start = 0.0;
        shot.trim_end = 0.0;
        shot.status = ShotStatus::Done;
        self.exported = None;
        true
    }

    pub fn remove_clip(&mut self, id: &str) -> bool {
        let Some(shot) = self.shots.iter_mut().find(|s| s.id == id) else {
            return false;
        };
        if !shot.borrowed || shot.clip.is_none() || shot.is_busy() || shot.is_drawing() {
            return false;
        }
        shot.clip = None;
        shot.borrowed = false;
        shot.trim_start = 0.0;
        shot.trim_end = 0.0;
        if shot.unconfirmed && shot.error.is_none() {
            shot.error = Some(UNCONFIRMED_MESSAGE.into());
        }
        shot.status = if shot.request_id.is_some() || shot.error.is_some() {
            ShotStatus::Failed
        } else {
            ShotStatus::Idle
        };
        self.exported = None;
        true
    }

    pub fn set_music(&mut self, mut music: Music) -> bool {
        music.name = Music::clean_name(&music.name);
        music.clip_sound = self
            .music
            .as_ref()
            .map_or("quiet", |m| &m.clip_sound)
            .into();
        if !music.is_valid() || self.music.as_ref() == Some(&music) {
            return false;
        }
        self.music = Some(music);
        self.exported = None;
        true
    }

    pub fn remove_music(&mut self) -> bool {
        if self.music.take().is_none() {
            return false;
        }
        self.exported = None;
        true
    }

    pub fn set_clip_sound(&mut self, sound: &str) -> bool {
        let Some(music) = &mut self.music else {
            return false;
        };
        if !CLIP_SOUNDS.contains(&sound) || sound == music.clip_sound {
            return false;
        }
        music.clip_sound = sound.into();
        self.exported = None;
        true
    }
}
