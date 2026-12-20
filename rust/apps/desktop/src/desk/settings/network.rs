//! Persist only choices for this package. No endpoint, credentials or account
//! identifiers are accepted, and no connectivity test is started here.
use super::*;
use xingmang_distribution::Order;
use xingmang_route_policy::{Line, Preference, Realm, Route, Routes};

mod controls;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(in crate::desk) struct Network {
    pub(in crate::desk) order: Order,
    pub(in crate::desk) relay: Preference,
}

impl Network {
    pub(in crate::desk) fn encode(self) -> Vec<u8> {
        let order = match self.order {
            Order::Auto => "auto",
            Order::MirrorFirst => "mirror-first",
            Order::OfficialFirst => "official-first",
        };
        format!("1\n{order}\n{}", self.relay.name()).into_bytes()
    }

    pub(in crate::desk) fn decode(bytes: &[u8]) -> Option<Self> {
        let (order, relay) = std::str::from_utf8(bytes)
            .ok()?
            .strip_prefix("1\n")?
            .split_once('\n')?;
        let order = match order {
            "auto" => Order::Auto,
            "mirror-first" => Order::MirrorFirst,
            "official-first" => Order::OfficialFirst,
            _ => return None,
        };
        Some(Self {
            order,
            relay: Preference::parse(Some(relay))?,
        })
    }

    pub(super) fn route(self, realm: Realm) -> Route {
        // Storage roots are separate for each realm. Never apply the saved
        // choice to the other realm, even in the policy's offline snapshot.
        let (xm, legacy) = match realm {
            Realm::Xingmang => (self.relay, Preference::Auto),
            Realm::Legacy => (Preference::Auto, self.relay),
        };
        Routes::new(xm, legacy, Default::default()).route(realm)
    }
}

// The initial read runs off-thread. Preserve each choice made before it
// completes, including explicit changes back to automatic.
#[derive(Clone, Copy, Default)]
pub(super) struct Edits {
    order: bool,
    relay: bool,
}

impl Edits {
    fn merge(self, current: Network, loaded: Network) -> Network {
        Network {
            order: if self.order {
                current.order
            } else {
                loaded.order
            },
            relay: if self.relay {
                current.relay
            } else {
                loaded.relay
            },
        }
    }
}

impl Desk {
    pub(in crate::desk) fn restore_network(&mut self, loaded: Network) {
        let settings = &mut self.settings;
        settings.network = settings.network_edits.merge(settings.network, loaded);
        self.manager.order = settings.network.order;
        self.apply_idle_route();
    }

    fn apply_idle_route(&mut self) {
        let active = self.settings.active_route;
        let next = self.settings.network.route(active.realm);
        if !active.restart_required(next.preference)
            || self.manager.busy()
            || self.manager.confirming()
            || !self.account.set_idle_line(next.line)
        {
            return;
        }
        // A late read must not replace an explicit tool choice under review.
        if self.nav.page() != Page::Manage || self.manager.line == active.line {
            self.manager.line = next.line;
        }
        self.settings.active_route = next;
    }

    fn network_edit_allowed(&self, cx: &Context<Self>) -> bool {
        !self.composing(cx)
            && !self.drawer
            && self.command.active.is_none()
            && !self.manager.confirming()
    }

    pub(in crate::desk) fn set_download_order(
        &mut self,
        order: Order,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !matches!(self.nav.page(), Page::Settings | Page::Manage)
            || !self.network_edit_allowed(cx)
        {
            return false;
        }
        self.settings.network_edits.order = true;
        self.settings.network.order = order;
        // Existing install jobs hold a copy of their confirmed order.
        self.manager.order = order;
        self.save_network(w, cx);
        cx.notify();
        true
    }

    fn set_relay_preference(&mut self, relay: Preference, w: &mut Window, cx: &mut Context<Self>) {
        if self.nav.page() != Page::Settings || !self.network_edit_allowed(cx) {
            return;
        }
        self.settings.network_edits.relay = true;
        self.settings.network.relay = relay;
        self.apply_idle_route();
        self.save_network(w, cx);
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_accept_only_known_versions_and_exact_choices() {
        for order in [Order::Auto, Order::MirrorFirst, Order::OfficialFirst] {
            for relay in [
                Preference::Auto,
                Preference::Fixed(Line::Primary),
                Preference::Fixed(Line::Direct),
            ] {
                let prefs = Network { order, relay };
                assert_eq!(Network::decode(&prefs.encode()), Some(prefs));
            }
        }
        assert_eq!(Network::default().encode(), b"1\nauto\nauto");
        for raw in [
            "",
            "2\nauto\nauto",
            "1\nauto",
            "1\nauto\n",
            "1\n\nauto",
            "1\nunknown\nprimary",
            "1\nauto\n primary",
            "1\nauto\ndirect\n",
            "1\nauto\nhttps://example.invalid",
            "1\nauto\nprimary\nextra",
        ] {
            assert_eq!(Network::decode(raw.as_bytes()), None);
        }
        assert_eq!(Network::decode(&[0xff]), None);
    }

    #[test]
    fn late_load_preserves_only_the_choices_already_made() {
        let current = Network::default();
        let loaded = Network {
            order: Order::OfficialFirst,
            relay: Preference::Fixed(Line::Direct),
        };
        for order in [false, true] {
            for relay in [false, true] {
                let edits = Edits { order, relay };
                let result = edits.merge(current, loaded);
                assert_eq!(result.order == Order::Auto, order);
                assert_eq!(result.relay == Preference::Auto, relay);
            }
        }
    }

    #[test]
    fn startup_uses_the_bound_realm_without_settling_legacy_automatic_routing() {
        let auto = Network::default();
        for (realm, first, settled) in [
            (Realm::Xingmang, Line::Direct, true),
            (Realm::Legacy, Line::Primary, false),
        ] {
            let active = auto.route(realm);
            assert_eq!(
                (active.realm, active.line, active.settled),
                (realm, first, settled)
            );
            assert!(!active.restart_required(Preference::Auto));
            for line in [Line::Primary, Line::Direct] {
                let relay = Preference::Fixed(line);
                let route = Network { relay, ..auto }.route(realm);
                assert!(active.restart_required(relay));
                assert_eq!((route.line, route.settled), (line, true));
                assert!(!route.restart_required(relay));
            }
        }
    }
}
