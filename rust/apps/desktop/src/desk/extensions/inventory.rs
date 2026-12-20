//! Only project-supplied copy and a narrow projection of selected offline snapshots
//! reach the view. Source locators, CLI arguments, health messages and paths never do.
use serde_json::Value;
use std::path::{Path, PathBuf};

const CATALOG: &str = include_str!("../../../../../../bundled-catalog/curated-extensions.json");
const MAX_ITEMS: usize = 256;
const MAX_BYTES: usize = 1024 * 1024;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Family {
    Claude,
    Gpt,
    Grok,
}

impl Family {
    pub const ALL: [Self; 3] = [Self::Claude, Self::Gpt, Self::Grok];

    fn parse(value: &Value) -> Option<Self> {
        match value.as_str()? {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Gpt),
            "grok" => Some(Self::Grok),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Gpt => "GPT",
            Self::Grok => "Grok",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Kind {
    Mcp,
    Plugin,
    Skill,
}

impl Kind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Mcp => "外接工具",
            Self::Plugin => "插件",
            Self::Skill => "技能",
        }
    }
    fn keywords(self) -> &'static str {
        match self {
            Self::Mcp => "外接工具 mcp 服务器 连接",
            Self::Plugin => "插件 plugin",
            Self::Skill => "技能 skill",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Group {
    Common,
    Coding,
    Claude,
    Gpt,
    Custom,
    Skills,
    Builtin,
}

impl Group {
    pub fn title(self) -> &'static str {
        match self {
            Self::Common => "常用",
            Self::Coding => "写代码",
            Self::Claude => "Claude 官方",
            Self::Gpt => "GPT 官方",
            Self::Custom => "自己加的",
            Self::Skills => "已安装的技能",
            Self::Builtin => "Codex 自带",
        }
    }
}

pub(super) struct Location {
    pub family: Family,
    pub scope: &'static str,
    pub disabled: bool,
    pub warning: Option<&'static str>,
}

pub(super) struct Review {
    pub publisher: String,
    pub version: String,
    pub runtime: &'static str,
    pub risk: String,
    pub verified: String,
    pub account: bool,
}

pub(super) struct Entry {
    pub name: String,
    pub id: String,
    pub summary: String,
    pub kind: Kind,
    pub group: Group,
    pub supported: Vec<Family>,
    pub installs: Vec<Location>,
    pub review: Option<Review>,
}

impl Entry {
    pub fn matches(&self, family: Option<Family>, words: &[&str]) -> bool {
        if family.is_some_and(|tool| !self.supported.contains(&tool)) {
            return false;
        }
        if words.is_empty() {
            return true;
        }
        let publisher = self
            .review
            .as_ref()
            .map_or("", |info| info.publisher.as_str());
        let haystack = format!(
            "{} {} {} {} {}",
            self.name,
            self.summary,
            publisher,
            self.id,
            self.kind.keywords()
        )
        .to_lowercase();
        words.iter().all(|word| haystack.contains(word))
    }

    pub fn warning(&self) -> Option<&'static str> {
        self.installs.iter().find_map(|item| item.warning)
    }
}

fn curated(value: &Value) -> Option<Entry> {
    let short = value["id"].as_str()?;
    let (kind, group, id) = match value["kind"].as_str()? {
        "plugin" => (
            Kind::Plugin,
            Group::Coding,
            format!(
                "{}@{}",
                value["install"]["plugin"].as_str()?,
                value["install"]["marketplace"].as_str()?
            ),
        ),
        "mcp" => (
            Kind::Mcp,
            if short == "sequential-thinking" {
                Group::Coding
            } else {
                Group::Common
            },
            short.to_string(),
        ),
        _ => return None,
    };
    let supported = value["providers"]
        .as_array()?
        .iter()
        .map(Family::parse)
        .collect::<Option<Vec<_>>>()?;
    if supported.is_empty() {
        return None;
    }
    let review = Review {
        publisher: value["publisher"].as_str()?.into(),
        runtime: match value["runtime"].as_str()? {
            "node" => "本地运行 · Node.js",
            "none" => "在线服务",
            "prompt" => "命令与技能",
            _ => return None,
        },
        version: match value["pinnedVersion"].as_str() {
            Some(version) => format!("固定版本 {version}"),
            None if kind == Kind::Plugin => "市场当前版本".into(),
            None => "在线提供".into(),
        },
        risk: value["riskNote"].as_str()?.into(),
        verified: value["verifiedAt"].as_str()?.into(),
        account: value["requiresAccount"].as_bool()?,
    };
    Some(Entry {
        name: value["name"].as_str()?.into(),
        id,
        summary: value["summary"].as_str()?.into(),
        kind,
        group,
        supported,
        installs: vec![],
        review: Some(review),
    })
}

// No free-form descriptions, paths, URLs, versions or connection strings from a
// snapshot are rendered. A name must fit the restricted identifier vocabulary.
fn name_part(text: &str) -> bool {
    if text.len() > 144 {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    !text.is_empty()
        && text.trim() == text
        && text.chars().count() <= 48
        && text.chars().any(char::is_alphanumeric)
        && text.chars().all(|c| {
            c.is_ascii_alphanumeric()
                || ('\u{3400}'..='\u{9fff}').contains(&c)
                || matches!(c, '-' | '_' | '.' | ' ')
        })
        && !text.contains("..")
        && !text
            .split(['-', '_', '.', ' '])
            .any(|word| word.len() >= 24 && word.is_ascii())
        && ![
            "sk-",
            "sk_",
            "ghp_",
            "github_pat_",
            "xox",
            "eyj",
            "bearer",
            "token",
            "secret",
            "api_key",
            "apikey",
            "password",
            "akia",
        ]
        .iter()
        .any(|prefix| {
            lower.match_indices(*prefix).any(|(index, _)| {
                index == 0 || !lower.as_bytes()[index - 1].is_ascii_alphanumeric()
            })
        })
}

fn imported_id(kind: Kind, item: &Value) -> Option<&str> {
    let id = item[if kind == Kind::Skill { "name" } else { "id" }].as_str()?;
    match id.split_once('@') {
        Some((name, market)) if kind == Kind::Plugin && name_part(name) && name_part(market) => {
            Some(id)
        }
        None if name_part(id) => Some(id),
        _ => None,
    }
}

pub(super) struct Inventory {
    pub entries: Vec<Entry>,
    pub loaded: Vec<Family>,
    pub partial: bool,
}

impl Inventory {
    pub fn catalog() -> Self {
        let catalog = serde_json::from_str::<Value>(CATALOG).unwrap_or_default();
        let items = catalog["items"].as_array().map_or(&[][..], Vec::as_slice);
        let entries = items.iter().filter_map(curated).collect::<Vec<_>>();
        Self {
            partial: entries.is_empty() || entries.len() != items.len(),
            entries,
            loaded: vec![],
        }
    }

    fn add(&mut self, family: Family, item: &Value) -> Option<()> {
        if !item["provider"].is_null() && Family::parse(&item["provider"]) != Some(family) {
            return None;
        }
        let kind = match item["kind"].as_str()? {
            "skill" => Kind::Skill,
            "mcp" => Kind::Mcp,
            "plugin" => Kind::Plugin,
            _ => return None,
        };
        let installed = item["installed"].as_bool()?;
        if !installed && (kind != Kind::Plugin || item["operations"]["install"] != true) {
            return Some(());
        }
        let scope = match item["scope"].as_str() {
            Some("user") => "所有项目",
            Some("project" | "workspace") => "当前项目",
            Some("local") => "当前项目 · 仅本人",
            Some("builtin") if kind == Kind::Skill && family == Family::Gpt => "Codex 自带",
            Some("builtin") => return Some(()),
            Some("extension") => "随扩展安装",
            None if item["scope"].is_null() => "未标注范围",
            _ => return None,
        };
        let id = imported_id(kind, item)?;
        let group = match (kind, family, id.split_once('@').map(|(_, m)| m)) {
            (Kind::Skill, _, _) if item["scope"] == "builtin" => Group::Builtin,
            (Kind::Skill, _, _) => Group::Skills,
            (Kind::Plugin, Family::Claude, Some("claude-plugins-official")) => Group::Claude,
            (Kind::Plugin, Family::Gpt, Some("openai-api-curated")) => Group::Gpt,
            _ => Group::Custom,
        };
        let entry = if let Some(index) = self.entries.iter().position(|e| {
            e.kind == kind && e.id == id && (e.group == Group::Builtin) == (group == Group::Builtin)
        }) {
            &mut self.entries[index]
        } else {
            let (name, summary) = id.split_once('@').unwrap_or((id, kind.label()));
            self.entries.push(Entry {
                name: name.into(),
                id: id.into(),
                summary: summary.into(),
                kind,
                group,
                supported: if group == Group::Skills {
                    Family::ALL.to_vec()
                } else {
                    vec![family]
                },
                installs: vec![],
                review: None,
            });
            self.entries.last_mut()?
        };
        if entry.review.is_none() && !entry.supported.contains(&family) {
            entry.supported.push(family);
        }
        if installed {
            if kind == Kind::Mcp
                && family != Family::Grok
                && item["scope"] == "user"
                && item["operations"]["uninstall"] == true
                && entry.review.is_none()
            {
                entry.supported = Family::ALL.to_vec();
            }
            let warning = match (kind, item["health"].as_str()) {
                (Kind::Mcp, Some("needs-auth")) => Some("需要登录授权"),
                (Kind::Mcp, Some("failed")) => Some("连接失败"),
                _ => None,
            };
            entry.installs.push(Location {
                family,
                scope,
                disabled: item["enabled"] == false,
                warning,
            });
        }
        Some(())
    }

    fn merge(&mut self, bytes: &[u8]) -> Option<()> {
        let snapshot = serde_json::from_slice::<Value>(bytes).ok()?;
        let family = Family::parse(&snapshot["provider"])?;
        let items = snapshot["items"].as_array()?;
        if self.loaded.contains(&family) || items.len() > MAX_ITEMS {
            return None;
        }
        let mut accepted = 0;
        for item in items {
            if self.add(family, item).is_some() {
                accepted += 1;
            }
        }
        if !items.is_empty() && accepted == 0 {
            return None;
        }
        self.partial |= accepted != items.len()
            || snapshot["warnings"]
                .as_array()
                .is_some_and(|list| !list.is_empty());
        self.loaded.push(family);
        Some(())
    }
}

fn snapshot_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            let name = name.to_ascii_lowercase();
            name == "extensions.json" || name.ends_with(".extensions.json")
        })
}

pub(super) fn read_files(paths: &[PathBuf]) -> Result<Inventory, &'static str> {
    if paths.len() > Family::ALL.len() {
        return Err("每个工具请选择一份清单，一次最多选择三份。");
    }
    let mut inventory = Inventory::catalog();
    for path in paths {
        if !snapshot_path(path)
            || xingmang_storage::read_limited(path, MAX_BYTES)
                .ok()
                .and_then(|bytes| inventory.merge(&bytes))
                .is_none()
        {
            inventory.partial = true;
        }
    }
    if inventory.loaded.is_empty() {
        return Err(
            "未读到有效的扩展清单。请选择每份不超过 1 MiB、最多 256 条的 *.extensions.json 文件。",
        );
    }
    inventory.entries.sort_by(
        |a, b| match (a.kind == Kind::Skill, b.kind == Kind::Skill) {
            (true, true) => a.name.cmp(&b.name),
            (a, b) => a.cmp(&b),
        },
    );
    Ok(inventory)
}
