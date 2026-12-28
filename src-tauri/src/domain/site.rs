use super::JsonMap;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SavedSite(pub JsonMap);

/// One entry in a full drag-and-drop layout committed by
/// [`Store::apply_layout`].
///
/// Vector order becomes the persisted flat order, and `parent_id` sets the
/// parent folder for both bookmarks and nested folders (up to `MAX_FOLDER_DEPTH`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteLayoutEntry {
    pub id: String,
    pub parent_id: Option<String>,
}
