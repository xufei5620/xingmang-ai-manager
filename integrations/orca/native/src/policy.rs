//! Identity checks adapted from desktop-install/src/win_packages.rs and
//! distribution/src/desktop_sources.rs at 834cebe4b16f9ddfefe182fcbb268140cb50e5fd.
use crate::{Tool, Version, dotted};
use sha2::{Digest, Sha256};

const CODEX_PUBLISHER: &str = "CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B";
const CLAUDE_PUBLISHER_ID: &str = "pzs8sxrjxfjjc";

fn publisher_id(name: &str) -> String {
    // Windows encodes the first eight SHA-256 bytes of the UTF-16LE publisher
    // in Crockford base32, padding the final group with a single zero bit.
    let mut hasher = Sha256::new();
    for c in name.encode_utf16() {
        hasher.update(c.to_le_bytes());
    }
    let digest = hasher.finalize();
    let value = digest[..8]
        .iter()
        .fold(0u128, |n, &b| (n << 8) | u128::from(b))
        << 1;
    let alphabet = b"0123456789abcdefghjkmnpqrstvwxyz";
    (0..13)
        .rev()
        .map(|i| alphabet[((value >> (i * 5)) & 31) as usize] as char)
        .collect()
}

pub(super) const UNKNOWN: &str = "无法确认当前 Windows 用户的应用包信息，请稍后重新检测。";
const UNSUPPORTED: &str = "此工具或系统架构不支持 Windows 应用包检测。";

pub(super) struct Registration {
    pub name: String,
    pub family: String,
    pub publisher: String,
    pub publisher_id: String,
    pub architecture: &'static str,
    pub version: Version,
    pub full_name: String,
    pub installed_path: String,
    pub signed: bool,
    pub ready: bool,
}

// Use only the registration's path string. The launch/install host must
// separately verify file identity and reparse points before using a path.
fn registered_location(path: &str, full_name: &str) -> bool {
    let Some((root, directory)) = path.rsplit_once('\\') else {
        return false;
    };
    let Some((drive, parent)) = root.split_once(':') else {
        return false;
    };
    drive.len() == 1
        && drive.as_bytes()[0].is_ascii_alphabetic()
        && (parent.eq_ignore_ascii_case(r"\Program Files\WindowsApps")
            || parent.eq_ignore_ascii_case(r"\WindowsApps"))
        && directory.eq_ignore_ascii_case(full_name)
}

impl Registration {
    fn matches(&self, tool: Tool, arch: &str, name: &str, family: &str) -> bool {
        if !self.ready
            || !self.signed
            || self.name != name
            || self.family != family
            || self.publisher.is_empty()
            || self.publisher.len() > 4096
            || self.publisher_id != publisher_id(&self.publisher)
            || format!("{name}_{}", self.publisher_id) != family
            || self.version == [0; 4]
        {
            return false;
        }
        let native = self.architecture == arch;
        let trusted = match tool {
            Tool::Codex => {
                self.publisher == CODEX_PUBLISHER && (native || self.architecture == "neutral")
            }
            Tool::Claude => {
                // The pinned publisher ID above binds the entire subject.
                let subject = format!(", {}, ", self.publisher);
                native
                    && ["CN", "O"]
                        .iter()
                        .any(|key| subject.contains(&format!(", {key}=\"Anthropic, PBC\", ")))
            }
        };
        trusted
            && self.full_name
                == format!(
                    "{name}_{}_{}__{}",
                    dotted(self.version),
                    self.architecture,
                    self.publisher_id
                )
            && registered_location(&self.installed_path, &self.full_name)
    }
}

pub(super) fn select(
    tool: Tool,
    arch: &str,
    mut query: impl FnMut(&str) -> Result<Vec<Registration>, &'static str>,
) -> Result<Option<Version>, &'static str> {
    if !matches!(arch, "x64" | "arm64") {
        return Err(UNSUPPORTED);
    }
    let (name, publisher, beta) = match tool {
        Tool::Codex => (
            "OpenAI.Codex",
            publisher_id(CODEX_PUBLISHER),
            Some("OpenAI.CodexBeta"),
        ),
        Tool::Claude => ("Claude", CLAUDE_PUBLISHER_ID.to_owned(), None),
    };

    // Stable has priority. A broken or ambiguous registration cannot fall
    // through to beta or become an empty result. Only one main package counts.
    for name in [Some(name), beta].into_iter().flatten() {
        let family = format!("{name}_{publisher}");
        match query(&family)?.as_slice() {
            [] => continue,
            [package] if package.matches(tool, arch, name, &family) => {
                return Ok(Some(package.version));
            }
            _ => return Err(UNKNOWN),
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::{Registration, UNKNOWN, select};
    use crate::Tool::{Claude, Codex};

    const STABLE: &str = "OpenAI.Codex_2p2nqsd0c76g0";
    const BETA: &str = "OpenAI.CodexBeta_2p2nqsd0c76g0";
    const CLAUDE: &str = "Claude_pzs8sxrjxfjjc";
    const ANTHROPIC: &str = concat!(
        "CN=\"Anthropic, PBC\", O=\"Anthropic, PBC\", L=San Francisco, S=California, C=US, ",
        "SERIALNUMBER=4860621, OID.2.5.4.15=Private Organization, ",
        "OID.1.3.6.1.4.1.311.60.2.1.2=Delaware, OID.1.3.6.1.4.1.311.60.2.1.3=US"
    );

    fn app(family: &str, architecture: &'static str, build: u16) -> Registration {
        let (name, id) = family.split_once('_').unwrap();
        let full_name = format!("{name}_26.9.{build}.0_{architecture}__{id}");
        let publisher = if family == CLAUDE {
            ANTHROPIC
        } else {
            "CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B"
        };
        Registration {
            name: name.to_owned(),
            family: family.to_owned(),
            publisher: publisher.to_owned(),
            publisher_id: id.to_owned(),
            architecture,
            version: [26, 9, build, 0],
            installed_path: format!(r"C:\Program Files\WindowsApps\{full_name}"),
            full_name,
            signed: true,
            ready: true,
        }
    }

    #[test]
    fn stable_wins_without_querying_beta() {
        let found = select(Codex, "x64", |family| {
            assert_eq!(family, STABLE);
            Ok(vec![app(STABLE, "x64", 10)])
        });
        assert_eq!(found, Ok(Some([26, 9, 10, 0])));
    }

    #[test]
    fn beta_is_considered_only_when_stable_is_confirmed_absent() {
        let mut queried = Vec::new();
        let found = select(Codex, "arm64", |family| {
            queried.push(family.to_owned());
            match family {
                STABLE => Ok(vec![]),
                BETA => Ok(vec![app(BETA, "neutral", 3)]),
                _ => panic!("unexpected package family"),
            }
        });
        assert_eq!(queried, [STABLE, BETA]);
        assert_eq!(found, Ok(Some([26, 9, 3, 0])));
    }

    #[test]
    fn empty_results_are_distinct_from_incomplete_queries_and_broken_packages() {
        assert_eq!(select(Codex, "x64", |_| Ok(vec![])), Ok(None));
        for failed in [STABLE, BETA] {
            let result = select(Codex, "x64", |family| {
                if family == failed {
                    return Err(UNKNOWN);
                }
                assert_eq!(family, STABLE);
                Ok(vec![])
            });
            assert_eq!(result, Err(UNKNOWN));
        }
        let corruptions: [fn(&mut Registration); 10] = [
            |r| r.signed = false,
            |r| r.ready = false,
            |r| r.name.push_str("Beta"),
            |r| r.family = BETA.into(),
            |r| r.publisher.push('X'),
            |r| r.publisher_id.clear(),
            |r| r.version = [0; 4],
            |r| r.full_name.push_str(".exe"),
            |r| r.installed_path = format!(r"\\server\WindowsApps\{}", r.full_name),
            |r| r.installed_path = format!(r"C:\Unexpected\WindowsApps\{}", r.full_name),
        ];
        for corrupt in corruptions {
            let result = select(Codex, "x64", |family| {
                assert_eq!(family, STABLE);
                let mut registration = app(STABLE, "x64", 2);
                corrupt(&mut registration);
                Ok(vec![registration])
            });
            assert_eq!(result, Err(UNKNOWN));
        }
    }

    #[test]
    fn claude_requires_the_pinned_publisher_and_native_architecture() {
        let result = select(Claude, "arm64", |family| {
            assert_eq!(family, CLAUDE);
            Ok(vec![app(family, "arm64", 1)])
        });
        assert_eq!(result, Ok(Some([26, 9, 1, 0])));
        for arch in ["neutral", "x64", "x86"] {
            assert_eq!(
                select(Claude, "arm64", |_| Ok(vec![app(CLAUDE, arch, 1)])),
                Err(UNKNOWN)
            );
        }
        let result = select(Claude, "x64", |_| {
            let mut impostor = app(CLAUDE, "x64", 3);
            impostor.publisher = ANTHROPIC.replace("C=US", "C=CA");
            Ok(vec![impostor])
        });
        assert_eq!(result, Err(UNKNOWN));
        assert_eq!(
            select(Codex, "arm64", |_| Ok(vec![app(STABLE, "x64", 1)])),
            Err(UNKNOWN)
        );
    }

    #[test]
    fn ambiguous_registrations_cannot_be_reported_as_a_version_or_as_absent() {
        for build in [1, 2] {
            let found = select(Codex, "x64", |family| {
                assert_eq!(family, STABLE);
                Ok(vec![app(STABLE, "x64", 1), app(STABLE, "x64", build)])
            });
            assert_eq!(found, Err(UNKNOWN));
        }
    }

    #[test]
    fn claude_requires_a_complete_query_even_if_it_has_no_registration() {
        assert_eq!(select(Claude, "x64", |_| Err(UNKNOWN)), Err(UNKNOWN));
        assert_eq!(
            select(Claude, "x64", |family| {
                assert_eq!(family, CLAUDE);
                Ok(vec![])
            }),
            Ok(None)
        );
    }

    #[test]
    fn unsupported_architecture_cannot_trigger_a_package_query() {
        assert!(select(Codex, "x86", |_| panic!("unexpected query")).is_err());
    }
}
