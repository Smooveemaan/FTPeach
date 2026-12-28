//! Saved sites, folders (up to `MAX_FOLDER_DEPTH` levels deep), and their
//! layout. Owns the secret migration to/from the Stronghold vault, since that
//! migration only ever touches sites.json.

use super::{JsonMap, Store};
use crate::domain::{
    Credentials, Protocol, ServerSettings, SiteLayoutEntry, invalid_connection_settings,
};
use crate::ipc::{CommandError, ErrorCode};
use crate::protocol::config::{
    MAX_HOST_LEN, MAX_SITE_CONNECTIONS, MAX_URL_OR_FILE_LEN, MAX_USER_LEN,
};
use crate::security::credential_scope::{SecretTransfer, site_transfer};
use crate::security::sensitive_string::SensitiveString;
use crate::security::vault::{SecretUpdate, Vault};
use anyhow::{Context, Result};
use base64::Engine;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use zeroize::Zeroize;

pub struct SaveSiteOutcome {
    pub id: String,
    pub secret_not_persisted: bool,
}

const MAX_SITE_STRING_LEN: usize = 4096;
pub(crate) const MAX_FOLDER_DEPTH: usize = 4;

fn validate_name(name: &str, empty_message: &str, too_long_message: &str) -> Result<()> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        anyhow::bail!(CommandError::new(ErrorCode::InvalidInput, empty_message));
    }
    if trimmed.chars().count() > MAX_SITE_STRING_LEN {
        anyhow::bail!(CommandError::new(ErrorCode::InvalidInput, too_long_message));
    }
    Ok(())
}

pub(crate) fn validate_site_input(input: &JsonMap) -> Result<()> {
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    validate_name(name, "Site name is required", "Site name is too long")?;

    // The TypeScript types are not a boundary: a folder saved as a site, or
    // a password that is not a string, would otherwise be read as something
    // the confirmation of a password move did not describe.
    if !crate::security::credential_scope::is_site_kind(input) {
        anyhow::bail!(CommandError::new(
            ErrorCode::InvalidInput,
            "Unsupported bookmark kind",
        ));
    }
    for (key, valid) in [
        ("password", Value::is_string as fn(&Value) -> bool),
        ("keyPassphrase", Value::is_string),
        ("removePassword", Value::is_boolean),
        ("removeKeyPassphrase", Value::is_boolean),
        ("openTerminalOnConnect", Value::is_boolean),
        ("icon", Value::is_string),
        ("color", Value::is_string),
    ] {
        if input
            .get(key)
            .is_some_and(|value| !value.is_null() && !valid(value))
        {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                format!("Invalid {key}"),
            ));
        }
    }
    for key in ["icon", "color"] {
        if let Some(value) = input.get(key).and_then(Value::as_str)
            && value.chars().count() > MAX_SITE_STRING_LEN
        {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                format!("{key} is too long"),
            ));
        }
    }

    if input.get("kind").and_then(Value::as_str) == Some("local") {
        let local_path = input
            .get("localPath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if local_path.is_empty()
            || local_path.chars().count() > MAX_SITE_STRING_LEN
            || !std::path::Path::new(local_path).is_absolute()
        {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "A valid absolute local folder path is required",
            ));
        }
        return Ok(());
    }

    let protocol_raw = input.get("protocol").and_then(Value::as_str).unwrap_or("");
    let protocol: Protocol = serde_json::from_value(Value::String(protocol_raw.to_string()))
        .map_err(|_| {
            anyhow::Error::new(CommandError::new(
                ErrorCode::InvalidInput,
                format!("Unsupported protocol: {protocol_raw}"),
            ))
        })?;

    if matches!(protocol, Protocol::Webdav) {
        let webdav_url = input
            .get("webdavUrl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if webdav_url.is_empty() {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "WebDAV URL is required",
            ));
        }
        if webdav_url.len() > MAX_URL_OR_FILE_LEN {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "WebDAV URL is too long",
            ));
        }
        let valid_url = reqwest::Url::parse(webdav_url).ok().is_some_and(|url| {
            matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
        });
        if !valid_url {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "WebDAV URL must be an absolute HTTP(S) URL",
            ));
        }
    } else {
        let host = input
            .get("host")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if host.is_empty() {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "Host is required",
            ));
        }
        if host.len() > MAX_HOST_LEN {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "Host is too long",
            ));
        }
    }

    if let Some(limit) = input.get("maxConnections")
        && !limit.is_null()
        && !limit.as_u64().is_some_and(|value| {
            value == 0 || (2..=u64::from(MAX_SITE_CONNECTIONS)).contains(&value)
        })
    {
        anyhow::bail!(CommandError::new(
            ErrorCode::InvalidInput,
            "maxConnections must be 0 (unlimited) or between 2 and 128",
        ));
    }

    if let Some(encoding) = input.get("encoding")
        && !encoding.is_null()
        && encoding
            .as_str()
            .is_none_or(|label| crate::protocol::ftp_charset::parse(label).is_err())
    {
        anyhow::bail!(CommandError::new(
            ErrorCode::InvalidInput,
            "Unsupported file name encoding",
        ));
    }

    if let Some(port) = input.get("port")
        && !port.is_null()
    {
        let in_range = port
            .as_u64()
            .is_some_and(|value| (1..=65535).contains(&value));
        if !in_range {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "Port must be between 1 and 65535",
            ));
        }
    }

    // A server's fields have the limits a connect applies, in bytes.
    for (key, limit) in [
        ("user", MAX_USER_LEN),
        ("remotePath", crate::protocol::MAX_REMOTE_PATH_LEN),
        ("keyPath", MAX_URL_OR_FILE_LEN),
        ("caCertPath", MAX_URL_OR_FILE_LEN),
    ] {
        if let Some(value) = input.get(key).and_then(Value::as_str)
            && value.len() > limit
        {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                format!("{key} is too long"),
            ));
        }
    }

    Ok(())
}

// Reads a renderer-supplied `parentId` value as `None` (root) or a folder
// id, rejecting anything that isn't a JSON string or null outright.
fn parse_parent_id(value: Option<&Value>) -> Result<Option<String>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => anyhow::bail!(CommandError::new(
            ErrorCode::InvalidInput,
            "parentId must be a string or null",
        )),
    }
}

/// Whether a stored bookmark has a saved password, in DPAPI, legacy
/// plaintext or the vault.
fn has_saved_password(site: &JsonMap) -> bool {
    site.get("hasPassword").and_then(Value::as_bool) == Some(true)
        || Store::has_saved_secret(site, "enc", "plain")
}

/// Whether a stored bookmark has a saved key passphrase, as
/// [`has_saved_password`] says of its password.
fn has_saved_key_passphrase(site: &JsonMap) -> bool {
    site.get("hasKeyPassphrase").and_then(Value::as_bool) == Some(true)
        || Store::has_saved_secret(site, "keyEnc", "keyPlain")
}

/// Refuses a save that would leave the saved password with a recipient
/// other than the one the caller confirmed (`None`: no move confirmed).
/// Runs under the lock that serializes bookmark writes, so it judges the
/// bookmark as it is when the save lands, and `password_replaced` is what
/// the save really does: a new password that could not be protected is not
/// saved, so the old one would stay.
fn ensure_confirmed_move(
    stored: Option<&JsonMap>,
    input: &JsonMap,
    password_replaced: bool,
    confirmed: Option<&SecretTransfer>,
    new_password_failed: bool,
) -> Result<()> {
    let stored = stored.map(|site| (site.clone(), has_saved_password(site)));
    let moved = site_transfer(stored.as_ref(), input, password_replaced);
    if moved.as_ref() == confirmed {
        return Ok(());
    }
    if new_password_failed {
        anyhow::bail!(CommandError::new(
            ErrorCode::SecretNotProtected,
            "The new password could not be protected; the bookmark was not changed",
        ));
    }
    anyhow::bail!(CommandError::new(
        ErrorCode::PermissionDenied,
        "The saved password would go to a server that was not confirmed",
    ))
}

/// Whether `entry` belongs in `local_paths_file()` rather than `sites_file()`.
pub(crate) fn is_local_scope_entry(entry: &JsonMap) -> bool {
    match entry.get("kind").and_then(Value::as_str) {
        Some("local") => true,
        Some("folder") => entry.get("managerScope").and_then(Value::as_str) == Some("localPaths"),
        _ => false,
    }
}

fn entry_id(entry: &JsonMap) -> Option<&str> {
    entry
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn entry_kind(entry: &JsonMap) -> Option<&str> {
    entry.get("kind").and_then(Value::as_str)
}

fn entry_parent_id(entry: &JsonMap) -> Option<&str> {
    entry
        .get("parentId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn normalize_folder_name(name: &str) -> String {
    name.trim().to_lowercase()
}

/// Depth of the folder subtree rooted at `root_id`, counting `root_id` itself
/// (1 when it has no child folders). Guards against corrupted cycles on disk.
fn folder_subtree_levels(entries: &[JsonMap], root_id: &str) -> usize {
    fn walk<'a>(
        entries: &'a [JsonMap],
        folder_id: &'a str,
        visited: &mut std::collections::HashSet<&'a str>,
    ) -> usize {
        let mut deepest_child = 0;
        for entry in entries {
            if entry_kind(entry) != Some("folder") || entry_parent_id(entry) != Some(folder_id) {
                continue;
            }
            let Some(child_id) = entry_id(entry) else {
                continue;
            };
            if visited.insert(child_id) {
                deepest_child = deepest_child.max(walk(entries, child_id, visited));
                visited.remove(child_id);
            }
        }
        1 + deepest_child
    }

    let mut visited = std::collections::HashSet::from([root_id]);
    walk(entries, root_id, &mut visited)
}

fn walk_parent_chain<'a, F>(target_id: &'a str, parent_id: &'a str, mut lookup: F) -> Result<usize>
where
    F: FnMut(&str) -> Option<(Option<&'a str>, Option<&'a str>)>,
{
    if parent_id == target_id {
        anyhow::bail!(CommandError::new(
            ErrorCode::InvalidInput,
            "An entry cannot be its own parent",
        ));
    }
    let mut visited = std::collections::HashSet::from([target_id]);
    let mut ancestor_depth = 0usize;
    let mut cursor = Some(parent_id);
    while let Some(cur_id) = cursor {
        if cur_id == target_id {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "A folder cannot be moved inside itself or its descendant",
            ));
        }
        if !visited.insert(cur_id) {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "Folder hierarchy contains a cycle",
            ));
        }
        let Some((cur_kind, next_parent)) = lookup(cur_id) else {
            anyhow::bail!(CommandError::new(
                ErrorCode::NotFound,
                format!("Parent folder not found: {cur_id}"),
            ));
        };
        if cur_kind != Some("folder") {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                format!("Parent entry is not a folder: {cur_id}"),
            ));
        }
        ancestor_depth += 1;
        cursor = next_parent;
    }
    Ok(ancestor_depth)
}

fn validate_parent(
    entries: &[JsonMap],
    target_id: &str,
    target_kind: Option<&str>,
    parent_id: Option<&str>,
) -> Result<()> {
    let Some(parent_id) = parent_id else {
        return Ok(());
    };
    let ancestor_depth = walk_parent_chain(target_id, parent_id, |cur_id| {
        entries
            .iter()
            .find(|e| entry_id(e) == Some(cur_id))
            .map(|e| (entry_kind(e), entry_parent_id(e)))
    })?;

    if target_kind == Some("folder") {
        let subtree_levels = folder_subtree_levels(entries, target_id);
        if ancestor_depth + subtree_levels > MAX_FOLDER_DEPTH {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                format!("Folders cannot be nested more than {MAX_FOLDER_DEPTH} levels deep"),
            ));
        }
    } else if ancestor_depth > MAX_FOLDER_DEPTH {
        anyhow::bail!(CommandError::new(
            ErrorCode::InvalidInput,
            format!("Folders cannot be nested more than {MAX_FOLDER_DEPTH} levels deep"),
        ));
    }
    Ok(())
}

fn validate_unique_folder_name(
    entries: &[JsonMap],
    folder_id: &str,
    parent_id: Option<&str>,
    name: &str,
) -> Result<()> {
    let needle = normalize_folder_name(name);
    let duplicate = entries.iter().any(|entry| {
        entry_kind(entry) == Some("folder")
            && entry_id(entry) != Some(folder_id)
            && entry_parent_id(entry) == parent_id
            && entry
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|other| normalize_folder_name(other) == needle)
    });
    if duplicate {
        anyhow::bail!(CommandError::new(
            ErrorCode::InvalidInput,
            "A folder with this name already exists here",
        ));
    }
    Ok(())
}

fn validate_layout_hierarchy(
    by_id: &HashMap<String, JsonMap>,
    layout: &[SiteLayoutEntry],
) -> Result<()> {
    let planned_parent: HashMap<&str, Option<&str>> = layout
        .iter()
        .map(|item| {
            (
                item.id.as_str(),
                item.parent_id.as_deref().filter(|s| !s.is_empty()),
            )
        })
        .collect();

    for item in layout {
        let record = &by_id[&item.id];
        let is_folder = entry_kind(record) == Some("folder");
        let Some(pid) = planned_parent[item.id.as_str()] else {
            continue;
        };
        let ancestor_depth = walk_parent_chain(item.id.as_str(), pid, |cur_id| {
            by_id
                .get(cur_id)
                .map(|e| (entry_kind(e), planned_parent.get(cur_id).copied().flatten()))
        })?;
        let max_ancestors = if is_folder {
            MAX_FOLDER_DEPTH - 1
        } else {
            MAX_FOLDER_DEPTH
        };
        if ancestor_depth > max_ancestors {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                format!("Folders cannot be nested more than {MAX_FOLDER_DEPTH} levels deep"),
            ));
        }
    }

    // Prevent introducing duplicate sibling folder names in the new layout,
    // while tolerating untouched pre-existing duplicates from older versions.
    let mut sibling_folders: HashMap<(Option<&str>, String), Vec<&str>> = HashMap::new();
    for item in layout {
        let record = &by_id[&item.id];
        if entry_kind(record) != Some("folder") {
            continue;
        }
        let name = record.get("name").and_then(Value::as_str).unwrap_or("");
        sibling_folders
            .entry((
                planned_parent[item.id.as_str()],
                normalize_folder_name(name),
            ))
            .or_default()
            .push(item.id.as_str());
    }
    for ((new_parent, _), ids) in sibling_folders {
        if ids.len() < 2 {
            continue;
        }
        let introduced_by_move = ids
            .iter()
            .any(|id| entry_parent_id(&by_id[*id]) != new_parent);
        if introduced_by_move {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "A folder with this name already exists here",
            ));
        }
    }
    Ok(())
}

mod mutations;
mod queries;
mod transfer;
pub(crate) use transfer::{
    ImportFailed, ImportedSecret, SitesImported, validate_import_folder_hierarchy,
};
