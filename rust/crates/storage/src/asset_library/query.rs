use super::*;
use std::collections::{BTreeMap, HashMap};

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum View {
    #[default]
    All,
    Favorites,
    Recent,
    Trash,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum Sort {
    #[default]
    Default,
    CreatedDesc,
    CreatedAsc,
    UsedDesc,
    NameAsc,
}

#[derive(Clone)]
pub struct Query {
    /// None is the account view, including all non-archived projects.
    pub project_id: Option<String>,
    pub offset: usize,
    pub limit: usize,
    pub media_type: Option<MediaType>,
    pub search: String,
    pub view: View,
    pub tag: Option<String>,
    pub source: Option<Source>,
    pub sort: Sort,
    pub prompt: Option<String>,
    pub run_id: Option<String>,
    pub node_id: Option<String>,
}

impl Default for Query {
    fn default() -> Self {
        Self {
            project_id: None,
            offset: 0,
            limit: 24,
            media_type: None,
            search: String::new(),
            view: View::All,
            tag: None,
            source: None,
            sort: Sort::Default,
            prompt: None,
            run_id: None,
            node_id: None,
        }
    }
}

pub struct Page {
    pub items: Vec<Asset>,
    pub offset: usize,
    pub limit: usize,
    pub total: usize,
    pub has_more: bool,
    /// Calculated across all matching rows before applying the tag and page.
    pub tags: Vec<(String, usize)>,
    /// At least one source was inaccessible. This is not proof of an empty library.
    pub incomplete: bool,
}

fn matches(q: &Query, search: &str, a: &Details) -> bool {
    (q.view == View::Trash) == a.deleted_at.is_some()
        && (q.view != View::Favorites || a.favorite)
        && (q.view != View::Recent || a.last_used_at.is_some())
        && q.media_type.is_none_or(|v| v == a.media_type)
        && q.source.is_none_or(|v| v == a.source)
        && [
            (&q.prompt, &a.prompt),
            (&q.run_id, &a.run_id),
            (&q.node_id, &a.node_id),
        ]
        .iter()
        .all(|(filter, actual)| filter.is_none() || filter == actual)
        && (search.is_empty()
            || [&a.name, &a.id]
                .into_iter()
                .chain(a.prompt.iter())
                .chain(a.tags.iter())
                .any(|s| s.to_lowercase().contains(search)))
}

impl AssetLibrary {
    pub fn list(&self, q: &Query) -> Result<Page> {
        let search = q.search.trim();
        let tag = q.tag.as_deref().unwrap_or_default().trim();
        if !(1..=100).contains(&q.limit)
            || q.offset > MAX_ASSETS
            || (!search.is_empty() && !model::short(search, 128))
            || (!tag.is_empty() && !model::short(tag, 32))
            || q.prompt
                .as_ref()
                .is_some_and(|s| s.encode_utf16().count() > 2000)
            || [q.run_id.as_deref(), q.node_id.as_deref()]
                .into_iter()
                .flatten()
                .any(|s| !model::short(s, 256))
        {
            return Err("素材查询条件无效。");
        }
        let mut page = Page {
            items: vec![],
            offset: 0,
            limit: q.limit,
            total: 0,
            has_more: false,
            tags: vec![],
            incomplete: false,
        };
        self.require_project(q.project_id.as_deref())?;
        let Some(root) = self.folder(false)? else {
            return Ok(page);
        };
        let projects = match self.active() {
            Ok(projects) => projects,
            Err(_) if q.project_id.is_none() => {
                page.incomplete = true;
                HashSet::new()
            }
            Err(e) => return Err(e),
        };
        let search = search.to_lowercase();
        let mut unique: HashMap<String, Details> = HashMap::new();
        let mut count = 0;
        for n in 0..store::SHARDS {
            self.check()?;
            let shard = root.read(n)?;
            count += shard.data.rows.len();
            if count > MAX_ASSETS {
                return Err(INVALID);
            }
            for row in shard.data.rows {
                if q.project_id.is_some() && q.project_id != row.project_id
                    || row
                        .project_id
                        .as_ref()
                        .is_some_and(|id| !projects.contains(id))
                    || !matches(q, &search, &row)
                {
                    continue;
                }
                if !root.available(&row) {
                    page.incomplete = true;
                    continue;
                }
                // Prefer the global original, then the most recently updated
                // surviving project copy. Never count a copied image twice.
                if unique.get(&row.id).is_none_or(|old| {
                    (row.project_id.is_none(), row.updated_at)
                        > (old.project_id.is_none(), old.updated_at)
                }) {
                    unique.insert(row.id.clone(), row);
                }
            }
        }
        let mut counts = BTreeMap::new();
        for value in unique.values().flat_map(|row| &row.tags) {
            *counts.entry(value.clone()).or_default() += 1;
        }
        page.tags = counts.into_iter().collect();
        page.tags.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
        let mut rows: Vec<_> = unique
            .into_values()
            .filter(|row| tag.is_empty() || row.tags.iter().any(|t| t == tag))
            .collect();
        rows.sort_by(|a, b| {
            let primary = match (q.sort, q.view) {
                (Sort::CreatedAsc, _) => a
                    .created_at
                    .cmp(&b.created_at)
                    .then_with(|| a.id.cmp(&b.id)),
                (Sort::UsedDesc, _) | (Sort::Default, View::Recent) => {
                    b.last_used_at.cmp(&a.last_used_at)
                }
                (Sort::Default, View::Trash) => b.deleted_at.cmp(&a.deleted_at),
                (Sort::NameAsc, _) => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
                _ => b.created_at.cmp(&a.created_at),
            };
            primary
                .then_with(|| b.created_at.cmp(&a.created_at))
                .then_with(|| b.id.cmp(&a.id))
        });
        page.total = rows.len();
        page.offset = if q.offset >= page.total {
            page.total.saturating_sub(1) / q.limit * q.limit
        } else {
            q.offset
        };
        page.items = rows
            .into_iter()
            .skip(page.offset)
            .take(q.limit)
            .map(|row| self.observe(row))
            .collect();
        page.has_more = page.offset + page.items.len() < page.total;
        root.check()?;
        self.check()?;
        Ok(page)
    }

    /// Preserve selection order. Reject unavailable items instead of silently
    /// truncating a batch. This does not count as placement on the board.
    pub fn selection(&self, assets: &[Asset]) -> Result<Vec<Asset>> {
        if assets.is_empty() {
            return Err(MISSING);
        }
        let mut seen = HashSet::new();
        let mut result = vec![];
        for a in assets {
            self.check_observation(a)?;
            if a.deleted_at.is_some() {
                return Err(MISSING);
            }
            if !seen.insert(&a.id) {
                continue;
            }
            if result.len() == MAX_BATCH {
                return Err("一次最多选择 50 份素材。");
            }
            self.preview(a)?;
            result.push(a.clone());
        }
        self.check()?;
        Ok(result)
    }
}
