//! Selection is authorized by the same account catalog as chat. A button's
//! label cannot add a model or silently switch to a different billing group.
use super::*;

impl Session {
    pub(super) fn practice(&mut self) {
        self.choices = [
            "grok-imagine-video-1.5",
            "grok-imagine-video",
            "minimax-h3-base",
            "minimax-h3-fast",
            "minimax-h3-mini",
        ]
        .into_iter()
        .map(|model| ("图片模型".to_owned(), model.to_owned()))
        .collect();
        let (group, model) = self.choices[0].clone();
        self.set_route(group, model);
    }

    pub(super) fn models_busy(&self) -> bool {
        self.models
            .as_ref()
            .is_some_and(|models| models.progress().busy())
    }

    pub(super) fn supports_start_image(&self) -> bool {
        Provider::for_model(&self.request.model).is_some()
    }

    pub(super) fn prices_busy(&self) -> bool {
        self.prices_loading
    }

    pub(super) fn quote(&self) -> String {
        if self.offline() {
            return "离线练习只展示固定示例片段，不发送描述和参考图，也不会扣费。".into();
        }
        // A wallet or a group multiplier alone cannot establish a per-call
        // price. Do not estimate from a previous receipt or a token rate.
        let draft = &self.request;
        let per_call_usd = self
            .prices
            .as_ref()
            .and_then(|list| list.per_call_usd(&draft.model, &draft.group));
        draft.quote(
            &[xingmang_account_core::video::Price {
                model: draft.model.clone(),
                group: draft.group.clone(),
                per_call_usd,
            }],
            self.balance_usd,
        )
    }

    pub(super) fn settings(&self) -> ChatSettings {
        ChatSettings {
            seconds: self.request.params.seconds,
            aspect: self.aspect,
        }
    }

    fn set_route(&mut self, group: String, model: String) {
        self.request.params.seconds = self.settings().for_model(&model).seconds;
        self.request.model = model;
        self.request.group = group;
    }

    pub(super) fn set_seconds(&mut self, seconds: u8) -> Result<(), &'static str> {
        if !chat_seconds_choices(&self.request.model).contains(&seconds) {
            return Err("所选时长不适用于当前模型，请重新选择。");
        }
        self.request.params.seconds = seconds;
        Ok(())
    }

    pub(super) fn settle_models(&mut self) {
        let (Some(models), Some(selected)) = (&self.models, &mut self.selected) else {
            return;
        };
        if models.progress().busy() {
            return;
        }
        let catalog = models.catalog(Mode::Video);
        let change = catalog.settle(selected, false);
        let mut choices = Vec::new();
        for item in catalog.menu().into_iter().flat_map(|section| section.items) {
            let mut choice = selected.clone();
            if Provider::for_model(item.model).is_some()
                && catalog.select(&mut choice, item.model)
                && let Ok(target) = models.target(&choice)
            {
                choices.push((target.group.to_owned(), target.model.to_owned()));
            }
        }
        self.choices = choices;
        if let Some(change) = change {
            self.notice = Some(change.message());
        } else if let Some(error) = models.progress().hint() {
            self.notice = Some(error.into());
        }
        if let Ok(target) = models.target(selected) {
            self.set_route(target.group.to_owned(), target.model.to_owned());
        } else {
            self.request.model.clear();
            self.request.group.clear();
        }
    }

    pub(super) fn choose(&mut self, group: String, model: String) -> Result<(), &'static str> {
        if self.models_busy() || !self.choices.iter().any(|(g, m)| g == &group && m == &model) {
            return Err(MODEL);
        }
        if !self.offline() {
            let models = self.models.as_ref().ok_or(MODEL)?;
            let selected = self.selected.as_mut().ok_or(MODEL)?;
            let mut next = selected.clone();
            if !models.catalog(Mode::Video).select(&mut next, &model)
                || next.model() != model
                || next.group() != group
                || models.target(&next).is_err()
            {
                return Err(MODEL);
            }
            *selected = next;
        }
        self.set_route(group, model);
        self.settle_models();
        Ok(())
    }

    pub(super) fn current_service(&self) -> Result<&Videos, &'static str> {
        let owner = self.account().ok_or(STALE)?;
        self.service
            .as_ref()
            .filter(|s| {
                self.scope.as_ref().is_some_and(Scope::current)
                    && owner.realm().supports_video()
                    && s.account() == owner
                    && s.current()
            })
            .ok_or(STALE)
    }

    pub(super) fn check_model(&self) -> Result<(), &'static str> {
        let scope = self.scope.as_ref().filter(|s| s.current()).ok_or(STALE)?;
        if self.models_busy()
            || self
                .models
                .as_ref()
                .is_some_and(|m| m.progress().group_error.is_some())
            || !self
                .choices
                .iter()
                .any(|(g, m)| g == &self.request.group && m == &self.request.model)
        {
            return Err(MODEL);
        }
        if scope.live {
            let service = self.current_service()?;
            let models = self.models.as_ref().ok_or(MODEL)?;
            let selected = self.selected.as_ref().ok_or(MODEL)?;
            let target = models.target(selected).map_err(|e| e.message())?;
            if service.account() != target.account
                || target.mode != Mode::Video
                || target.group != self.request.group
                || target.model != self.request.model
            {
                return Err(MODEL);
            }
            if !self.history_ready || self.workers != 0 {
                return Err(NO_HISTORY);
            }
        }
        Ok(())
    }
}

impl Desk {
    pub(super) fn refresh_movie_prices(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.movie.prices_busy() || !self.movie_current(&self.movie.stamp) {
            return;
        }
        let Some(owner) = self
            .movie
            .account()
            .filter(|id| id.realm().supports_video())
        else {
            return;
        };
        self.movie.balance_usd = self
            .account
            .home_overview()
            .filter(|report| report.owner == owner)
            .and_then(|report| report.wallet_micro_usd)
            .map(|n| n as f64 / 1_000_000.0);
        let Some(chat) = self
            .account
            .chat_service()
            .filter(|c| c.account() == owner && c.current())
        else {
            return;
        };
        let pricing = chat.pricing();
        if self
            .movie
            .prices
            .as_ref()
            .is_some_and(|list| pricing.accepts(list))
        {
            return;
        }
        self.movie.prices_loading = true;
        let stamp = self.movie.stamp.clone();
        cx.spawn_in(w, async move |this, cx| {
            let prices = cx
                .background_executor()
                .spawn(async move {
                    pricing
                        .read()
                        .ok()
                        .flatten()
                        .filter(|list| pricing.accepts(list))
                })
                .await;
            let _ = this.update_in(cx, |d, _, c| {
                if d.movie_current(&stamp) {
                    d.movie.prices_loading = false;
                    d.movie.prices = prices.filter(|p| p.current());
                    c.notify();
                }
            });
        })
        .detach();
    }

    pub(super) fn refresh_movie(
        &mut self,
        refresh: Refresh,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(owner) = self.movie.account() else {
            return;
        };
        if !owner.realm().supports_video() {
            self.movie.notice = Some("当前账号不支持生成视频。".into());
            return;
        }
        let Some(chat) = self
            .account
            .chat_service()
            .filter(|c| c.account() == owner && c.current())
        else {
            self.movie.notice = Some("账号暂不可用，请稍后刷新视频模型。".into());
            return;
        };
        if self.movie.current_service().is_err() {
            let Ok(sources) = self.asset_library(w, cx) else {
                self.movie.notice = Some(NO_HISTORY.into());
                return;
            };
            let Some(scope) = self.movie.scope.as_ref() else {
                return;
            };
            let Ok((files, service)) = Files::account(scope, chat.clone(), sources) else {
                self.movie.notice = Some(NO_HISTORY.into());
                return;
            };
            self.movie.service = Some(service);
            self.movie.files = Some(files);
        }
        self.refresh_movie_prices(w, cx);
        self.read_movie_history(w, cx);
        let Some(request) = self
            .movie
            .models
            .as_mut()
            .and_then(|m| m.begin_refresh(refresh))
        else {
            return;
        };
        let stamp = self.movie.stamp.clone();
        cx.spawn_in(w, async move |this, cx| {
            let groups = cx
                .background_executor()
                .spawn(async move { chat.groups() })
                .await;
            let _ = this.update_in(cx, |d, w, c| {
                if d.movie_current(&stamp)
                    && let Some(models) = d.movie.models.as_mut()
                {
                    models.complete_groups(request, groups);
                    d.read_movie_models(w, c);
                }
            });
        })
        .detach();
    }

    fn read_movie_models(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(models) = &mut self.movie.models else {
            return;
        };
        for request in models.take_requests() {
            let stamp = self.movie.stamp.clone();
            let client = self
                .account
                .chat_service()
                .filter(|s| s.account() == request.account() && s.current());
            let group = request.group().to_owned();
            cx.spawn_in(w, async move |this, cx| {
                let ids = cx
                    .background_executor()
                    .spawn(async move { client.ok_or(Failure::SessionLost)?.models(&group) })
                    .await;
                let _ = this.update_in(cx, |d, w, c| {
                    if d.movie_current(&stamp)
                        && let Some(models) = d.movie.models.as_mut()
                    {
                        models.complete_models(&request, ids.map(|ids| (request.group(), ids)));
                        d.read_movie_models(w, c);
                    }
                });
            })
            .detach();
        }
        self.movie.settle_models();
        cx.notify();
    }
}
