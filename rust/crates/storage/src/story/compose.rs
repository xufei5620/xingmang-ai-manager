use super::*;
use serde_json::{Value, json};
use xingmang_media::timeline::{Trim, normalize_caption};

impl Shot {
    fn cuts(&self) -> Trim {
        Trim {
            start: self.trim_start,
            end: self.trim_end,
        }
    }

    fn trim_duration(&self, settings: &Settings) -> f64 {
        self.clip
            .as_ref()
            .and_then(|c| c.duration_seconds)
            .unwrap_or_else(|| {
                // Old drafts may have an off-menu duration. Cuts must fit
                // both the stored fallback and what the chosen model supports.
                let stored = self.seconds.unwrap_or(settings.seconds_per_shot);
                f64::from(stored.min(self.seconds(settings)))
            })
    }

    pub fn trim_options(&self, side: TrimSide, settings: &Settings) -> Vec<f64> {
        self.cuts().choices(side, self.trim_duration(settings))
    }

    // A legacy clip may lack metadata. If the fallback duration has changed,
    // don't leave a pair of cuts that would silently disappear on reload.
    pub(super) fn reconcile_cuts(&mut self, default_seconds: u8) -> bool {
        if self
            .clip
            .as_ref()
            .is_none_or(|clip| clip.duration_seconds.is_some())
        {
            return false;
        }
        let duration = f64::from(self.seconds.unwrap_or(default_seconds));
        let next = Trim::restore(duration, self.trim_start, self.trim_end);
        if next == self.cuts() {
            return false;
        }
        self.trim_start = next.start;
        self.trim_end = next.end;
        true
    }

    /// The configured duration estimates a generated shot. A borrowed clip
    /// may be unrelated to this project's settings, so use its own duration.
    pub fn length(&self, settings: &Settings) -> f64 {
        if self.borrowed
            && let Some(n) = self.clip.as_ref().and_then(|c| c.duration_seconds)
        {
            return n;
        }
        f64::from(self.seconds(settings))
    }

    pub fn trimmed_length(&self, settings: &Settings) -> f64 {
        self.cuts().remaining(self.length(settings))
    }
}

impl Project {
    pub fn set_trim(&mut self, id: &str, side: TrimSide, seconds: f64) -> bool {
        let Some(shot) = self.shots.iter_mut().find(|s| s.id == id) else {
            return false;
        };
        let mut cuts = shot.cuts();
        if shot.clip.is_none()
            || shot.is_busy()
            || !cuts.set(side, shot.trim_duration(&self.settings), seconds)
        {
            return false;
        }
        shot.trim_start = cuts.start;
        shot.trim_end = cuts.end;
        self.exported = None;
        true
    }

    pub fn total_seconds(&self) -> u32 {
        self.shots
            .iter()
            .map(|s| s.trimmed_length(&self.settings))
            .sum::<f64>()
            .round() as u32
    }

    pub fn common_seconds(&self) -> Option<u32> {
        let mut lengths = self
            .shots
            .iter()
            .map(|s| s.length(&self.settings).round() as u32);
        let first = lengths.next()?;
        lengths.all(|n| n == first).then_some(first)
    }

    pub fn ready_to_compose(&self) -> bool {
        !self.shots.is_empty() && self.shots.iter().all(|s| s.clip.is_some() && !s.is_busy())
    }

    pub fn compose_captions(&self) -> Vec<String> {
        self.shots
            .iter()
            .map(|s| {
                if self.settings.captions {
                    normalize_caption(&s.caption)
                } else {
                    String::new()
                }
            })
            .collect()
    }

    /// (clip gain, music gain). Without a song, keep the original audio.
    pub fn sound_gains(&self) -> (f64, f64) {
        match self.music.as_ref().map(|m| m.clip_sound.as_str()) {
            Some("normal") => (1.0, 0.3),
            Some("quiet") => (0.3, 0.7),
            Some("off") => (0.0, 0.9),
            _ => (1.0, 0.0),
        }
    }

    /// Compare the same fields used by the original renderer. A late export can
    /// attach to the current project only if these inputs still match.
    pub fn compose_key(&self) -> String {
        fn cut(n: f64) -> Value {
            // JSON.stringify writes 1 rather than 1.0 for whole-second cuts.
            if n.fract() == 0.0 {
                Value::from(n as u64)
            } else {
                Value::from(n)
            }
        }
        let s = &self.settings;
        let clips: Vec<_> = self
            .shots
            .iter()
            .map(|shot| {
                let id = shot.clip.as_ref().map_or("", |c| c.asset_id.as_str());
                (id, cut(shot.trim_start), cut(shot.trim_end))
            })
            .collect();
        let sound = self
            .music
            .as_ref()
            .map_or_else(Vec::new, |m| vec![&m.asset_id, &m.clip_sound]);
        json!([
            s.aspect,
            s.resolution,
            s.fit,
            s.transition,
            s.fade_out,
            s.caption_size,
            s.caption_position,
            clips,
            self.compose_captions(),
            sound
        ])
        .to_string()
    }

    pub fn finish_export(&mut self, expected_key: &str, clip: Clip) -> bool {
        if !self.ready_to_compose() || !clip.is_valid() || self.compose_key() != expected_key {
            return false;
        }
        self.exported = Some(clip);
        true
    }
}
