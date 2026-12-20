#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MirrorPolicy {
    Auto,
    MirrorFirst,
    OfficialFirst,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinnedMirrorPolicy {
    MirrorFirst,
    OfficialFirst,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetworkRegion {
    MainlandChina,
    OutsideMainlandChina,
    Unknown,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadSource {
    Mirror,
    Official,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallSource {
    Winget,
    Remote(DownloadSource),
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scenario {
    NpmCliOfficialPrecheck,
    NpmCli,
    NpmVersionCheck,
    NodeWindows { prefer_winget: bool },
    NodeUnix,
    GitWindows,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    TryNext(InstallSource),
    StopAbort,
    StopExhausted,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure<'a> {
    Cancelled,
    Transient,
    GrokLinkRollback,
    NpmCopyingInUse,
    NpmOutput {
        detail: &'a str,
        writing_in_use: bool,
    },
    WinMsiBusy1618,
    WinElevationDeclined,
    GitPostVerifyMissing,
}

pub const UI_POLICY_OPTIONS: [(MirrorPolicy, &str); 3] = [
    (MirrorPolicy::Auto, "自动判断"),
    (MirrorPolicy::MirrorFirst, "国内镜像"),
    (MirrorPolicy::OfficialFirst, "官方源"),
];
pub const REMOTE_SOURCE_COUNT: usize = 2;

pub fn parse_persisted_policy(raw: Option<&str>) -> Option<PinnedMirrorPolicy> {
    match raw {
        Some("mirror-first") => Some(PinnedMirrorPolicy::MirrorFirst),
        Some("official-first") => Some(PinnedMirrorPolicy::OfficialFirst),
        _ => None,
    }
}
pub fn parse_update_policy(raw: Option<&str>) -> Option<MirrorPolicy> {
    match raw {
        Some("auto") => Some(MirrorPolicy::Auto),
        Some("mirror-first") => Some(MirrorPolicy::MirrorFirst),
        Some("official-first") => Some(MirrorPolicy::OfficialFirst),
        _ => None,
    }
}
pub fn merge_policy(
    base: Option<PinnedMirrorPolicy>,
    update: Option<MirrorPolicy>,
) -> Option<PinnedMirrorPolicy> {
    match update {
        Some(MirrorPolicy::Auto) => None,
        Some(MirrorPolicy::MirrorFirst) => Some(PinnedMirrorPolicy::MirrorFirst),
        Some(MirrorPolicy::OfficialFirst) => Some(PinnedMirrorPolicy::OfficialFirst),
        None => base,
    }
}
pub fn ui_policy(persisted: Option<PinnedMirrorPolicy>) -> MirrorPolicy {
    match persisted {
        None => MirrorPolicy::Auto,
        Some(PinnedMirrorPolicy::MirrorFirst) => MirrorPolicy::MirrorFirst,
        Some(PinnedMirrorPolicy::OfficialFirst) => MirrorPolicy::OfficialFirst,
    }
}
pub fn effective_network_region(policy: MirrorPolicy, detected: NetworkRegion) -> NetworkRegion {
    match policy {
        MirrorPolicy::MirrorFirst => NetworkRegion::MainlandChina,
        MirrorPolicy::OfficialFirst => NetworkRegion::OutsideMainlandChina,
        MirrorPolicy::Auto => detected,
    }
}
pub fn resolve_install_region(
    persisted: Option<PinnedMirrorPolicy>,
    accelerated: bool,
    detected: NetworkRegion,
) -> (NetworkRegion, bool) {
    match (persisted, accelerated) {
        (Some(pin), _) => (
            effective_network_region(ui_policy(Some(pin)), NetworkRegion::Unknown),
            false,
        ),
        (None, true) => (NetworkRegion::OutsideMainlandChina, false),
        (None, false) => (detected, true),
    }
}
pub fn ordered_download_sources(region: NetworkRegion) -> [DownloadSource; REMOTE_SOURCE_COUNT] {
    if region == NetworkRegion::OutsideMainlandChina {
        [DownloadSource::Official, DownloadSource::Mirror]
    } else {
        [DownloadSource::Mirror, DownloadSource::Official]
    }
}
pub fn source_plan(
    scenario: Scenario,
    pre_route: NetworkRegion,
    download: NetworkRegion,
) -> Vec<InstallSource> {
    if matches!(scenario, Scenario::NpmCliOfficialPrecheck) {
        return vec![InstallSource::Remote(DownloadSource::Official)];
    }
    let [first, second] = ordered_download_sources(download).map(InstallSource::Remote);
    if matches!(
        scenario,
        Scenario::NodeWindows {
            prefer_winget: true
        }
    ) && pre_route == NetworkRegion::OutsideMainlandChina
    {
        vec![InstallSource::Winget, first, second]
    } else {
        vec![first, second]
    }
}
pub fn is_machine_bound_npm_failure(detail: &str, writing_in_use: bool) -> bool {
    let has = |tok: &str| {
        detail
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .any(|w| w == tok)
    };
    has("ENOSPC")
        || (writing_in_use && ["EBUSY", "ETXTBSY", "EPERM", "EACCES"].into_iter().any(has))
}
pub fn decide_fallback(
    scenario: Scenario,
    plan: &[InstallSource],
    idx: usize,
    failure: Failure<'_>,
) -> Decision {
    let abort = match (plan.get(idx), scenario, failure) {
        (_, _, Failure::Cancelled) => true,
        (Some(InstallSource::Winget), _, _) => false,
        (_, Scenario::NpmCli, Failure::GrokLinkRollback | Failure::NpmCopyingInUse) => true,
        (
            _,
            Scenario::NpmCli,
            Failure::NpmOutput {
                detail,
                writing_in_use,
            },
        ) => is_machine_bound_npm_failure(detail, writing_in_use),
        (
            _,
            Scenario::NodeWindows { .. },
            Failure::WinMsiBusy1618 | Failure::WinElevationDeclined,
        ) => true,
        (_, Scenario::GitWindows, Failure::GitPostVerifyMissing) => true,
        _ => false,
    };
    if abort {
        Decision::StopAbort
    } else {
        plan.get(idx + 1)
            .copied()
            .map_or(Decision::StopExhausted, Decision::TryNext)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use {
        Decision as D, DownloadSource as DS, Failure as F, InstallSource as IS, MirrorPolicy as MP,
        NetworkRegion as NR, PinnedMirrorPolicy as PP, Scenario as S,
    };

    #[test]
    fn policy_normalization_and_merge() {
        assert_eq!(
            UI_POLICY_OPTIONS,
            [
                (MP::Auto, "自动判断"),
                (MP::MirrorFirst, "国内镜像"),
                (MP::OfficialFirst, "官方源")
            ]
        );
        for bad in [None, Some("auto"), Some("fastest-first"), Some("")] {
            assert_eq!(parse_persisted_policy(bad), None);
        }
        let (m, o) = (
            parse_persisted_policy(Some("mirror-first")),
            parse_persisted_policy(Some("official-first")),
        );
        assert_eq!(
            (m, o, ui_policy(None), ui_policy(m), ui_policy(o)),
            (
                Some(PP::MirrorFirst),
                Some(PP::OfficialFirst),
                MP::Auto,
                MP::MirrorFirst,
                MP::OfficialFirst
            )
        );
        assert_eq!(
            (
                merge_policy(o, parse_update_policy(Some("fastest-first"))),
                merge_policy(o, parse_update_policy(None))
            ),
            (o, o)
        );
        assert_eq!(
            (
                merge_policy(o, parse_update_policy(Some("mirror-first"))),
                merge_policy(o, parse_update_policy(Some("official-first")))
            ),
            (m, o)
        );
        assert_eq!(merge_policy(o, parse_update_policy(Some("auto"))), None);
    }

    #[test]
    fn region_priority_and_source_plans() {
        assert_eq!(
            effective_network_region(MP::Auto, NR::OutsideMainlandChina),
            NR::OutsideMainlandChina
        );
        assert_eq!(
            resolve_install_region(Some(PP::MirrorFirst), true, NR::OutsideMainlandChina),
            (NR::MainlandChina, false)
        );
        assert_eq!(
            resolve_install_region(Some(PP::OfficialFirst), false, NR::MainlandChina),
            (NR::OutsideMainlandChina, false)
        );
        assert_eq!(
            (
                resolve_install_region(None, true, NR::MainlandChina),
                resolve_install_region(None, false, NR::Unknown)
            ),
            ((NR::OutsideMainlandChina, false), (NR::Unknown, true))
        );
        assert_eq!(
            (
                ordered_download_sources(NR::MainlandChina),
                ordered_download_sources(NR::Unknown)
            ),
            ([DS::Mirror, DS::Official], [DS::Mirror, DS::Official])
        );
        assert_eq!(
            ordered_download_sources(NR::OutsideMainlandChina),
            [DS::Official, DS::Mirror]
        );
        let (m, o) = (IS::Remote(DS::Mirror), IS::Remote(DS::Official));
        assert_eq!(
            source_plan(
                S::NpmCliOfficialPrecheck,
                NR::MainlandChina,
                NR::MainlandChina
            ),
            vec![o]
        );
        assert_eq!(
            source_plan(
                S::NodeWindows {
                    prefer_winget: true
                },
                NR::OutsideMainlandChina,
                NR::OutsideMainlandChina
            ),
            vec![IS::Winget, o, m]
        );
        assert_eq!(
            source_plan(
                S::NodeWindows {
                    prefer_winget: true
                },
                NR::MainlandChina,
                NR::OutsideMainlandChina
            ),
            vec![o, m]
        );
        assert_eq!(
            source_plan(
                S::NodeWindows {
                    prefer_winget: true
                },
                NR::Unknown,
                NR::Unknown
            ),
            vec![m, o]
        );
        assert_eq!(
            source_plan(
                S::NodeWindows {
                    prefer_winget: false
                },
                NR::OutsideMainlandChina,
                NR::OutsideMainlandChina
            ),
            vec![o, m]
        );
    }

    #[test]
    fn fallback_chains_and_stop_conditions() {
        let (m, o) = (IS::Remote(DS::Mirror), IS::Remote(DS::Official));
        let cli = source_plan(S::NpmCli, NR::MainlandChina, NR::MainlandChina);
        assert_eq!(
            (
                decide_fallback(S::NpmCli, &cli, 0, F::Transient),
                decide_fallback(S::NpmCli, &cli, 1, F::Transient)
            ),
            (D::TryNext(o), D::StopExhausted)
        );
        assert_eq!(
            decide_fallback(
                S::NpmCli,
                &cli,
                0,
                F::NpmOutput {
                    detail: "ENOSPC: write",
                    writing_in_use: false
                }
            ),
            D::StopAbort
        );
        for code in ["EBUSY", "ETXTBSY", "EPERM", "EACCES"] {
            assert_eq!(
                decide_fallback(
                    S::NpmCli,
                    &cli,
                    0,
                    F::NpmOutput {
                        detail: code,
                        writing_in_use: true
                    }
                ),
                D::StopAbort
            );
            assert_eq!(
                decide_fallback(
                    S::NpmCli,
                    &cli,
                    0,
                    F::NpmOutput {
                        detail: code,
                        writing_in_use: false
                    }
                ),
                D::TryNext(o)
            );
        }
        assert_eq!(
            decide_fallback(
                S::NpmCli,
                &cli,
                0,
                F::NpmOutput {
                    detail: "XEBUSYX ENOSPCY",
                    writing_in_use: true
                }
            ),
            D::TryNext(o)
        );
        assert_eq!(
            (
                decide_fallback(S::NpmCli, &cli, 0, F::NpmCopyingInUse),
                decide_fallback(S::NpmCli, &cli, 0, F::GrokLinkRollback)
            ),
            (D::StopAbort, D::StopAbort)
        );
        assert_eq!(
            decide_fallback(S::NpmCliOfficialPrecheck, &[o], 0, F::Transient),
            D::StopExhausted
        );
        let wn = source_plan(
            S::NodeWindows {
                prefer_winget: true,
            },
            NR::OutsideMainlandChina,
            NR::OutsideMainlandChina,
        );
        assert_eq!(
            (
                decide_fallback(
                    S::NodeWindows {
                        prefer_winget: true
                    },
                    &wn,
                    0,
                    F::Transient
                ),
                decide_fallback(
                    S::NodeWindows {
                        prefer_winget: true
                    },
                    &wn,
                    0,
                    F::Cancelled
                )
            ),
            (D::TryNext(o), D::StopAbort)
        );
        assert_eq!(
            (
                decide_fallback(
                    S::NodeWindows {
                        prefer_winget: true
                    },
                    &wn,
                    1,
                    F::WinMsiBusy1618
                ),
                decide_fallback(
                    S::NodeWindows {
                        prefer_winget: true
                    },
                    &wn,
                    1,
                    F::WinElevationDeclined
                )
            ),
            (D::StopAbort, D::StopAbort)
        );
        assert_eq!(
            (
                decide_fallback(
                    S::NodeWindows {
                        prefer_winget: true
                    },
                    &wn,
                    1,
                    F::Transient
                ),
                decide_fallback(
                    S::NodeWindows {
                        prefer_winget: true
                    },
                    &wn,
                    2,
                    F::Transient
                )
            ),
            (D::TryNext(m), D::StopExhausted)
        );
        let unix = source_plan(S::NodeUnix, NR::Unknown, NR::Unknown);
        assert_eq!(
            (
                decide_fallback(S::NodeUnix, &unix, 0, F::Transient),
                decide_fallback(S::NodeUnix, &unix, 0, F::Cancelled)
            ),
            (D::TryNext(o), D::StopAbort)
        );
        assert_eq!(
            (
                decide_fallback(S::NpmVersionCheck, &cli, 0, F::Transient),
                decide_fallback(S::NpmVersionCheck, &cli, 0, F::Cancelled)
            ),
            (D::TryNext(o), D::StopAbort)
        );
        let git = source_plan(S::GitWindows, NR::MainlandChina, NR::MainlandChina);
        assert_eq!(
            (
                decide_fallback(S::GitWindows, &git, 0, F::Transient),
                decide_fallback(S::GitWindows, &git, 0, F::GitPostVerifyMissing)
            ),
            (D::TryNext(o), D::StopAbort)
        );
    }
}
