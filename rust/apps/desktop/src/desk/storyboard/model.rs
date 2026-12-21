//! Model and price data is bound to one login, never to a display name.
use super::*;
use xingmang_account_core::video::{Price, Provider};

pub(super) fn discover(chat: &Chat) -> ChatModels {
    let mut models = ChatModels::new(chat.account());
    if let Some(ticket) = models.begin_refresh(Refresh::Manual) {
        models.complete_groups(ticket, chat.groups());
    }
    loop {
        let requests = models.take_requests();
        if requests.is_empty() || !chat.current() {
            break;
        }
        for request in requests {
            let ids = chat.models(request.group());
            models.complete_models(&request, ids.map(|ids| (request.group(), ids)));
        }
    }
    models
}

fn choices(models: &ChatModels, account: AccountId, mode: Mode) -> Vec<(String, String)> {
    let catalog = models.catalog(mode);
    let mut preferred = Selection::new(account, mode);
    catalog.settle(&mut preferred, false);
    let mut targets = Vec::new();
    for item in catalog.menu().into_iter().flat_map(|section| section.items) {
        let mut choice = preferred.clone();
        if (mode != Mode::Video || Provider::for_model(item.model).is_some())
            && catalog.select(&mut choice, item.model)
            && let Ok(target) = models.target(&choice)
            && target.account == account
            && target.mode == mode
        {
            targets.push((target.group.to_owned(), target.model.to_owned()));
        }
    }
    targets.sort_by_key(|(group, model)| group != preferred.group() || model != preferred.model());
    targets
}

impl Session {
    pub(super) fn models_busy(&self) -> bool {
        self.model_request.is_some()
    }

    pub(super) fn prices_busy(&self) -> bool {
        self.price_request.is_some()
    }

    pub(super) fn video_prices(&self) -> Vec<Price> {
        if self.offline() {
            return Vec::new();
        }
        self.prices
            .as_ref()
            .filter(|p| {
                self.stores
                    .as_ref()
                    .is_some_and(|s| s.chat.pricing().accepts(p))
            })
            .map(PriceList::video_prices)
            .unwrap_or_default()
    }

    // Don't overwrite a saved model or silently move a customer to another
    // billing group when discovery returns different choices.
    pub(super) fn set_default_models(&mut self) {
        let Some(item) = &mut self.item else { return };
        if !self.new_draft || self.after_save.is_some() {
            return;
        }
        let p = &mut item.project;
        if p.settings.text_model.is_empty()
            && p.settings.text_group.is_empty()
            && let Some((group, model)) = self.text_choices.first()
        {
            p.settings.text_group = group.clone();
            p.settings.text_model = model.clone();
        }
        if p.settings.video_model.is_empty()
            && p.settings.video_group.is_empty()
            && let Some((group, model)) = self.video_choices.first()
        {
            p.select_video_model(model, group);
        }
    }

    pub(super) fn accept_models(&mut self, models: ChatModels, account: AccountId) {
        self.text_choices = choices(&models, account, Mode::Text);
        self.video_choices = choices(&models, account, Mode::Video);
        if let Some(hint) = models.progress().hint()
            && self.notice.is_none()
        {
            self.notice = Some(hint.into());
        }
        self.models = Some(models);
        self.set_default_models();
    }

    pub(super) fn check_route(&self, mode: Mode, group: &str, model: &str) -> Outcome<()> {
        let account = self.stores()?.chat.account();
        let models = self.models.as_ref().ok_or(MODEL)?;
        let choices = match mode {
            Mode::Text => &self.text_choices,
            Mode::Video => &self.video_choices,
            _ => return Err(MODEL.into()),
        };
        if self.models_busy()
            || models.progress().group_error.is_some()
            || !choices.iter().any(|(g, m)| g == group && m == model)
        {
            return Err(MODEL.into());
        }
        let selected = Selection::restore(account, mode, group, model).map_err(|_| MODEL)?;
        let target = models.target(&selected).map_err(|e| e.message())?;
        if target.mode != mode
            || target.account != account
            || target.group != group
            || target.model != model
        {
            return Err(MODEL.into());
        }
        Ok(())
    }
}

impl Desk {
    pub(super) fn refresh_story_models(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.refresh_story_prices(w, cx);
        let s = &mut self.storyboard;
        let Ok(stores) = s.stores() else { return };
        if s.models_busy() {
            return;
        }
        let stamp = s.stamp.clone();
        let ticket = Arc::new(());
        s.model_request = Some(ticket.clone());
        let account = stores.chat.account();
        cx.spawn_in(w, async move |this, cx| {
            let models = cx
                .background_executor()
                .spawn(async move { discover(&stores.chat) })
                .await;
            let _ = this.update_in(cx, |d, w, c| {
                if d.story_current(&stamp)
                    && d.storyboard
                        .model_request
                        .as_ref()
                        .is_some_and(|active| Arc::ptr_eq(active, &ticket))
                {
                    d.storyboard.model_request = None;
                    if d.storyboard
                        .stores()
                        .is_ok_and(|s| s.chat.account() == account)
                    {
                        d.storyboard.accept_models(models, account);
                        d.schedule_story_save(w, c);
                    }
                    c.notify();
                }
            });
        })
        .detach();
    }

    pub(super) fn refresh_story_prices(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let s = &mut self.storyboard;
        if s.offline() || s.prices_busy() {
            return;
        }
        let Ok(stores) = s.stores() else { return };
        let pricing = stores.chat.pricing();
        if s.prices.as_ref().is_some_and(|p| pricing.accepts(p)) {
            return;
        }
        let stamp = s.stamp.clone();
        let ticket = Arc::new(());
        s.price_request = Some(ticket.clone());
        cx.spawn_in(w, async move |this, cx| {
            let prices = cx
                .background_executor()
                .spawn(async move { pricing.read().ok().flatten().filter(|p| pricing.accepts(p)) })
                .await;
            let _ = this.update_in(cx, |d, _, c| {
                if d.story_current(&stamp)
                    && d.storyboard
                        .price_request
                        .as_ref()
                        .is_some_and(|active| Arc::ptr_eq(active, &ticket))
                {
                    d.storyboard.price_request = None;
                    d.storyboard.prices = prices.filter(|p| p.current());
                    c.notify();
                }
            });
        })
        .detach();
    }
}
