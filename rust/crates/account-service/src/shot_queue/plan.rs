use super::{Owner, Queue, SAVE_FAILED};
use std::collections::HashSet;
use xingmang_account_core::video::{Price, Request, dollars};
use xingmang_storage::story::{Project, valid_id};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Selection<'a> {
    /// The "generate all" control becomes "generate remaining" as soon as
    /// any shot has a clip. Neither bulk action charges for a replacement.
    All,
    Remaining,
    One(&'a str),
}

#[derive(Clone, PartialEq)]
pub(super) struct Entry {
    pub id: String,
    pub previous: Option<String>,
    pub unconfirmed: bool,
    pub request: Box<Request>,
    index: usize,
    replacement: Option<String>,
}

/// Contains the exact payloads shown for confirmation. No Debug/serialization:
/// a prompt and asset references belong to the account that prepared the plan.
#[derive(Clone, PartialEq)]
pub struct Plan {
    pub(super) owner: Owner,
    pub(super) revision: u64,
    pub(super) entries: Vec<Entry>,
    pub(super) acknowledged: bool,
    single: Option<String>,
    estimate: Option<f64>,
}

impl Plan {
    pub fn count(&self) -> usize {
        self.entries.len()
    }

    pub fn requires_ack(&self) -> bool {
        self.entries.iter().any(|e| e.unconfirmed)
    }

    pub fn acknowledge(&mut self) {
        self.acknowledged = true;
    }

    pub fn estimate_usd(&self) -> Option<f64> {
        self.estimate
    }

    pub(super) fn matches(&self, project: &Project) -> bool {
        let selection = self
            .single
            .as_deref()
            .map_or(Selection::Remaining, Selection::One);
        entries(project, selection).is_ok_and(|entries| entries == self.entries)
    }

    pub fn message(&self) -> String {
        let first = &self.entries[0].request;
        let count = self.count();
        let seconds = first.params.seconds;
        let duration = if self
            .entries
            .iter()
            .all(|e| e.request.params.seconds == seconds)
        {
            format!("每段 {seconds} 秒")
        } else {
            let total: usize = self
                .entries
                .iter()
                .map(|e| usize::from(e.request.params.seconds))
                .sum();
            format!("共 {total} 秒")
        };
        let mut text = if self.entries[0].replacement.is_some() {
            format!(
                "用「{}」重新生成 {count} 段（{duration}），将再次扣费",
                first.model
            )
        } else {
            format!(
                "用「{}」生成 {count} 段、{duration}，每段单独计费",
                first.model
            )
        };
        if let Some(usd) = self.estimate {
            if usd > 0.0 && usd < 0.005 {
                text.push_str("，预计不到 $0.01（估算）");
            } else {
                text.push_str(&format!("，预计约 {}（估算）", dollars(usd)));
            }
        }
        text.push('。');
        if self.entries[0].replacement.is_some() {
            text.push_str("新片段生成后将替换当前片段，原片段仍保留在作品库中。");
        }
        let unknown: Vec<String> = self
            .entries
            .iter()
            .filter(|e| e.unconfirmed)
            .map(|e| (e.index + 1).to_string())
            .collect();
        if !unknown.is_empty() {
            let subject = if count == 1 {
                "这一段".to_owned()
            } else if unknown.len() == count {
                "这几段".to_owned()
            } else {
                format!("其中第 {} 段", unknown.join("、"))
            };
            text.push_str(&format!("\n{subject}上次提交时未收到星芒的响应，费用可能已扣除，但片段无法取回。重新生成将再次计费，可能产生重复扣费。"));
        }
        text.push_str("\n每段约需几分钟。如中途停止，已提交至服务端的片段仍可能继续生成并计费。");
        let checks = self
            .entries
            .iter()
            .filter(|e| e.previous.is_some() && !e.unconfirmed)
            .count();
        if checks > 0 {
            text.push_str(&format!(
                "\n其中 {checks} 段将先接回上次已提交的任务，接回成功不再扣费。"
            ));
        }
        text
    }
}

impl Queue {
    pub fn plan(
        &self,
        project: &Project,
        selection: Selection<'_>,
        prices: &[Price],
    ) -> Result<Plan, String> {
        if self.save_failed {
            return Err(SAVE_FAILED.into());
        }
        if !self.owner.valid() {
            return Err("当前账号或工程不可用。".into());
        }
        let entries = entries(project, selection)?;
        let first = &entries[0].request;
        // PriceList::video_prices has already applied the account's group
        // multiplier. Duration and resolution are never price multipliers here.
        let estimate = prices
            .iter()
            .find(|row| row.group == first.group && row.model == first.model)
            .and_then(|row| row.per_call_usd)
            .filter(|usd| usd.is_finite() && *usd >= 0.)
            .map(|usd| usd * entries.len() as f64)
            .filter(|usd| usd.is_finite());
        Ok(Plan {
            owner: self.owner.clone(),
            revision: self.revision,
            entries,
            acknowledged: false,
            single: match selection {
                Selection::One(id) => Some(id.to_owned()),
                _ => None,
            },
            estimate,
        })
    }
}

fn entries(project: &Project, selection: Selection<'_>) -> Result<Vec<Entry>, String> {
    let settings = &project.settings;
    if settings.video_model.is_empty() || settings.video_group.is_empty() {
        return Err("暂无可生成视频的模型，请点击「刷新模型」".into());
    }
    let mut ids = HashSet::new();
    let mut requests = HashSet::new();
    let mut selected = Vec::new();
    for (index, shot) in project.shots.iter().enumerate() {
        if !valid_id(&shot.id)
            || !ids.insert(&shot.id)
            || shot
                .request_id
                .as_ref()
                .is_some_and(|id| !valid_id(id) || !requests.insert(id))
            || (shot.unconfirmed || shot.unrecorded) && shot.request_id.is_none()
        {
            return Err("镜头编号或请求号重复或缺失，请重新打开工程。".into());
        }
        let choose = match selection {
            Selection::One(id) => shot.id == id && !(shot.borrowed && shot.clip.is_some()),
            Selection::All | Selection::Remaining => shot.clip.is_none(),
        };
        if !choose || shot.is_busy() || shot.is_drawing() {
            continue;
        }
        if let Some(problem) = shot.problem(index) {
            return Err(problem);
        }
        selected.push((index, shot));
    }
    if selected.is_empty() {
        return Err("没有可以生成的片段。".into());
    }
    selected
        .into_iter()
        .map(|(index, shot)| {
            // Request IDs are assigned only when a slot opens, never just from
            // displaying a confirmation. Validate the entire payload up front.
            let mut request = shot
                .clip_request(settings, "00000000-0000-4000-8000-000000000001")
                .map_err(|error| format!("第 {} 个镜头，{error}", index + 1))?;
            request.request_id.clear();
            Ok(Entry {
                index,
                id: shot.id.clone(),
                previous: shot.request_id.clone(),
                unconfirmed: shot.unconfirmed || shot.unrecorded,
                request: Box::new(request),
                replacement: shot.clip.as_ref().map(|clip| clip.asset_id.clone()),
            })
        })
        .collect()
}
