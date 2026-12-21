//! Non-secret workbench state. Old detection results are display hints only.
//! No file operations are performed on the GPUI event thread.
use super::*;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use xingmang_storage::workspace_state::{self, Slot};

const APPEARANCE_WARNING: &str = "外观暂时只在本次使用中生效，请检查本地存储。";

#[derive(Clone, Copy, Debug, PartialEq)]
struct Appearance {
    light: bool,
    paused: bool,
    compact: bool,
}

impl Appearance {
    fn encode(self) -> Vec<u8> {
        vec![
            1,
            u8::from(self.light),
            u8::from(self.paused),
            u8::from(self.compact),
        ]
    }

    fn decode(bytes: &[u8]) -> Option<Self> {
        match *bytes {
            [1, light @ 0..=1, paused @ 0..=1, compact @ 0..=1] => Some(Self {
                light: light == 1,
                paused: paused == 1,
                compact: compact == 1,
            }),
            _ => None,
        }
    }
}

#[derive(Clone, Copy)]
enum File {
    Appearance,
    Detection,
    Tutorial,
    Network,
}

impl File {
    fn warning(self) -> Option<&'static str> {
        match self {
            File::Appearance => Some(APPEARANCE_WARNING),
            File::Tutorial => Some("阅读进度暂时只在本次使用中保留。"),
            File::Network => Some("下载来源与线路设置未能保存，请检查本地存储。"),
            File::Detection => None,
        }
    }

    fn slot(self) -> Slot {
        match self {
            File::Appearance => Slot::Appearance,
            File::Detection => Slot::Detection,
            File::Tutorial => Slot::Tutorial,
            File::Network => Slot::Network,
        }
    }
}

// A writer starts only after its initial read and saves against the exact
// observed bytes. A newer click can supersede a queued write, never an
// unobserved edit made in another window.
#[derive(Default)]
struct Writes {
    ready: bool,
    prior: Option<Vec<u8>>,
    active: bool,
    pending: Option<Vec<u8>>,
    blocked: bool,
}

impl Writes {
    fn initialize(&mut self, result: Result<Option<Vec<u8>>, &'static str>) {
        match result {
            Ok(bytes) => {
                self.ready = true;
                self.prior = bytes;
            }
            Err(_) => self.blocked = true,
        }
    }

    fn begin(&mut self) -> Option<Vec<u8>> {
        if self.active || self.blocked || !self.ready {
            return None;
        }
        let next = self.pending.take()?;
        if self.prior.as_ref() == Some(&next) {
            return None;
        }
        self.active = true;
        Some(next)
    }

    fn finish(&mut self, bytes: Vec<u8>, success: bool) {
        self.active = false;
        if success {
            self.prior = Some(bytes);
        } else {
            self.blocked = true;
            self.pending = None;
        }
    }
}

#[derive(Default)]
pub(super) struct LocalState {
    root: Option<PathBuf>,
    appearance: Writes,
    detection: Writes,
    network: Writes,
    tutorial: Writes,
    changed: u8,
    pub(super) scans: planner::ScanTracker,
}

impl LocalState {
    fn file(&mut self, file: File) -> &mut Writes {
        match file {
            File::Appearance => &mut self.appearance,
            File::Detection => &mut self.detection,
            File::Tutorial => &mut self.tutorial,
            File::Network => &mut self.network,
        }
    }

    pub(super) fn network_persistent(&self) -> bool {
        self.root.is_some() && self.network.ready && !self.network.blocked && !self.saving_network()
    }

    pub(super) fn saving_network(&self) -> bool {
        self.root.is_some()
            && !self.network.blocked
            && (self.network.active || self.network.pending.is_some())
    }

    pub(super) fn saving_guide(&self) -> bool {
        self.root.is_some()
            && !self.tutorial.blocked
            && (self.tutorial.active || self.tutorial.pending.is_some())
    }

    pub(super) fn saving_appearance(&self) -> bool {
        self.root.is_some()
            && !self.appearance.blocked
            && (self.appearance.active || self.appearance.pending.is_some())
    }
}

#[derive(Clone, Copy)]
pub(super) enum Change {
    Theme = 1,
    Animation = 2,
    Sidebar = 4,
    ResetColorsAndMotion = 3,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

fn merge(mut current: Appearance, loaded: Appearance, changed: u8) -> Appearance {
    if changed & Change::Theme as u8 == 0 {
        current.light = loaded.light;
    }
    if changed & Change::Animation as u8 == 0 {
        current.paused = loaded.paused;
    }
    if changed & Change::Sidebar as u8 == 0 {
        current.compact = loaded.compact;
    }
    current
}

impl Desk {
    pub(in crate::desk) fn announcement_root(&self) -> Option<PathBuf> {
        self.local.root.clone()
    }
    pub(super) fn scanning(&self) -> bool {
        self.local.scans.is_scanning()
    }

    fn appearance(&self) -> Appearance {
        Appearance {
            light: self.light,
            paused: self.paused,
            compact: self.compact_sidebar,
        }
    }

    pub(super) fn restore_local_state(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(root) = self.manager.state_directory() else {
            return;
        };
        self.local.root = Some(root.clone());
        for file in [
            File::Appearance,
            File::Detection,
            File::Tutorial,
            File::Network,
        ] {
            let dir = root.clone();
            cx.spawn_in(w, async move |this, cx| {
                let result = cx
                    .background_executor()
                    .spawn(async move { workspace_state::load(&dir, file.slot()) })
                    .await;
                let _ = this.update_in(cx, |desk, w, c| {
                    desk.local.file(file).initialize(result);
                    match file {
                        File::Appearance => {
                            if let Some(bytes) = &desk.local.appearance.prior {
                                if let Some(stored) = Appearance::decode(bytes) {
                                    let prefs =
                                        merge(desk.appearance(), stored, desk.local.changed);
                                    desk.light = prefs.light;
                                    desk.paused = prefs.paused;
                                    desk.compact_sidebar = prefs.compact;
                                    if desk.local.changed != 0 {
                                        desk.local.appearance.pending = Some(prefs.encode());
                                    }
                                } else {
                                    // A future version must not be silently replaced.
                                    desk.local.appearance.blocked = true;
                                }
                            }
                        }
                        File::Tutorial => {
                            if let Some(bytes) = &desk.local.tutorial.prior {
                                if !desk.guide.restore(bytes) {
                                    desk.local.tutorial.blocked = true;
                                } else if desk.local.tutorial.pending.is_some() {
                                    desk.local.tutorial.pending = Some(desk.guide.encode());
                                }
                            }
                        }
                        File::Network => {
                            if let Some(bytes) = &desk.local.network.prior {
                                if let Some(network) = settings::Network::decode(bytes) {
                                    desk.restore_network(network);
                                    if desk.local.network.pending.is_some() {
                                        desk.local.network.pending =
                                            Some(desk.settings.network.encode());
                                    }
                                } else {
                                    desk.local.network.blocked = true;
                                }
                            }
                        }
                        File::Detection => {
                            if let Some(raw) = &desk.local.detection.prior
                                && let Some(cached) = Detection::decode_cache(raw, now())
                                && desk.local.scans.accept_cache()
                            {
                                desk.scan = Some(cached.into_snapshot());
                            }
                        }
                    }
                    desk.flush_local(file, w, c);
                    c.notify();
                });
            })
            .detach();
        }
    }

    pub(super) fn save_appearance(
        &mut self,
        change: Change,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.local.root.is_none() {
            return;
        }
        self.local.changed |= change as u8;
        self.local.appearance.pending = Some(self.appearance().encode());
        self.flush_local(File::Appearance, w, cx);
    }

    pub(super) fn save_network(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.local.root.is_some() {
            self.local.network.pending = Some(self.settings.network.encode());
            self.flush_local(File::Network, w, cx);
        }
    }

    pub(super) fn save_guide_progress(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.local.root.is_some() {
            self.local.tutorial.pending = Some(self.guide.encode());
            self.flush_local(File::Tutorial, w, cx);
        }
    }

    fn flush_local(&mut self, file: File, w: &mut Window, cx: &mut Context<Self>) {
        let Some(root) = self.local.root.clone() else {
            return;
        };
        let state = self.local.file(file);
        if state.blocked && state.pending.take().is_some() {
            if let Some(warning) = file.warning() {
                self.notice = Some(warning);
            }
            return;
        }
        let Some(bytes) = state.begin() else { return };
        let expected = state.prior.clone();
        cx.spawn_in(w, async move |this, cx| {
            let (bytes, result) = cx
                .background_executor()
                .spawn(async move {
                    let result =
                        workspace_state::replace(&root, file.slot(), &bytes, expected.as_deref());
                    (bytes, result)
                })
                .await;
            let _ = this.update_in(cx, |s, w, c| {
                s.local.file(file).finish(bytes, result.is_ok());
                if result.is_err()
                    && let Some(warning) = file.warning()
                {
                    s.notice = Some(warning);
                }
                s.flush_local(file, w, c);
                c.notify();
            });
        })
        .detach();
    }

    pub(super) fn invalidate_detection(&mut self) {
        self.local.scans.invalidate();
        self.scan = None;
        self.local.detection.pending = None;
    }

    pub(super) fn detect(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.scanning() || self.manager.busy() {
            return;
        }
        let planner::ScanDecision::Start(ticket) = self.local.scans.begin(now(), true, false)
        else {
            return;
        };
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async {
                    #[cfg(any(test, feature = "ui-tests"))]
                    {
                        Detection::default()
                    }
                    #[cfg(not(any(test, feature = "ui-tests")))]
                    {
                        planner::detect_local()
                    }
                })
                .await;
            let _ = this.update_in(cx, |s, window, c| {
                let completed = now();
                if !s.local.scans.finish(ticket, completed) {
                    return;
                }
                if s.local.root.is_some() {
                    s.local.detection.pending = result.encode_cache(completed);
                    s.flush_local(File::Detection, window, c);
                }
                s.scan = Some(result);
                c.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reopening_recovers_preferences_and_hints_without_reusing_the_scan() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("工作台");
        let prefs = Appearance {
            light: true,
            compact: true,
            paused: false,
        };
        let previous = prefs.encode();
        workspace_state::replace(&path, File::Appearance.slot(), &previous, None).unwrap();
        let detection = Detection::default().encode_cache(101).unwrap();
        workspace_state::replace(&path, File::Detection.slot(), &detection, None).unwrap();

        let mut reopened = LocalState::default();
        for file in [File::Appearance, File::Detection] {
            reopened
                .file(file)
                .initialize(workspace_state::load(&path, file.slot()));
        }
        let bytes = reopened.appearance.prior.as_deref().unwrap();
        assert_eq!(Appearance::decode(bytes), Some(prefs));
        let bytes = reopened.detection.prior.as_deref().unwrap();
        let hints = Detection::decode_cache(bytes, 201).unwrap().into_snapshot();
        assert!(hints.is_cached());
        assert!(hints.encode_cache(201).is_none());
        assert!(reopened.scans.accept_cache());
        assert!(!reopened.scans.has_current_result());

        // A second window saved before us. Reject our stale write without replacing its value.
        let fresh = Appearance {
            light: false,
            ..prefs
        }
        .encode();
        workspace_state::replace(&path, Slot::Appearance, &fresh, Some(&previous)).unwrap();
        reopened.appearance.pending = Some(
            Appearance {
                paused: true,
                ..prefs
            }
            .encode(),
        );
        let next = reopened.appearance.begin().unwrap();
        let write = workspace_state::replace(
            &path,
            Slot::Appearance,
            &next,
            reopened.appearance.prior.as_deref(),
        );
        assert!(write.is_err());
        reopened.appearance.finish(next, write.is_ok());
        assert!(reopened.appearance.blocked);
        assert_eq!(
            workspace_state::load(&path, Slot::Appearance).unwrap(),
            Some(fresh)
        );
        assert_eq!(
            workspace_state::read_previous(&path, Slot::Appearance).unwrap(),
            None
        );
        assert_eq!(
            workspace_state::load(&path, Slot::Detection).unwrap(),
            Some(detection)
        );
    }

    #[test]
    fn only_known_complete_settings_can_be_applied() {
        let p = Appearance {
            light: false,
            paused: true,
            compact: true,
        };
        assert_eq!(Appearance::decode(&p.encode()), Some(p));
        for invalid in [
            &[1u8, 1, 0][..],
            &[1, 1, 0, 0, 0],
            &[1, 2, 0, 0],
            &[2, 0, 1, 0],
        ] {
            assert_eq!(Appearance::decode(invalid), None);
        }
    }

    #[test]
    fn late_restore_respects_only_the_fields_the_user_changed() {
        let stored = Appearance {
            light: true,
            paused: false,
            compact: true,
        };
        let live = Appearance {
            light: false,
            paused: true,
            compact: false,
        };
        assert_eq!(
            merge(live, stored, Change::Theme as u8),
            Appearance {
                light: false,
                ..stored
            }
        );
        assert_eq!(
            merge(live, stored, Change::ResetColorsAndMotion as u8),
            Appearance {
                compact: true,
                ..live
            }
        );
        assert_eq!(
            merge(live, stored, Change::Sidebar as u8),
            Appearance {
                compact: false,
                ..stored
            }
        );
    }

    #[test]
    fn rapid_clicks_wait_for_initial_read_then_coalesce_against_saved_result() {
        let mut state = Writes {
            pending: Some(vec![1]),
            ..Default::default()
        };
        assert!(state.begin().is_none());
        state.initialize(Ok(Some(vec![0])));
        let first = state.begin().unwrap();
        state.pending = Some(vec![2]);
        assert!(state.begin().is_none());
        state.pending = Some(vec![3]);
        state.finish(first, true);
        assert_eq!(state.prior, Some(vec![1]));
        assert_eq!(state.begin().unwrap(), vec![3]);
        state.pending = Some(vec![4]);
        state.finish(vec![3], false);
        assert!(state.begin().is_none());
        assert_eq!(state.prior, Some(vec![1]));
        assert!(state.blocked);
    }

    #[test]
    fn late_scan_after_install_cannot_publish_or_persist_old_results() {
        let mut state = LocalState::default();
        assert!(state.scans.accept_cache());
        let planner::ScanDecision::Start(old) = state.scans.begin(1000, true, false) else {
            panic!("missing scan")
        };
        state.scans.invalidate();
        assert!(!state.scans.finish(old, 1200));
        assert!(!state.scans.accept_cache());
        assert!(!state.scans.has_current_result());
    }
}
