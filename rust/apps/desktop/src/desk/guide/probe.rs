//! Exercise the same input, card, step and keyboard handlers as the live window.
use super::*;
use crate::probe::draw;
use std::io::Error;

pub(in crate::desk) fn verify_guide(
    desk: &Entity<Desk>,
    w: &mut Window,
    cx: &mut App,
) -> gpui::Result<()> {
    use super::checks::{hit, key};
    key("/", w, cx);
    if !desk.read(cx).guide.editing(w, cx) {
        return Err(Error::other("tutorial search did not receive keyboard focus").into());
    }
    let input = desk.read(cx).guide.input.clone();
    const QUERY: &str = "Quota exceeded";
    desk.update(cx, |s, c| s.set_guide_query(QUERY, w, c));
    draw(w, cx);
    let guide = &desk.read(cx).guide;
    if &*input.read(cx).value() != QUERY || guide.directory.words != ["quota", "exceeded"] {
        return Err(Error::other("tutorial search input and filter are out of sync").into());
    }
    let [index] = guide.directory.visible[..] else {
        return Err(Error::other(format!(
            "tutorial note search must match exactly one topic, found {}",
            guide.directory.visible.len()
        ))
        .into());
    };
    if guide.directory.topics[index].id != "messages" {
        return Err(Error::other("tutorial note search matched the wrong topic").into());
    }
    hit("tutorial-topic-messages", w, cx)?;
    let guide = &desk.read(cx).guide;
    if !guide
        .article
        .as_ref()
        .is_some_and(|a| a.index == index && a.current == 2 && a.expanded.contains(&(2, 1)))
    {
        return Err(Error::other("tutorial search did not reveal the matching note").into());
    }
    key("escape", w, cx);
    let guide = &desk.read(cx).guide;
    if guide.article.is_some()
        || !guide.cards[index].is_focused(w)
        || &*input.read(cx).value() != QUERY
    {
        return Err(Error::other("tutorial did not restore search and card focus").into());
    }
    desk.update(cx, |s, c| s.set_guide_query("", w, c));
    draw(w, cx);
    let list = &desk.read(cx).guide.directory;
    if !input.read(cx).value().is_empty()
        || !list.words.is_empty()
        || list.visible.len() != list.topics.len()
    {
        return Err(
            Error::other("clearing tutorial search did not restore the full catalog").into(),
        );
    }
    hit("tutorial-topic-start", w, cx)?;
    desk.update(cx, |s, c| s.guide_jump(2, w, c));
    draw(w, cx);
    key("escape", w, cx);
    hit("tutorial-topic-start", w, cx)?;
    if !desk
        .read(cx)
        .guide
        .article
        .as_ref()
        .is_some_and(|a| a.current == 2)
    {
        return Err(Error::other("tutorial did not resume at the first unread step").into());
    }
    key("escape", w, cx);
    hit("tutorial-open-guide", w, cx)?;
    if !desk.read(cx).guide.practice {
        return Err(Error::other("guided practice shortcut did not open").into());
    }
    key("escape", w, cx);
    if desk.read(cx).account.profile().is_none()
        && desk.read(cx).account.page == account::Screen::Login
    {
        desk.update(cx, |s, c| s.guide_action(Destination::Keys, w, c));
        let s = desk.read(cx);
        if s.nav.page() != Page::Account
            || s.account.page != account::Screen::Login
            || s.account.busy
            || s.account.profile().is_some()
        {
            return Err(Error::other("signed-out tutorial should stop at the account page").into());
        }
        desk.update(cx, |s, c| s.visit(Page::Guide, w, c));
    }
    Ok(())
}
