//! Display-only WorkBuddy inventory. Neither edition has a download target.
//! Run on a worker under the installation lock. No launch authority is returned.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Edition {
    Domestic,
    International,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct App {
    pub edition: Edition,
    pub personal: bool,
    pub version: String,
    /// A failed process query must not authorize editing a running app's settings.
    pub running: Option<bool>,
}

#[cfg(target_os = "macos")]
pub use native::detect;

#[cfg(any(target_os = "macos", test))]
pub(crate) use policy::{publisher, valid_version};

#[cfg(any(target_os = "macos", test))]
mod policy {
    use super::{App, Edition};
    use crate::desktop_macos::BundleEvidence;
    use crate::mac_inventory::{Root, personal};
    use std::path::PathBuf;

    pub(crate) const TEAM: &str = "FN2V63AD2J";
    pub(super) const INVALID: &str = "无法核实 WorkBuddy 的身份、签名、版本或系统兼容性。";
    const EDITIONS: [Edition; 2] = [Edition::Domestic, Edition::International];

    impl Edition {
        fn identity(self) -> (&'static str, &'static str, &'static str) {
            match self {
                Self::Domestic => ("WorkBuddy.app", "com.tencent.workbuddy.mac", TEAM),
                Self::International => ("WorkBuddy AI.app", "com.workbuddy.workbuddy-ai", TEAM),
            }
        }
    }

    // Only mac_bundle's installed-app path consults this closed list. A signed
    // bundle of the other edition with a swapped filename is still invalid.
    pub(crate) fn publisher(name: &str) -> Option<(&'static str, &'static str, &'static str)> {
        EDITIONS
            .into_iter()
            .map(Edition::identity)
            .find(|&(bundle, _, _)| bundle == name)
    }

    // A display version can include a build number or suffix. It is never
    // compared against an update feed or used as an executable selector.
    pub(crate) fn valid_version(version: &str) -> bool {
        version.len() <= 101
            && version.as_bytes().first().is_some_and(u8::is_ascii_digit)
            && version
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".+_-".contains(&b))
    }

    fn verified(edition: Edition, arch: &str, proof: &BundleEvidence) -> bool {
        let (bundle, identifier, team) = edition.identity();
        let chip = match arch {
            "x64" | "x86_64" => "x64",
            "arm64" | "aarch64" => "arm64",
            _ => return false,
        };
        proof.bundle == bundle
            && proof.identifier == identifier
            && proof.team == team
            && valid_version(&proof.version)
            && (proof.arch == chip || proof.arch == "universal")
            && proof.codesign_ok
            && proof.gatekeeper_ok
            && proof.plain_bundle
            && proof.minimum_os_met
    }

    type Inspection = Result<Option<(PathBuf, BundleEvidence)>, &'static str>;

    // Keep all verified copies, in display order. A second copy can be using
    // the same settings even when the one shown first is not running.
    pub(super) fn collect(
        arch: &str,
        home: Option<&str>,
        mut inspect: impl FnMut(Root<'_>, &'static str) -> Inspection,
        processes: impl FnOnce() -> Option<Vec<u8>>,
    ) -> Result<Vec<App>, &'static str> {
        let mut copies = Vec::new();
        let mut failure = None;
        for edition in EDITIONS {
            let (name, _, _) = edition.identity();
            for root in [Ok(Root::System), personal(home)] {
                let result = root.and_then(|dir| inspect(dir, name));
                let reason = match result {
                    Ok(None) => continue,
                    Err(reason) => reason,
                    Ok(Some((path, proof))) if verified(edition, arch, &proof) => {
                        let app = App {
                            edition,
                            personal: matches!(root, Ok(Root::Personal(_))),
                            version: proof.version,
                            running: None,
                        };
                        copies.push((app, path));
                        continue;
                    }
                    Ok(Some(_)) => INVALID,
                };
                failure.get_or_insert(reason);
            }
        }
        if copies.is_empty() {
            return failure.map_or(Ok(Vec::new()), Err);
        }

        // One bounded comm-only snapshot, taken after the expensive signature
        // checks. Never persist process names, paths, arguments or diagnostics.
        let bytes = processes();
        let listing = bytes
            .as_deref()
            .and_then(|data| std::str::from_utf8(data).ok())
            .filter(|text| {
                text.ends_with('\n')
                    && !text.contains('\0')
                    && text.lines().any(|line| line.trim_start().starts_with('/'))
            });
        Ok(copies
            .into_iter()
            .map(|(mut app, path)| {
                app.running = listing.zip(path.to_str()).map(|(text, bundle)| {
                    let prefix = format!("{bundle}/Contents/MacOS/");
                    text.lines().any(|line| {
                        line.trim()
                            .strip_prefix(&prefix)
                            .is_some_and(|leaf| !leaf.is_empty() && !leaf.contains('/'))
                    })
                });
                app
            })
            .collect())
    }
}

#[cfg(target_os = "macos")]
mod native {
    use super::App;
    use super::policy::{INVALID, collect};
    use crate::mac_bundle;
    use crate::mac_inventory::{directory_id, locate};
    use rustix::process::{geteuid, getuid};
    use xingmang_distribution::desktop_sources::Failure;
    use xingmang_tool_planner::Tool;

    const CHANGED: &str = "检查期间 WorkBuddy 发生了变化，请重新检查。";

    pub fn detect() -> Result<Vec<App>, &'static str> {
        let uid = geteuid();
        if uid.is_root() || uid != getuid() {
            return Err("请以普通用户身份检查 WorkBuddy。");
        }
        let uid = uid.as_raw();
        let (arch, os) = mac_bundle::machine().map_err(|_| "无法核实 Mac 的处理器或系统版本。")?;
        let home = std::env::var("HOME").ok();
        collect(
            arch,
            home.as_deref(),
            |root, name| {
                let Some((path, pinned)) = locate(root, name, uid)? else {
                    return Ok(None);
                };
                let proof = mac_bundle::inspect_installed(Tool::WorkBuddy, &path, &os).map_err(
                    |reason| match reason {
                        Failure::PermissionDenied => "无法核实 WorkBuddy 的访问权限。",
                        Failure::Unavailable => "未能完成系统验证，请稍后重试。",
                        _ => INVALID,
                    },
                )?;
                let (_, current) = locate(root, name, uid)?.ok_or(CHANGED)?;
                if directory_id(&current)? != directory_id(&pinned)? {
                    return Err(CHANGED);
                }
                Ok(Some((path, proof)))
            },
            || mac_bundle::running_executables().ok(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::policy::{INVALID, collect};
    use super::*;
    use crate::desktop_macos::BundleEvidence;
    use crate::mac_inventory::Root::{self, Personal, System};
    use std::path::PathBuf;

    const HOME: Option<&str> = Some("/Users/小明");
    const LOCAL: &str = "WorkBuddy.app";
    const GLOBAL: &str = "WorkBuddy AI.app";

    fn copy(root: Root<'_>, name: &str) -> (PathBuf, BundleEvidence) {
        let dir = match root {
            System => String::new(),
            Personal(user) => format!("/Users/{user}"),
        };
        let (bundle, identifier, team) = publisher(name).unwrap();
        let proof = BundleEvidence {
            bundle: bundle.into(),
            identifier: identifier.into(),
            team: team.into(),
            version: "5.6.0".into(),
            arch: "universal".into(),
            codesign_ok: true,
            gatekeeper_ok: true,
            plain_bundle: true,
            minimum_os_met: true,
        };
        (format!("{dir}/Applications/{name}").into(), proof)
    }

    #[test]
    fn pins_exact_names_identifiers_and_publisher_without_a_download_target() {
        assert_eq!(
            publisher(LOCAL),
            Some((LOCAL, "com.tencent.workbuddy.mac", "FN2V63AD2J"))
        );
        assert_eq!(
            publisher(GLOBAL),
            Some((GLOBAL, "com.workbuddy.workbuddy-ai", "FN2V63AD2J"))
        );
        for bad in [
            "WorkBuddyAI.app",
            "workbuddy.app",
            "../WorkBuddy.app",
            "WorkBuddy",
        ] {
            assert!(publisher(bad).is_none());
        }
        assert!(
            crate::desktop_macos::mac_target(
                xingmang_tool_planner::Tool::WorkBuddy,
                "macos",
                "arm64"
            )
            .is_none()
        );
        for version in ["1.2.3", "5.5.6.101", "1.2.3-beta_2+45"] {
            assert!(valid_version(version));
        }
        for version in ["", "v5.5.6", "1\n", "1/2", &"1".repeat(102)] {
            assert!(!valid_version(version));
        }
    }

    #[test]
    fn keeps_display_order_and_checks_running_status_of_every_verified_copy() {
        let apps = collect(
            "arm64",
            HOME,
            |root, name| {
                let (path, mut proof) = copy(root, name);
                if root == Personal("小明") {
                    proof.version = "5.6.1".into();
                }
                Ok(Some((path, proof)))
            },
            || {
                Some(concat!(
                "/Applications/WorkBuddy.app.fake/Contents/MacOS/WorkBuddy\n",
                "/Applications/WorkBuddy.app/Contents/Frameworks/WorkBuddy\n",
                "/Users/小明/Applications/WorkBuddy.app/Contents/MacOS/Electron\n",
                "/Applications/WorkBuddy AI.app/Contents/MacOS/WorkBuddy AI\n",
                "/tmp/Users/小明/Applications/WorkBuddy AI.app/Contents/MacOS/WorkBuddy AI\n",
            ).as_bytes().to_vec())
            },
        )
        .unwrap();
        let rows = apps
            .iter()
            .map(|app| (app.edition, app.personal, app.version.as_str(), app.running))
            .collect::<Vec<_>>();
        use Edition::{Domestic, International};
        assert_eq!(
            rows,
            [
                (Domestic, false, "5.6.0", Some(false)),
                (Domestic, true, "5.6.1", Some(true)),
                (International, false, "5.6.0", Some(true)),
                (International, true, "5.6.1", Some(false)),
            ]
        );
    }

    #[test]
    fn a_valid_edition_survives_an_invalid_sibling_and_an_unknown_process_state() {
        for output in [
            None,
            Some(vec![]),
            Some(vec![0xff]),
            Some(b"partial".to_vec()),
        ] {
            let apps = collect(
                "x86_64",
                HOME,
                |root, name| {
                    if root == System {
                        return Err(INVALID);
                    }
                    let (path, mut proof) = copy(root, name);
                    if name == LOCAL {
                        proof.identifier = "com.workbuddy.workbuddy-ai".into();
                    }
                    Ok(Some((path, proof)))
                },
                || output,
            )
            .unwrap();
            assert_eq!(
                apps,
                [App {
                    edition: Edition::International,
                    personal: true,
                    version: "5.6.0".into(),
                    running: None,
                }]
            );
        }
    }

    #[test]
    fn distinguishes_absence_from_an_incomplete_search_or_unverified_bundle() {
        let absent = collect("arm64", HOME, |_, _| Ok(None), || panic!());
        assert_eq!(absent, Ok(Vec::new()));
        assert!(collect("arm64", Some("/tmp/x"), |_, _| Ok(None), || panic!()).is_err());
        for case in 0..9 {
            let result = collect(
                "aarch64",
                HOME,
                |root, name| {
                    if name != GLOBAL || root != System {
                        return Ok(None);
                    }
                    let (path, mut proof) = copy(root, name);
                    match case {
                        0 => proof.identifier = "com.tencent.workbuddy.mac".into(),
                        1 => proof.team = "OTHER".into(),
                        2 => proof.bundle = LOCAL.into(),
                        3 => proof.arch = "x64".into(),
                        4 => proof.minimum_os_met = false,
                        5 => proof.plain_bundle = false,
                        6 => proof.gatekeeper_ok = false,
                        7 => proof.codesign_ok = false,
                        _ => proof.version.clear(),
                    }
                    Ok(Some((path, proof)))
                },
                || panic!(),
            );
            assert_eq!(result, Err(INVALID));
        }
    }
}
