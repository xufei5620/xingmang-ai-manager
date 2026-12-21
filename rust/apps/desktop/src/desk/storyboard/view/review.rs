//! A confirmation authorizes exactly the reviewed draft, target and fee.
use super::*;
use xingmang_storage::storyboard::clean_name;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Request {
    Plan,
    Generate(Generation),
    Rename,
    Delete(usize),
    Remove(usize),
    Discard,
}

pub(super) struct Review {
    request: Request,
    stamp: Arc<()>,
    item: Item,
    selected: Option<usize>,
    target: Option<Item>,
    quote: String,
    duplicate: bool,
    acknowledged: bool,
}

pub(super) fn can_discard(s: &Session) -> bool {
    !s.saving() && (s.save_failed || s.dirty() && s.item.as_ref().is_some_and(Item::is_empty))
}

impl Review {
    fn new(s: &Session, request: Request) -> Option<Self> {
        if s.busy() && !matches!(request,Request::Delete(_) if s.can_switch()) {
            return None;
        }
        let item = s.item.clone()?;
        let mut target = None;
        let mut duplicate = false;
        let quote = match request {
            Request::Plan if s.can_plan() && !s.prices_busy() => s.plan_quote(),
            Request::Generate(g) if !s.prices_busy() => {
                if let Generation::One(i) = g
                    && s.selected != Some(i)
                {
                    return None;
                }
                duplicate = s.generation_warning(g);
                s.generation_quote(g).ok()?
            }
            Request::Delete(i) => {
                let candidate = s.projects.get(i)?;
                if s.running(&candidate.id) || s.needs_save(&candidate.id) {
                    return None;
                }
                target = Some(candidate.clone());
                "工程和分镜将从当前账号的本机列表中删除，作品库里的素材会保留。".to_owned()
            }
            Request::Remove(i) if s.selected == Some(i) => {
                let shot = item.project.shots.get(i)?;
                if shot.is_busy() {
                    return None;
                }
                if shot.request_id.is_some() {
                    "这段视频仍有任务待核对。删除镜头不会取消已经提交的任务，也不会退回费用。"
                        .to_owned()
                } else if shot.clip.is_some() {
                    "镜头和裁切设置将从工程中移除，作品库里的片段会保留。".to_owned()
                } else {
                    "该镜头的画面描述和字幕将一并删除。".to_owned()
                }
            }
            Request::Rename if !item.is_empty() => format!("最多 {} 字。", gallery::NAME_LIMIT),
            Request::Discard if can_discard(s) => {
                "本次未保存的修改将被丢弃，并重新读取已保存的工程。".to_owned()
            }
            _ => return None,
        };
        Some(Self {
            request,
            stamp: s.stamp.clone(),
            item,
            selected: s.selected,
            target,
            quote,
            duplicate,
            acknowledged: false,
        })
    }

    pub(super) fn renaming(&self) -> bool {
        self.request == Request::Rename
    }

    fn current(&self, s: &Session) -> bool {
        if !Arc::ptr_eq(&self.stamp, &s.stamp) {
            return false;
        }
        if matches!(self.request, Request::Delete(_)) {
            // Queue progress in a different project may reorder the gallery.
            // Only the reviewed project and its observed version authorize removal.
            return self.target.as_ref().is_some_and(|target| {
                let removing_current = self.item.id == target.id;
                s.can_switch()
                    && !s.running(&target.id)
                    && !s.needs_save(&target.id)
                    && (!removing_current || s.item.as_ref() == Some(&self.item))
                    && s.projects.iter().any(|p| p == target)
            });
        }
        if s.item.as_ref() != Some(&self.item) || self.selected != s.selected || s.busy() {
            return false;
        }
        match self.request {
            Request::Generate(g) => {
                !s.prices_busy()
                    && s.generation_warning(g) == self.duplicate
                    && s.generation_quote(g).ok().as_deref() == Some(self.quote.as_str())
            }
            Request::Plan => s.can_plan() && !s.prices_busy() && s.plan_quote() == self.quote,
            Request::Delete(_) => false,
            Request::Discard => can_discard(s),
            Request::Remove(i) => {
                s.selected == Some(i)
                    && self
                        .item
                        .project
                        .shots
                        .get(i)
                        .is_some_and(|shot| !shot.is_busy())
            }
            Request::Rename => true,
        }
    }

    fn action(&self, s: &Session, title: &str) -> Option<Action> {
        if !self.current(s) || self.duplicate && !self.acknowledged {
            return None;
        }
        Some(match self.request {
            Request::Plan => Action::Plan,
            Request::Generate(g) if self.duplicate => Action::ConfirmGenerate(g),
            Request::Generate(g) => Action::Generate(g),
            Request::Rename => Action::Rename(clean_name(title)?),
            Request::Delete(_) => Action::Delete(self.target.as_ref()?.id.clone()),
            Request::Remove(i) => Action::Remove(i),
            Request::Discard => Action::Discard,
        })
    }

    fn labels(&self) -> (String, &'static str) {
        match self.request {
            Request::Plan if self.item.project.shots.is_empty() => ("编写分镜".into(), "确认编写"),
            Request::Plan => ("重新编写分镜".into(), "确认重写"),
            Request::Generate(Generation::One(i)) => (format!("生成第 {} 镜", i + 1), "确认生成"),
            Request::Generate(g) => {
                let n = self
                    .item
                    .project
                    .shots
                    .iter()
                    .filter(|sh| g == Generation::All || sh.clip.is_none())
                    .count();
                (format!("生成 {n} 段视频"), "确认生成")
            }
            Request::Delete(_) => ("删除视频工程".into(), "确认删除"),
            Request::Rename => ("重命名工程".into(), "保存名称"),
            Request::Discard => ("放弃未保存的修改".into(), "放弃修改"),
            Request::Remove(i) => (format!("删除第 {} 镜", i + 1), "删除镜头"),
        }
    }
}

impl Desk {
    pub(super) fn review_story(
        &mut self,
        request: Request,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.story_visible() || self.story_panel.composing(cx) {
            return;
        }
        let Some(review) = Review::new(&self.storyboard, request) else {
            return;
        };
        if matches!(request, Request::Plan | Request::Generate(_)) {
            self.refresh_story_prices(w, cx);
        }
        let rename = review.renaming();
        let name = review.item.display_name();
        self.story_panel
            .set_sheet(Some(Sheet::Review(Box::new(review))));
        if rename {
            self.story_panel.title.update(cx, |f, c| {
                f.set_value(name, w, c);
                f.focus(w, c);
                f.select_all(w, c);
            });
        } else {
            w.focus(&self.focus, cx)
        }
        cx.notify()
    }

    pub(super) fn cancel_story_sheet(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let back_to_gallery = matches!(&self.story_panel.sheet,
            Some(Sheet::Review(review)) if matches!(review.request,Request::Delete(_))
        );
        self.close_story_sheet(w, cx);
        if back_to_gallery && self.storyboard.can_switch() {
            let query = self.story_panel.search.read(cx).value();
            self.pick_story(Picker::Gallery, w, cx);
            self.story_panel
                .search
                .update(cx, |f, c| f.set_value(query, w, c));
        }
    }

    pub(super) fn confirm_story(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.story_visible() || self.story_panel.composing(cx) {
            return;
        }
        let Some(Sheet::Review(r)) = &self.story_panel.sheet else {
            return;
        };
        let name = self.story_panel.title.read(cx).value();
        let Some(action) = r.action(&self.storyboard, name.as_str()) else {
            return;
        };
        if matches!(action, Action::Plan) {
            self.story_panel.collapsed = true;
            self.story_panel.detail = false;
            self.story_panel.body.set_offset(Point::default());
        }
        self.close_story_sheet(w, cx);
        self.story_action(action, w, cx);
    }

    pub(super) fn story_review(
        &self,
        r: &Review,
        l: page::Layout,
        p: Palette,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let (heading_text, label) = r.labels();
        let danger = matches!(
            r.request,
            Request::Remove(_) | Request::Delete(_) | Request::Discard
        );
        let project = &r.item.project;
        let spec = &project.settings;
        let name = self.story_panel.title.read(cx).value();
        let valid = r.current(&self.storyboard);
        let enabled = valid
            && (!r.duplicate || r.acknowledged)
            && (!r.renaming() || clean_name(name.as_str()).is_some());
        let mut body = page::card(p)
            .w(px(l.width.min(560.)))
            .p(px(20.))
            .gap(px(12.))
            .child(heading(heading_text))
            .child(
                div()
                    .w_full()
                    .truncate()
                    .font_weight(FontWeight::MEDIUM)
                    .child(r.target.as_ref().unwrap_or(&r.item).display_name()),
            );
        if r.renaming() {
            body = body.child(p.input(&self.story_panel.title, "工程名称"));
        }
        let paid = matches!(r.request, Request::Plan | Request::Generate(_));
        if paid {
            let (model, group, summary) = match r.request {
                Request::Plan => (&spec.text_model, &spec.text_group, String::new()),
                Request::Generate(Generation::One(i)) => (
                    &spec.video_model,
                    &spec.video_group,
                    format!("{} 秒 · {}", project.shots[i].seconds(spec), spec.aspect),
                ),
                _ => (
                    &spec.video_model,
                    &spec.video_group,
                    format!("{} · 按镜头顺序生成", spec.aspect),
                ),
            };
            body = body.child(
                stack()
                    .w_full()
                    .p(px(12.))
                    .rounded(px(8.))
                    .bg(rgb(p.rail))
                    .gap(px(5.))
                    .child(
                        p.note(format!("{model}  ·  分组 {group}"))
                            .w_full()
                            .truncate(),
                    )
                    .when(!summary.is_empty(), |v| v.child(p.note(summary))),
            );
            if let Request::Generate(Generation::One(i)) = r.request
                && project.shots[i].clip.is_some()
            {
                body = body.child(
                    p.note("新片段生成成功后会替换本镜头当前使用的片段。")
                        .text_color(rgb(p.warn)),
                );
            }
        }
        body = body.child(p.note(r.quote.clone()).w_full().text_color(rgb(if danger {
            p.bad
        } else {
            p.detail
        })));
        if r.duplicate {
            body = body
                .child(
                    p.note("上次提交结果不明，可能已经扣费。请先核对用量或续查原任务。")
                        .text_color(rgb(p.bad)),
                )
                .child(
                    page::choice(
                        p,
                        self.story_button(
                            p,
                            "story-risk",
                            "我理解再次提交可能重复扣费",
                            |s, _, _| {
                                if let Some(Sheet::Review(r)) = &mut s.story_panel.sheet
                                    && r.duplicate
                                {
                                    r.acknowledged = !r.acknowledged;
                                }
                            },
                            cx,
                        ),
                        r.acknowledged,
                    )
                    .when(r.acknowledged, |b| b.child(glyph(I::Check, 14.)))
                    .child("我理解再次提交可能重复扣费"),
                );
        }
        if paid && self.storyboard.prices_busy() {
            body = body.child(p.note("正在核对费用…"));
        } else if !valid {
            body = body.child(
                p.note("工程、任务或费用有变化，请返回后重新核对。")
                    .text_color(rgb(p.warn)),
            );
        }
        let foot = page::line().justify_end().child(
            self.story_button(p, "story-cancel", "取消", Self::cancel_story_sheet, cx)
                .child("取消"),
        );
        let foot = if !valid
            && !self.storyboard.prices_busy()
            && matches!(r.request, Request::Plan | Request::Generate(_))
        {
            let request = r.request;
            foot.child(
                self.story_button(
                    p,
                    "story-recheck",
                    "重新核对",
                    move |s, w, c| s.review_story(request, w, c),
                    cx,
                )
                .child("重新核对"),
            )
        } else if enabled {
            foot.child(
                self.story_button(
                    if danger { p.danger() } else { p.primary() },
                    "story-confirm",
                    label,
                    Self::confirm_story,
                    cx,
                )
                .child(label),
            )
        } else {
            foot.child(page::disabled(p, label))
        };
        stack()
            .id("story-review")
            .w_full()
            .flex_1()
            .min_h_0()
            .items_center()
            .overflow_y_scroll()
            .track_scroll(&self.story_panel.picker)
            .py(px(if l.short { 12. } else { 36. }))
            .child(body.child(foot))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unrelated_progress_does_not_invalidate_a_project_deletion_but_target_changes_do() {
        use crate::desk::storyboard::{Scope, Stores};
        let marker = Arc::new(());
        let scope = Scope::practice(Arc::downgrade(&marker), None);
        let stores = Arc::new(Stores::open(scope.clone(), None).unwrap());
        let mut s = Session {
            scope: Some(scope),
            stores: Some(stores),
            ..Session::default()
        };
        let mut project = Project::default();
        project.settings.idea = "新分镜".to_owned();
        let current = Item::new("a", project.clone());
        let target = Item::new("b", project);
        s.projects = vec![current.clone(), target.clone()];
        s.item = Some(current);
        s.pending_checks.push_back("a".into());
        assert!(s.busy() && s.can_switch());
        assert!(Review::new(&s, Request::Delete(0)).is_none());
        let review = Review::new(&s, Request::Delete(1)).unwrap();
        s.projects.swap(0, 1);
        s.item.as_mut().unwrap().updated_at += 1;
        assert!(matches!(review.action(&s,""),Some(Action::Delete(id)) if id=="b"));
        s.pending_checks.push_back("b".into());
        assert!(review.action(&s, "").is_none());
        s.pending_checks.pop_back();
        s.unsaved_batches
            .insert("b".into(), (target.clone(), target.project.clone()));
        assert!(review.action(&s, "").is_none());
        s.unsaved_batches.clear();
        s.projects[0].updated_at += 1;
        assert!(review.action(&s, "").is_none());
    }

    #[test]
    fn stale_shot_account_and_deletion_cannot_authorize_other_targets() {
        let mut item = Item::new("a", Project::default());
        item.project.shots.push(story::Shot::new("one"));
        let mut s = Session {
            item: Some(item.clone()),
            selected: Some(0),
            projects: vec![item.clone()],
            ..Session::default()
        };
        let check = Review::new(&s, Request::Remove(0)).unwrap();
        let remove = Review::new(&s, Request::Delete(0)).unwrap();
        assert!(matches!(check.action(&s, ""), Some(Action::Remove(0))));
        s.projects[0].updated_at += 1;
        assert!(remove.action(&s, "").is_none());
        s.item.as_mut().unwrap().project.shots[0].caption = "另一个版本".into();
        assert!(check.action(&s, "").is_none());
        s.item = Some(item);
        s.stamp = Arc::new(());
        assert!(check.action(&s, "").is_none());
    }
}
