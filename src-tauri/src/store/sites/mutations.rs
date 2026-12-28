use super::*;

impl Store {
    /// Saves a bookmark that moves no saved password to a new recipient.
    pub async fn save_site(&self, input: JsonMap) -> Result<SaveSiteOutcome> {
        self.save_site_inner(input, None, None, Self::protect_secret)
            .await
    }

    pub(super) async fn save_site_with_vault_flags(
        &self,
        input: JsonMap,
        vault_flags: (bool, bool),
    ) -> Result<SaveSiteOutcome> {
        self.save_site_inner(input, None, Some(vault_flags), Self::protect_secret)
            .await
    }

    /// `confirmed` is the password move the user approved for this save, or
    /// `None`; any other move the save would make is refused.
    pub(crate) async fn save_site_with_protector<F>(
        &self,
        input: JsonMap,
        confirmed: Option<&SecretTransfer>,
        protect: F,
    ) -> Result<SaveSiteOutcome>
    where
        F: Fn(&[u8]) -> Result<Vec<u8>> + Copy,
    {
        self.save_site_inner(input, confirmed, None, protect).await
    }

    async fn save_site_inner<F>(
        &self,
        input: JsonMap,
        confirmed: Option<&SecretTransfer>,
        vault_flags: Option<(bool, bool)>,
        protect: F,
    ) -> Result<SaveSiteOutcome>
    where
        F: Fn(&[u8]) -> Result<Vec<u8>> + Copy,
    {
        validate_site_input(&input)?;
        let parent_id = parse_parent_id(input.get("parentId"))?;
        let is_local = input.get("kind").and_then(Value::as_str) == Some("local");

        self.ensure_storage_split().await?;
        let path = if is_local {
            self.local_paths_file()
        } else {
            self.sites_file()
        };
        let lock = self.lock_for(&path).await;
        let _guard = lock.lock().await;

        let (mut sites, previous): (Vec<JsonMap>, _) = self
            .read_json_for_write_with_previous(&path, Vec::new())
            .await?;
        let explicit_id = input
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        let id = explicit_id
            .map(|s| s.to_string())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let idx = sites
            .iter()
            .position(|s| s.get("id").and_then(|v| v.as_str()) == Some(id.as_str()));
        if idx.is_none() && explicit_id.is_some() {
            let other_path = if is_local {
                self.sites_file()
            } else {
                self.local_paths_file()
            };
            let other: Vec<JsonMap> = self.read_json(&other_path, Vec::new()).await;
            if other
                .iter()
                .any(|entry| entry.get("id").and_then(Value::as_str) == Some(id.as_str()))
            {
                anyhow::bail!(CommandError::new(
                    ErrorCode::InvalidInput,
                    "Cannot reuse an ID from another bookmark scope",
                ));
            }
        }
        let existing = idx.map(|i| sites[i].clone());
        if let Some(existing) = existing.as_ref()
            && existing.get("kind").and_then(Value::as_str) == Some("folder")
        {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "Cannot replace a folder with a site",
            ));
        }
        validate_parent(&sites, &id, None, parent_id.as_deref())?;

        if is_local {
            let record = site_record(&input, &id, parent_id, existing.as_ref())?;
            match idx {
                Some(i) => sites[i] = record,
                None => sites.push(record),
            }
            self.write_json_with_previous(&path, &sites, previous)
                .await?;
            return Ok(SaveSiteOutcome {
                id,
                secret_not_persisted: false,
            });
        }

        let password = input.get("password").and_then(|v| v.as_str()).unwrap_or("");
        let key_passphrase = input
            .get("keyPassphrase")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let remove_password = input
            .get("removePassword")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let remove_key_passphrase = input
            .get("removeKeyPassphrase")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let (pw_field, password_not_persisted) = if remove_password {
            (None, false)
        } else {
            Self::encrypt_secret_with(password, existing.as_ref(), "enc", "plain", protect)
        };
        let (kp_field, key_passphrase_not_persisted) = if remove_key_passphrase {
            (None, false)
        } else {
            Self::encrypt_secret_with(
                key_passphrase,
                existing.as_ref(),
                "keyEnc",
                "keyPlain",
                protect,
            )
        };
        // Vault saves already verified `ensure_confirmed_move` under `vault_updates`
        // before mutating the vault and stripping/preserving legacy disk fields.
        if vault_flags.is_none() {
            let new_password_failed = !password.is_empty() && password_not_persisted;
            ensure_confirmed_move(
                existing.as_ref(),
                &input,
                remove_password || (!password.is_empty() && !new_password_failed),
                confirmed,
                new_password_failed,
            )?;
        }

        let mut record = site_record(&input, &id, parent_id, existing.as_ref())?;
        if let Some((field, value)) = pw_field {
            record.insert(field, value);
        }
        if let Some((field, value)) = kp_field {
            record.insert(field, value);
        }
        if let Some((has_password, has_key_passphrase)) = vault_flags {
            record.insert("hasPassword".into(), Value::Bool(has_password));
            record.insert("hasKeyPassphrase".into(), Value::Bool(has_key_passphrase));
        }

        match idx {
            Some(i) => sites[i] = record,
            None => sites.push(record),
        }
        self.write_json_with_previous(&path, &sites, previous)
            .await?;
        Ok(SaveSiteOutcome {
            id,
            secret_not_persisted: password_not_persisted || key_passphrase_not_persisted,
        })
    }

    pub async fn delete_site(&self, id: &str) -> Result<()> {
        self.ensure_storage_split().await?;
        for path in [self.sites_file(), self.local_paths_file()] {
            let lock = self.lock_for(&path).await;
            let _guard = lock.lock().await;
            let (sites, previous): (Vec<JsonMap>, _) = self
                .read_json_for_write_with_previous(&path, Vec::new())
                .await?;
            let Some(entry) = sites
                .iter()
                .find(|s| s.get("id").and_then(Value::as_str) == Some(id))
            else {
                continue;
            };
            if entry.get("kind").and_then(Value::as_str) == Some("folder") {
                anyhow::bail!(CommandError::new(
                    ErrorCode::InvalidInput,
                    "Use the folder delete command to remove a folder",
                ));
            }
            let sites: Vec<JsonMap> = sites
                .into_iter()
                .filter(|s| s.get("id").and_then(|v| v.as_str()) != Some(id))
                .collect();
            return self.write_json_with_previous(&path, &sites, previous).await;
        }
        Ok(())
    }

    pub async fn save_folder(&self, input: JsonMap) -> Result<String> {
        let name = input
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        validate_name(name, "Folder name is required", "Folder name is too long")?;
        let has_parent_field = input.contains_key("parentId");
        let parsed_parent_id = if has_parent_field {
            parse_parent_id(input.get("parentId"))?
        } else {
            None
        };

        self.ensure_storage_split().await?;
        let is_local_paths =
            input.get("managerScope").and_then(Value::as_str) == Some("localPaths");
        let path = if is_local_paths {
            self.local_paths_file()
        } else {
            self.sites_file()
        };
        let lock = self.lock_for(&path).await;
        let _guard = lock.lock().await;

        let (mut entries, previous): (Vec<JsonMap>, _) = self
            .read_json_for_write_with_previous(&path, Vec::new())
            .await?;
        let explicit_id = input
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        let id = explicit_id
            .map(|s| s.to_string())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let idx = entries
            .iter()
            .position(|e| e.get("id").and_then(|v| v.as_str()) == Some(id.as_str()));
        if idx.is_none() && explicit_id.is_some() {
            let other_path = if is_local_paths {
                self.sites_file()
            } else {
                self.local_paths_file()
            };
            let other: Vec<JsonMap> = self.read_json(&other_path, Vec::new()).await;
            if other
                .iter()
                .any(|entry| entry.get("id").and_then(Value::as_str) == Some(id.as_str()))
            {
                anyhow::bail!(CommandError::new(
                    ErrorCode::InvalidInput,
                    "Cannot reuse an ID from another bookmark scope",
                ));
            }
        }
        if let Some(i) = idx
            && entries[i].get("kind").and_then(Value::as_str) != Some("folder")
        {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "Cannot replace a site with a folder",
            ));
        }

        // Preserve existing parentId when updating a folder without specifying parentId.
        let parent_id = if has_parent_field {
            parsed_parent_id
        } else {
            idx.and_then(|i| entry_parent_id(&entries[i]).map(str::to_owned))
        };
        validate_parent(&entries, &id, Some("folder"), parent_id.as_deref())?;
        validate_unique_folder_name(&entries, &id, parent_id.as_deref(), name)?;

        let record = folder_record(&input, &id, parent_id);
        match idx {
            Some(i) => entries[i] = record,
            None => entries.push(record),
        }
        self.write_json_with_previous(&path, &entries, previous)
            .await?;
        Ok(id)
    }

    pub async fn delete_folder(&self, id: &str) -> Result<()> {
        self.ensure_storage_split().await?;
        for path in [self.sites_file(), self.local_paths_file()] {
            let lock = self.lock_for(&path).await;
            let _guard = lock.lock().await;
            let (mut entries, previous): (Vec<JsonMap>, _) = self
                .read_json_for_write_with_previous(&path, Vec::new())
                .await?;
            let Some(entry) = entries
                .iter()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(id))
            else {
                continue;
            };
            if entry.get("kind").and_then(Value::as_str) != Some("folder") {
                anyhow::bail!(CommandError::new(
                    ErrorCode::InvalidInput,
                    "Use the site delete command to remove a site",
                ));
            }
            let grandparent_id = entry_parent_id(entry).map(str::to_owned);
            let grandparent_value = grandparent_id
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null);
            let mut taken_names: std::collections::HashSet<String> = entries
                .iter()
                .filter(|e| {
                    entry_kind(e) == Some("folder")
                        && entry_id(e) != Some(id)
                        && entry_parent_id(e) == grandparent_id.as_deref()
                })
                .filter_map(|e| e.get("name").and_then(Value::as_str))
                .map(normalize_folder_name)
                .collect();

            for e in entries.iter_mut() {
                if entry_parent_id(e) != Some(id) {
                    continue;
                }
                e.insert("parentId".into(), grandparent_value.clone());
                if entry_kind(e) == Some("folder") {
                    let base = e
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_owned();
                    let norm = base.to_lowercase();
                    if taken_names.contains(&norm) {
                        let resolved = unique_promoted_folder_name(&base, &taken_names);
                        taken_names.insert(resolved.to_lowercase());
                        e.insert("name".into(), Value::String(resolved));
                    } else {
                        taken_names.insert(norm);
                    }
                }
            }
            entries.retain(|e| e.get("id").and_then(|v| v.as_str()) != Some(id));
            return self
                .write_json_with_previous(&path, &entries, previous)
                .await;
        }
        Ok(())
    }

    pub async fn apply_layout(
        &self,
        layout: Vec<SiteLayoutEntry>,
        manager_scope: Option<&str>,
    ) -> Result<()> {
        self.ensure_storage_split().await?;
        let candidate_paths: Vec<PathBuf> = match manager_scope {
            Some("bookmarks") => vec![self.sites_file()],
            Some("localPaths") => vec![self.local_paths_file()],
            Some(other) => {
                anyhow::bail!(CommandError::new(
                    ErrorCode::InvalidInput,
                    format!("Unsupported manager scope: {other}"),
                ));
            }
            None => vec![self.sites_file(), self.local_paths_file()],
        };
        let ids: std::collections::HashSet<&str> = layout.iter().map(|e| e.id.as_str()).collect();
        let mut last_error: Option<anyhow::Error> = None;
        for path in candidate_paths {
            let lock = self.lock_for(&path).await;
            let _guard = lock.lock().await;
            let (current, previous): (Vec<JsonMap>, _) = self
                .read_json_for_write_with_previous(&path, Vec::new())
                .await?;
            if manager_scope.is_none() {
                let covers_current = current.len() == layout.len()
                    && current.iter().all(|e| {
                        e.get("id")
                            .and_then(Value::as_str)
                            .is_some_and(|id| ids.contains(id))
                    });
                if !covers_current {
                    last_error = Some(anyhow::Error::new(CommandError::new(
                        ErrorCode::InvalidInput,
                        "Layout must include every saved entry exactly once",
                    )));
                    continue;
                }
            }
            return self
                .apply_layout_locked(&path, current, previous, &layout)
                .await;
        }
        Err(last_error.unwrap_or_else(|| {
            anyhow::Error::new(CommandError::new(
                ErrorCode::InvalidInput,
                "Layout must include every saved entry exactly once",
            ))
        }))
    }

    async fn apply_layout_locked(
        &self,
        path: &std::path::Path,
        current: Vec<JsonMap>,
        previous: crate::store::storage::ReadPrevious,
        layout: &[SiteLayoutEntry],
    ) -> Result<()> {
        let mut by_id: HashMap<String, JsonMap> = current
            .into_iter()
            .filter_map(|e| {
                let id = e.get("id").and_then(Value::as_str).map(str::to_string);
                id.map(|id| (id, e))
            })
            .collect();

        if layout.len() != by_id.len() {
            anyhow::bail!(CommandError::new(
                ErrorCode::InvalidInput,
                "Layout must include every saved entry exactly once",
            ));
        }
        let mut seen = std::collections::HashSet::with_capacity(layout.len());
        for item in layout {
            if !seen.insert(item.id.as_str()) {
                anyhow::bail!(CommandError::new(
                    ErrorCode::InvalidInput,
                    format!("Duplicate entry id in layout: {}", item.id),
                ));
            }
            if !by_id.contains_key(&item.id) {
                anyhow::bail!(CommandError::new(
                    ErrorCode::InvalidInput,
                    format!("Unknown entry id in layout: {}", item.id),
                ));
            }
        }

        validate_layout_hierarchy(&by_id, layout)?;

        let mut reordered = Vec::with_capacity(layout.len());
        for item in layout {
            let mut record = by_id
                .remove(&item.id)
                .expect("every layout id was validated against by_id above");
            let parent_value = item
                .parent_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|s| Value::String(s.to_owned()))
                .unwrap_or(Value::Null);
            record.insert("parentId".into(), parent_value);
            reordered.push(record);
        }

        self.write_json_with_previous(path, &reordered, previous)
            .await
    }
}

fn unique_promoted_folder_name(base: &str, taken: &std::collections::HashSet<String>) -> String {
    let mut n = 2usize;
    loop {
        let suffix = format!(" ({n})");
        let max_base = MAX_SITE_STRING_LEN.saturating_sub(suffix.chars().count());
        let prefix: String = base.chars().take(max_base).collect();
        let candidate = format!("{}{suffix}", prefix.trim_end());
        if !taken.contains(&candidate.to_lowercase()) {
            return candidate;
        }
        n += 1;
    }
}

/// What `save_site` stores for `input` under `id`, before its secrets and
/// their flags. `existing` is the record it replaces.
pub(super) fn site_record(
    input: &JsonMap,
    id: &str,
    parent_id: Option<String>,
    existing: Option<&JsonMap>,
) -> Result<JsonMap> {
    let mut record = JsonMap::new();
    record.insert("id".into(), Value::String(id.to_owned()));
    if input.get("kind").and_then(Value::as_str) == Some("local") {
        record.insert("kind".into(), Value::String("local".into()));
        record.insert(
            "name".into(),
            input.get("name").cloned().unwrap_or(Value::Null),
        );
        record.insert(
            "localPath".into(),
            input.get("localPath").cloned().unwrap_or(Value::Null),
        );
        record.insert(
            "parentId".into(),
            parent_id.map(Value::String).unwrap_or(Value::Null),
        );
        for key in ["icon", "color"] {
            record.insert(key.into(), input.get(key).cloned().unwrap_or(Value::Null));
        }
        return Ok(record);
    }
    let mut server = ServerSettings::from_json(input)
        .map_err(|error| CommandError::new(ErrorCode::InvalidInput, format!("{error:#}")))?;
    if server.protocol != Protocol::Sftp {
        server.open_terminal_on_connect = false;
    }
    // A save that leaves the connection limit out keeps the stored one.
    if !input.contains_key("maxConnections") {
        server.max_connections =
            existing.and_then(|site| ServerSettings::from_json_or_unset(site).max_connections);
    }
    let named_limit = input.contains_key("maxConnections")
        || existing.is_some_and(|site| site.contains_key("maxConnections"));
    record.extend(server.to_json());
    if !named_limit {
        record.remove("maxConnections");
    }
    for key in ["name", "icon", "color"] {
        record.insert(key.into(), input.get(key).cloned().unwrap_or(Value::Null));
    }
    record.insert(
        "parentId".into(),
        parent_id.map(Value::String).unwrap_or(Value::Null),
    );
    Ok(record)
}

/// What `save_folder` stores for `input` under `id`.
pub(super) fn folder_record(input: &JsonMap, id: &str, parent_id: Option<String>) -> JsonMap {
    let mut record = JsonMap::new();
    record.insert("id".into(), Value::String(id.to_owned()));
    record.insert("kind".into(), Value::String("folder".into()));
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .map(|s| Value::String(s.trim().to_owned()))
        .unwrap_or(Value::Null);
    record.insert("name".into(), name);
    record.insert(
        "parentId".into(),
        parent_id.map(Value::String).unwrap_or(Value::Null),
    );
    if let Some(scope) = input.get("managerScope").and_then(Value::as_str)
        && matches!(scope, "bookmarks" | "localPaths")
    {
        record.insert("managerScope".into(), Value::String(scope.to_string()));
    }
    record
}
