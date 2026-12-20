//! Copy-on-write storage for live data and queued saves. Serialize the original
//! value directly so existing archives stay readable and never gain runtime IDs.
use super::*;
use std::ops::{Deref, DerefMut};

pub(super) fn serialize<T: Serialize, S: serde::Serializer>(
    data: &Arc<T>,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    data.as_ref().serialize(serializer)
}

pub(super) fn deserialize<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Arc<T>, D::Error> {
    T::deserialize(deserializer).map(Arc::new)
}

impl From<ChatMessageData> for ChatMessage {
    fn from(data: ChatMessageData) -> Self {
        Self(Arc::new(data))
    }
}

impl Deref for ChatMessage {
    type Target = ChatMessageData;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl DerefMut for ChatMessage {
    fn deref_mut(&mut self) -> &mut Self::Target {
        Arc::make_mut(&mut self.0)
    }
}

impl Clone for Conversation {
    fn clone(&self) -> Self {
        // A search index can be as large as the entire transcript. A queued
        // save must neither copy nor retain this UI-only cache.
        Self {
            data: self.data.clone(),
            revision: self.revision,
            searchable: OnceLock::new(),
        }
    }
}

impl Deref for Conversation {
    type Target = ConversationData;

    fn deref(&self) -> &Self::Target {
        &self.data
    }
}

impl DerefMut for Conversation {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.searchable.take();
        Arc::make_mut(&mut self.data)
    }
}
