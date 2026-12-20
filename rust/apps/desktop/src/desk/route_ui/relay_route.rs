#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SiteId {
    Solov,
    SolovApi,
}
impl SiteId {
    pub fn parse_strict(s: &str) -> Option<Self> {
        match s {
            "solov" => Some(Self::Solov),
            "solov-api" => Some(Self::SolovApi),
            _ => None,
        }
    }
    pub fn resolve_tolerant(s: Option<&str>) -> Self {
        match s {
            Some("solov-api") => Self::SolovApi,
            _ => Self::Solov,
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Line {
    Primary,
    Direct,
}
impl Line {
    pub fn parse_strict(s: &str) -> Option<Self> {
        match s {
            "primary" => Some(Self::Primary),
            "direct" => Some(Self::Direct),
            _ => None,
        }
    }
    pub const fn name(self) -> &'static str {
        match self {
            Self::Primary => "线路1",
            Self::Direct => "线路2",
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pref {
    Auto,
    Pinned(Line),
}
impl Pref {
    pub fn parse_strict(s: &str) -> Option<Self> {
        if s == "auto" {
            Some(Self::Auto)
        } else {
            Line::parse_strict(s).map(Self::Pinned)
        }
    }
    pub const fn label(self) -> &'static str {
        match self {
            Self::Auto => "自动（推荐）",
            Self::Pinned(Line::Primary) => "只用线路1",
            Self::Pinned(Line::Direct) => "只用线路2",
        }
    }
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RoutePrefs {
    pub solov: Option<Pref>,
    pub solov_api: Option<Pref>,
}
impl RoutePrefs {
    pub fn selection(self, site: SiteId) -> Pref {
        match site {
            SiteId::Solov => self.solov,
            SiteId::SolovApi => self.solov_api,
        }
        .unwrap_or(Pref::Auto)
    }
    pub fn set(mut self, site: SiteId, p: Pref) -> Self {
        match site {
            SiteId::Solov => self.solov = Some(p),
            SiteId::SolovApi => self.solov_api = Some(p),
        }
        self
    }
    fn non_empty(self) -> Option<Self> {
        (self.solov.is_some() || self.solov_api.is_some()).then_some(self)
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RouteLine {
    pub line: Line,
    pub settled: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeReason {
    Startup,
    HealthFailed,
    LineDown,
    Recovered,
    PayloadTooLarge,
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SiteConclusion {
    pub line: Option<Line>,
    pub change: Option<(Line, ChangeReason)>,
    pub hold_at: Option<u64>,
}

pub fn parse_prefs(entries: &[(&str, &str)]) -> Option<RoutePrefs> {
    entries
        .iter()
        .fold(RoutePrefs::default(), |a, &(s, p)| {
            SiteId::parse_strict(s)
                .zip(Pref::parse_strict(p))
                .map_or(a, |(id, v)| a.set(id, v))
        })
        .non_empty()
}
pub fn parse_prefs_strict(entries: &[(&str, &str)]) -> Result<Option<RoutePrefs>, &'static str> {
    const ERR: &str = "无法使用这条连接线路，请重新选择";
    entries
        .iter()
        .try_fold(RoutePrefs::default(), |a, &(s, p)| {
            Ok(a.set(
                SiteId::parse_strict(s).ok_or(ERR)?,
                Pref::parse_strict(p).ok_or(ERR)?,
            ))
        })
        .map(RoutePrefs::non_empty)
}
pub fn merge_prefs(base: Option<RoutePrefs>, update: Option<RoutePrefs>) -> Option<RoutePrefs> {
    let (b, u) = (base.unwrap_or_default(), update.unwrap_or_default());
    RoutePrefs {
        solov: u.solov.or(b.solov),
        solov_api: u.solov_api.or(b.solov_api),
    }
    .non_empty()
}
pub fn build_route_patch(saved: Option<RoutePrefs>, site: &str, pref: &str) -> Option<RoutePrefs> {
    Some(
        saved
            .unwrap_or_default()
            .set(SiteId::parse_strict(site)?, Pref::parse_strict(pref)?),
    )
}
pub fn needs_restart(saved: Option<RoutePrefs>, active: Option<RoutePrefs>) -> bool {
    let (s, a) = (saved.unwrap_or_default(), active.unwrap_or_default());
    s.selection(SiteId::Solov) != a.selection(SiteId::Solov)
        || s.selection(SiteId::SolovApi) != a.selection(SiteId::SolovApi)
}
pub fn route_options(site: &str) -> &'static [(Pref, &'static str)] {
    const OPTS: [(Pref, &str); 3] = [
        (Pref::Auto, Pref::Auto.label()),
        (
            Pref::Pinned(Line::Primary),
            Pref::Pinned(Line::Primary).label(),
        ),
        (
            Pref::Pinned(Line::Direct),
            Pref::Pinned(Line::Direct).label(),
        ),
    ];
    if SiteId::parse_strict(site).is_some() {
        &OPTS
    } else {
        &[]
    }
}
pub const fn auto_preferred_line(site: SiteId) -> Line {
    match site {
        SiteId::Solov => Line::Direct,
        SiteId::SolovApi => Line::Primary,
    }
}
pub const fn auto_backup_line(site: SiteId) -> Line {
    match auto_preferred_line(site) {
        Line::Direct => Line::Primary,
        Line::Primary => Line::Direct,
    }
}
pub fn retire_direct_first(site: SiteId, c: SiteConclusion) -> SiteConclusion {
    if auto_preferred_line(site) == Line::Direct || c.line != Some(Line::Direct) {
        return c;
    }
    if matches!(
        c.change,
        Some((
            Line::Direct,
            ChangeReason::HealthFailed | ChangeReason::LineDown | ChangeReason::PayloadTooLarge
        ))
    ) {
        c
    } else {
        SiteConclusion::default()
    }
}
pub fn startup_auto_line(site: SiteId, stored: SiteConclusion) -> RouteLine {
    if let Some(line) = retire_direct_first(site, stored).line {
        return RouteLine {
            line,
            settled: true,
        };
    }
    match site {
        SiteId::Solov => RouteLine {
            line: Line::Direct,
            settled: true,
        },
        SiteId::SolovApi => RouteLine {
            line: Line::Primary,
            settled: false,
        },
    }
}
pub fn parse_reported_line(line: &str, settled: Option<bool>) -> Option<RouteLine> {
    Some(RouteLine {
        line: Line::parse_strict(line)?,
        settled: settled == Some(true),
    })
}
pub fn resolve_route_line(pref: Pref, reported: Option<RouteLine>) -> RouteLine {
    match pref {
        Pref::Pinned(line) => RouteLine {
            line,
            settled: true,
        },
        Pref::Auto => reported.unwrap_or(RouteLine {
            line: Line::Primary,
            settled: false,
        }),
    }
}
pub fn migration_target(pref: Pref, reported: Option<RouteLine>) -> Option<Line> {
    let r = resolve_route_line(pref, reported);
    r.settled.then_some(r.line)
}
pub fn format_active_route(
    site_raw: Option<&str>,
    active: Option<RoutePrefs>,
    reported: impl Fn(SiteId) -> Option<RouteLine>,
) -> String {
    let site = SiteId::resolve_tolerant(site_raw);
    match active.unwrap_or_default().selection(site) {
        Pref::Pinned(l) => format!("只用{}", l.name()),
        Pref::Auto => format!(
            "自动（这次用的是{}）",
            resolve_route_line(Pref::Auto, reported(site)).line.name()
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dual_site_prefs_and_restart() {
        assert_eq!(
            (
                parse_prefs(&[]),
                merge_prefs(None, None),
                parse_prefs_strict(&[])
            ),
            (None, None, Ok(None))
        );
        assert_eq!(
            parse_prefs(&[
                ("solov", "direct"),
                ("solov", "bad"),
                ("solov-api", "backup"),
                ("sub2api", "auto")
            ]),
            Some(RoutePrefs {
                solov: Some(Pref::Pinned(Line::Direct)),
                solov_api: None
            })
        );
        assert_eq!(
            parse_prefs(&[("solov", "DIRECT"), ("unknown", "primary")]),
            None
        );
        assert!(
            parse_prefs_strict(&[("sub2api", "auto")]).is_err()
                && parse_prefs_strict(&[("solov", "https://evil.invalid")]).is_err()
        );
        let base = parse_prefs_strict(&[("solov", "direct"), ("solov-api", "direct")]).unwrap();
        let merged = merge_prefs(
            base,
            parse_prefs(&[("solov", "auto"), ("solov-api", "backup")]),
        );
        assert_eq!(
            merged,
            Some(RoutePrefs {
                solov: Some(Pref::Auto),
                solov_api: Some(Pref::Pinned(Line::Direct))
            })
        );
        assert_eq!(
            build_route_patch(merged, "solov", "primary"),
            Some(RoutePrefs {
                solov: Some(Pref::Pinned(Line::Primary)),
                solov_api: Some(Pref::Pinned(Line::Direct))
            })
        );
        assert_eq!(build_route_patch(merged, "sub2api", "direct"), None);
        assert!(
            !needs_restart(None, None)
                && !needs_restart(
                    parse_prefs(&[("solov", "auto")]),
                    parse_prefs(&[("solov", "auto"), ("solov-api", "auto")])
                )
        );
        assert!(needs_restart(parse_prefs(&[("solov", "direct")]), None));
        assert!(needs_restart(
            parse_prefs(&[("solov", "primary"), ("solov-api", "auto")]),
            parse_prefs(&[("solov", "primary"), ("solov-api", "primary")])
        ));
        for s in ["solov", "solov-api"] {
            assert_eq!(
                route_options(s).iter().map(|&(_, l)| l).collect::<Vec<_>>(),
                ["自动（推荐）", "只用线路1", "只用线路2"]
            );
        }
        assert!(route_options("sub2api").is_empty());
    }
    #[test]
    fn legacy_migration_and_auto_order() {
        assert_eq!(
            (
                auto_preferred_line(SiteId::Solov),
                auto_backup_line(SiteId::Solov)
            ),
            (Line::Direct, Line::Primary)
        );
        assert_eq!(
            (
                auto_preferred_line(SiteId::SolovApi),
                auto_backup_line(SiteId::SolovApi)
            ),
            (Line::Primary, Line::Direct)
        );
        for ch in [
            None,
            Some((Line::Direct, ChangeReason::Startup)),
            Some((Line::Direct, ChangeReason::Recovered)),
            Some((Line::Primary, ChangeReason::HealthFailed)),
        ] {
            let c = SiteConclusion {
                line: Some(Line::Direct),
                change: ch,
                hold_at: Some(9),
            };
            assert_eq!(
                retire_direct_first(SiteId::SolovApi, c),
                SiteConclusion::default()
            );
            assert_eq!(
                startup_auto_line(SiteId::SolovApi, c),
                RouteLine {
                    line: Line::Primary,
                    settled: false
                }
            );
        }
        for r in [
            ChangeReason::HealthFailed,
            ChangeReason::LineDown,
            ChangeReason::PayloadTooLarge,
        ] {
            let c = SiteConclusion {
                line: Some(Line::Direct),
                change: Some((Line::Direct, r)),
                hold_at: Some(42),
            };
            assert_eq!(retire_direct_first(SiteId::SolovApi, c), c);
            assert_eq!(
                startup_auto_line(SiteId::SolovApi, c),
                RouteLine {
                    line: Line::Direct,
                    settled: true
                }
            );
        }
        let solov_direct = SiteConclusion {
            line: Some(Line::Direct),
            change: None,
            hold_at: None,
        };
        assert_eq!(
            startup_auto_line(SiteId::Solov, SiteConclusion::default()),
            RouteLine {
                line: Line::Direct,
                settled: true
            }
        );
        assert_eq!(
            retire_direct_first(SiteId::Solov, solov_direct),
            solov_direct
        );
    }
    #[test]
    fn route_resolution_and_active_display() {
        assert_eq!(
            resolve_route_line(Pref::Auto, parse_reported_line("backup", Some(true))),
            RouteLine {
                line: Line::Primary,
                settled: false
            }
        );
        assert_eq!(
            migration_target(Pref::Auto, parse_reported_line("direct", None)),
            None
        );
        assert_eq!(
            migration_target(Pref::Auto, parse_reported_line("direct", Some(true))),
            Some(Line::Direct)
        );
        assert_eq!(
            migration_target(
                Pref::Pinned(Line::Primary),
                parse_reported_line("direct", Some(true))
            ),
            Some(Line::Primary)
        );
        let active = parse_prefs(&[("solov", "direct")]);
        for s in [Some("solov"), Some("sub2api"), None] {
            assert_eq!(format_active_route(s, active, |_| None), "只用线路2");
        }
        assert_eq!(
            format_active_route(Some("solov-api"), active, |_| None),
            "自动（这次用的是线路1）"
        );
        let auto_direct = format_active_route(Some("solov-api"), active, |s| {
            (s == SiteId::SolovApi).then_some(RouteLine {
                line: Line::Direct,
                settled: true,
            })
        });
        assert_eq!(auto_direct, "自动（这次用的是线路2）");
        assert!(
            ["http", "solov", "CF", "洛杉矶"]
                .iter()
                .all(|w| !auto_direct.contains(w))
        );
        assert_eq!(
            format_active_route(
                Some("solov-api"),
                parse_prefs(&[("solov-api", "primary")]),
                |_| Some(RouteLine {
                    line: Line::Direct,
                    settled: true
                })
            ),
            "只用线路1"
        );
    }
}
