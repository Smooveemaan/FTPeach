use super::*;

impl Store {
    pub(super) fn sites_file(&self) -> PathBuf {
        self.dir.join("sites.json")
    }

    /// Raw rollback snapshot: public listings intentionally strip secrets.
    pub(crate) async fn snapshot_sites_for_import(&self) -> Result<Vec<JsonMap>> {
        self.ensure_storage_split().await?;
        let mut snapshot = Vec::new();
        for path in [self.sites_file(), self.local_paths_file()] {
            let entries: Vec<JsonMap> = self.read_json_for_write(&path, Vec::new()).await?;
            self.ensure_writable(&path).await?;
            snapshot.extend(entries);
        }
        Ok(snapshot)
    }
    /// Local-path bookmarks and their folders. See `ensure_storage_split`.
    pub(super) fn local_paths_file(&self) -> PathBuf {
        self.dir.join("local-paths.json")
    }
    fn vault_migration_file(&self) -> PathBuf {
        self.dir.join("vault-migration.json")
    }

    /// One-time split of legacy `sites.json` into `sites.json` (bookmarks)
    /// and `local_paths_file()` (local paths). No-op once already split.
    pub(in crate::store) async fn ensure_storage_split(&self) -> Result<()> {
        use std::sync::atomic::Ordering;
        if self.storage_split_checked.load(Ordering::Acquire) {
            return Ok(());
        }
        let path = self.sites_file();
        let lock = self.lock_for(&path).await;
        let _guard = lock.lock().await;
        if self.storage_split_checked.load(Ordering::Acquire) {
            return Ok(());
        }
        let (sites, previous_sites): (Vec<JsonMap>, _) = self
            .read_json_for_write_with_previous(&path, Vec::new())
            .await?;
        if !sites.iter().any(is_local_scope_entry) {
            // Only cache the checked flag if the store itself is not read-only.
            if self.storage_issues.lock().unwrap().get(&path).is_none() {
                self.storage_split_checked.store(true, Ordering::Release);
            }
            return Ok(());
        }
        let (local, bookmarks): (Vec<JsonMap>, Vec<JsonMap>) =
            sites.into_iter().partition(is_local_scope_entry);

        let local_path = self.local_paths_file();
        let local_lock = self.lock_for(&local_path).await;
        let _local_guard = local_lock.lock().await;
        let (mut merged_local, previous_local): (Vec<JsonMap>, _) = self
            .read_json_for_write_with_previous(&local_path, Vec::new())
            .await?;
        let existing_ids: std::collections::HashSet<String> = merged_local
            .iter()
            .filter_map(|entry| entry.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        merged_local.extend(local.into_iter().filter(|entry| {
            !entry
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| existing_ids.contains(id))
        }));
        self.write_json_with_previous(&local_path, &merged_local, previous_local)
            .await?;
        self.write_json_with_previous(&path, &bookmarks, previous_sites)
            .await?;
        self.storage_split_checked.store(true, Ordering::Release);
        Ok(())
    }

    pub async fn has_undecryptable_secret(&self) -> bool {
        let sites: Vec<JsonMap> = self.read_json(&self.sites_file(), Vec::new()).await;
        sites.iter().any(|site| {
            Self::secret_undecryptable(site, "enc") || Self::secret_undecryptable(site, "keyEnc")
        })
    }

    /// The sites-domain half of `has_plaintext_secret` — see mod.rs, which
    /// also checks the global proxy password.
    pub(crate) async fn sites_have_plaintext_secret(&self) -> bool {
        let sites: Vec<JsonMap> = self.read_json(&self.sites_file(), Vec::new()).await;
        sites.iter().any(|site| {
            Self::secret_is_plaintext(site, "plain") || Self::secret_is_plaintext(site, "keyPlain")
        })
    }

    pub(crate) async fn migrate_plaintext_secrets_with<F>(&self, protect: F) -> Result<()>
    where
        F: Fn(&[u8]) -> Result<Vec<u8>> + Copy,
    {
        let path = self.sites_file();
        let lock = self.lock_for(&path).await;
        let _guard = lock.lock().await;
        let (mut sites, previous): (Vec<JsonMap>, _) = self
            .read_json_for_write_with_previous(&path, Vec::new())
            .await?;
        let mut changed = false;

        for site in &mut sites {
            changed |= Self::migrate_plaintext_field(site, "plain", "enc", protect);
            changed |= Self::migrate_plaintext_field(site, "keyPlain", "keyEnc", protect);
        }

        if changed {
            self.write_json_with_previous(&path, &sites, previous)
                .await?;
        }
        Ok(())
    }

    pub(super) async fn migrate_plaintext_secrets(&self) -> Result<()> {
        self.migrate_plaintext_secrets_with(Self::protect_secret)
            .await
    }

    // ---------- sites ----------

    /// A saved bookmark as stored, without its secrets, and whether it has a
    /// saved password in DPAPI, legacy plaintext or the vault.
    pub async fn saved_site_credentials(&self, id: &str) -> Option<(JsonMap, bool)> {
        let sites: Vec<JsonMap> = self.read_json(&self.sites_file(), Vec::new()).await;
        let mut site = sites
            .into_iter()
            .find(|site| site.get("id").and_then(Value::as_str) == Some(id))?;
        let has_password = has_saved_password(&site);
        for key in crate::store::SITE_SAVED {
            site.remove(key);
        }
        Some((site, has_password))
    }

    pub async fn list_sites(&self) -> Result<Vec<JsonMap>> {
        let mut sites: Vec<JsonMap> = self
            .read_json_for_write(&self.sites_file(), Vec::new())
            .await?;
        let needs_split = sites.iter().any(is_local_scope_entry);
        let needs_migration = sites
            .iter()
            .any(|site| site.contains_key("plain") || site.contains_key("keyPlain"));
        if needs_split {
            self.ensure_storage_split().await?;
        }
        if needs_migration {
            self.migrate_plaintext_secrets().await?;
        }
        if needs_split || needs_migration {
            sites = self
                .read_json_for_write(&self.sites_file(), Vec::new())
                .await?;
        }
        sites.extend(
            self.read_json_for_write::<Vec<JsonMap>>(&self.local_paths_file(), Vec::new())
                .await?,
        );
        Ok(sites
            .into_iter()
            .map(|site| {
                if site.get("kind").and_then(|v| v.as_str()) == Some("folder") {
                    let mut out = JsonMap::new();
                    let get = |k: &str| site.get(k).cloned().unwrap_or(Value::Null);
                    out.insert("id".into(), get("id"));
                    out.insert("kind".into(), Value::String("folder".into()));
                    out.insert("name".into(), get("name"));
                    out.insert("parentId".into(), get("parentId"));
                    out.insert("managerScope".into(), get("managerScope"));
                    return out;
                }
                if site.get("kind").and_then(Value::as_str) == Some("local") {
                    let mut out = JsonMap::new();
                    let get = |key: &str| site.get(key).cloned().unwrap_or(Value::Null);
                    out.insert("id".into(), get("id"));
                    out.insert("kind".into(), Value::String("local".into()));
                    out.insert("name".into(), get("name"));
                    out.insert("localPath".into(), get("localPath"));
                    out.insert("parentId".into(), get("parentId"));
                    out.insert("icon".into(), get("icon"));
                    out.insert("color".into(), get("color"));
                    return out;
                }
                let mut out = ServerSettings::from_json_or_unset(&site).to_json();
                let get = |k: &str| site.get(k).cloned().unwrap_or(Value::Null);
                out.insert("id".into(), get("id"));
                out.insert("kind".into(), Value::String("site".into()));
                for key in ["parentId", "name", "icon", "color"] {
                    out.insert(key.into(), get(key));
                }
                out.insert("hasPassword".into(), Value::Bool(has_saved_password(&site)));
                out.insert(
                    "hasKeyPassphrase".into(),
                    Value::Bool(has_saved_key_passphrase(&site)),
                );
                out
            })
            .collect())
    }

    /// Re-split a raw import/rollback snapshot into the two manager files.
    pub(crate) async fn replace_sites_for_import(&self, sites: &[JsonMap]) -> Result<()> {
        let (local, bookmarks): (Vec<JsonMap>, Vec<JsonMap>) =
            sites.iter().cloned().partition(is_local_scope_entry);

        let path = self.sites_file();
        let lock = self.lock_for(&path).await;
        let _guard = lock.lock().await;
        let local_path = self.local_paths_file();
        let local_lock = self.lock_for(&local_path).await;
        let _local_guard = local_lock.lock().await;
        self.ensure_writable(&path).await?;
        self.ensure_writable(&local_path).await?;
        self.write_json(&path, &bookmarks).await?;
        self.write_json(&local_path, &local).await
    }

    /// The server a saved site names and the credentials saved for it, from
    /// DPAPI or, under enhanced protection, the vault. Reading it first
    /// protects any plaintext secret left in `sites.json`, which rewrites
    /// the file. A secret the sign-in needs and DPAPI cannot open refuses
    /// the read: sent as an empty one, the server would call it wrong.
    pub async fn saved_server(
        &self,
        id: &str,
        vault: &Vault,
    ) -> Result<(ServerSettings, Credentials)> {
        self.migrate_plaintext_secrets().await?;
        let sites: Vec<JsonMap> = self.read_json(&self.sites_file(), Vec::new()).await;
        let site = sites
            .iter()
            .find(|site| {
                site.get("kind").and_then(Value::as_str) != Some("folder")
                    && site.get("id").and_then(Value::as_str) == Some(id)
            })
            .context("saved site not found")?;
        let server = ServerSettings::from_json(site)
            .map_err(|error| anyhow::anyhow!(invalid_connection_settings(&error)))?;
        if !vault.is_configured() {
            let by_key = server.protocol == Protocol::Sftp && server.use_key_auth;
            if Self::secret_undecryptable(site, if by_key { "keyEnc" } else { "enc" }) {
                anyhow::bail!(CommandError::new(
                    ErrorCode::SavedSecretUnreadable,
                    "The saved password could not be read",
                ));
            }
            let credentials = Credentials {
                password: Self::decrypt_secret(site, "enc", "plain").as_str().into(),
                key_passphrase: Some(
                    Self::decrypt_secret(site, "keyEnc", "keyPlain")
                        .as_str()
                        .into(),
                ),
            };
            return Ok((server, credentials));
        }
        let by_key = server.protocol == Protocol::Sftp && server.use_key_auth;
        let mut secrets = Vec::new();
        for (field, legacy_field, needed) in [
            ("password", "enc", !by_key),
            ("keyPassphrase", "keyEnc", by_key),
        ] {
            let secret = match vault.get_secret(id, field).await? {
                Some(bytes) => {
                    String::from_utf8(bytes.to_vec()).context("vault secret is not UTF-8")?
                }
                None => {
                    if needed && Self::secret_undecryptable(site, legacy_field) {
                        anyhow::bail!(CommandError::new(
                            ErrorCode::SavedSecretUnreadable,
                            "The saved password could not be read",
                        ));
                    }
                    String::new()
                }
            };
            secrets.push(SensitiveString::from(secret));
        }
        let key_passphrase = secrets.pop();
        let credentials = Credentials {
            password: secrets.pop().unwrap_or_default(),
            key_passphrase,
        };
        Ok((server, credentials))
    }

    /// Returns one DPAPI-protected saved secret for the connection editor.
    /// Stronghold secrets never pass through this path.
    pub async fn reveal_dpapi_secret(&self, id: &str, field: &str) -> Result<Option<String>> {
        let (encrypted_field, plaintext_field) = match field {
            "password" => ("enc", "plain"),
            "keyPassphrase" => ("keyEnc", "keyPlain"),
            _ => anyhow::bail!("unsupported secret field"),
        };
        self.migrate_plaintext_secrets().await?;
        let sites: Vec<JsonMap> = self.read_json(&self.sites_file(), Vec::new()).await;
        let site = sites
            .iter()
            .find(|site| site.get("id").and_then(Value::as_str) == Some(id))
            .context("saved site not found")?;
        if !Self::has_saved_secret(site, encrypted_field, plaintext_field) {
            return Ok(None);
        }
        let secret = Self::decrypt_secret(site, encrypted_field, plaintext_field);
        if secret.is_empty() {
            anyhow::bail!("saved secret could not be decrypted");
        }
        Ok(Some(secret.to_string()))
    }

    /// `confirmed` is the password move the user approved for this save, as
    /// in [`Store::save_site_with_protector`].
    pub async fn save_site_with_vault(
        &self,
        input: JsonMap,
        confirmed: Option<&SecretTransfer>,
        vault: &Vault,
    ) -> Result<SaveSiteOutcome> {
        if input.get("kind").and_then(Value::as_str) == Some("local") {
            return self.save_site(input).await;
        }
        let store = self.clone();
        let vault = vault.clone();
        let confirmed = confirmed.cloned();
        tokio::spawn(async move {
            let _transaction = store.vault_updates.lock().await;
            store
                .save_site_with_vault_inner(input, confirmed.as_ref(), &vault)
                .await
        })
        .await
        .context("site save task failed")?
    }

    async fn save_site_with_vault_inner(
        &self,
        mut input: JsonMap,
        confirmed: Option<&SecretTransfer>,
        vault: &Vault,
    ) -> Result<SaveSiteOutcome> {
        if !vault.is_configured() {
            return self
                .save_site_with_protector(input, confirmed, Self::protect_secret)
                .await;
        }
        // A new bookmark with no secret, such as a duplicate, leaves the vault
        // alone; anything else may read or change what the vault holds.
        let is_new = input
            .get("id")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty);
        let has_secret = ["password", "keyPassphrase"].iter().any(|field| {
            input
                .get(*field)
                .and_then(Value::as_str)
                .is_some_and(|v| !v.is_empty())
        });
        let vault_untouched = is_new && !has_secret;
        if !vault_untouched && !vault.is_unlocked().await {
            return Err(crate::ipc::vault_locked());
        }

        let id = input
            .get("id")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        input.insert("id".into(), Value::String(id.clone()));

        validate_site_input(&input)?;
        let sites_path = self.sites_file();
        self.ensure_storage_split().await?;
        let sites: Vec<JsonMap> = self.read_json_for_write(&sites_path, Vec::new()).await?;
        self.ensure_writable(&sites_path).await?;
        let existing = sites
            .iter()
            .find(|site| site.get("id").and_then(Value::as_str) == Some(&id));
        // Every bookmark save waits for `vault_updates`, so the bookmark read
        // here is the one the save replaces. The move is checked before the
        // vault changes; a vault write that fails fails the save.
        ensure_confirmed_move(
            existing,
            &input,
            crate::security::credential_scope::replaces_site_password(&input),
            confirmed,
            false,
        )?;
        let (old_password, old_key) = if vault_untouched {
            (None, None)
        } else {
            (
                vault.get_secret(&id, "password").await?,
                vault.get_secret(&id, "keyPassphrase").await?,
            )
        };
        // Only secrets actually present in the vault set `hasPassword` /
        // `hasKeyPassphrase`; an unreadable legacy DPAPI blob stays untouched
        // until the user replaces or removes it.
        let mut has_password = old_password.is_some();
        let mut has_key_passphrase = old_key.is_some();
        let mut strip_legacy_password = old_password.is_some();
        let mut strip_legacy_key = old_key.is_some();

        let password = input
            .get("password")
            .and_then(Value::as_str)
            .unwrap_or("")
            .as_bytes();
        let key_passphrase = input
            .get("keyPassphrase")
            .and_then(Value::as_str)
            .unwrap_or("")
            .as_bytes();
        let remove_password = input
            .get("removePassword")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let remove_key = input
            .get("removeKeyPassphrase")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let mut updates = Vec::new();
        if remove_password {
            updates.push(SecretUpdate::Delete {
                site_id: &id,
                field: "password",
            });
            has_password = false;
            strip_legacy_password = true;
        } else if !password.is_empty() {
            updates.push(SecretUpdate::Set {
                site_id: &id,
                field: "password",
                value: password,
            });
            has_password = true;
            strip_legacy_password = true;
        }
        if remove_key {
            updates.push(SecretUpdate::Delete {
                site_id: &id,
                field: "keyPassphrase",
            });
            has_key_passphrase = false;
            strip_legacy_key = true;
        } else if !key_passphrase.is_empty() {
            updates.push(SecretUpdate::Set {
                site_id: &id,
                field: "keyPassphrase",
                value: key_passphrase,
            });
            has_key_passphrase = true;
            strip_legacy_key = true;
        }
        let vault_changed = !vault_untouched && !updates.is_empty();
        if vault_changed {
            vault.apply_secret_updates(&updates).await?;
        }

        input.insert("password".into(), Value::String(String::new()));
        input.insert("keyPassphrase".into(), Value::String(String::new()));
        input.insert("removePassword".into(), Value::Bool(strip_legacy_password));
        input.insert("removeKeyPassphrase".into(), Value::Bool(strip_legacy_key));
        match self
            .save_site_with_vault_flags(input, (has_password, has_key_passphrase))
            .await
        {
            Ok(saved) => Ok(saved),
            Err(error) if !vault_changed => Err(error),
            Err(error) => {
                restore_secrets(vault, &id, old_password.as_deref(), old_key.as_deref())
                    .await
                    .with_context(|| {
                        format!("Site save failed ({error:#}); vault rollback also failed")
                    })?;
                Err(error)
            }
        }
    }

    pub async fn migrate_secrets_to_vault(&self, vault: &Vault) -> Result<usize> {
        if !vault.is_configured() || !vault.is_unlocked().await {
            return Err(crate::ipc::vault_locked());
        }
        let _transaction = self.vault_updates.lock().await;
        let proxy_legacy_remains = self.migrate_proxy_password_to_vault(vault).await?;
        let migration: JsonMap = self
            .read_json(&self.vault_migration_file(), JsonMap::new())
            .await;
        if migration.get("status").and_then(Value::as_str) == Some("complete") {
            return Ok(0);
        }
        self.migrate_plaintext_secrets().await?;
        if self.sites_have_plaintext_secret().await {
            anyhow::bail!("plaintext secrets could not be protected before vault migration");
        }
        let path = self.sites_file();
        let lock = self.lock_for(&path).await;
        let _guard = lock.lock().await;
        let mut sites: Vec<JsonMap> = self.read_json_for_write(&path, Vec::new()).await?;
        let mut migrated = 0usize;

        let has_legacy = sites.iter().any(|site| {
            Self::has_saved_secret(site, "enc", "plain")
                || Self::has_saved_secret(site, "keyEnc", "keyPlain")
        });
        let backup = self.dir.join("sites.pre-stronghold.bak");
        if has_legacy && !backup.exists() && path.exists() {
            tokio::fs::copy(&path, &backup)
                .await
                .context("backing up sites before vault migration")?;
        }
        if has_legacy {
            self.write_json(
                &self.vault_migration_file(),
                &json!({ "version": 1, "status": "inProgress" }),
            )
            .await?;
        }

        struct PendingMigration {
            site_idx: usize,
            id: String,
            password: zeroize::Zeroizing<String>,
            key_passphrase: zeroize::Zeroizing<String>,
        }
        let mut pending = Vec::new();
        for (site_idx, site) in sites.iter().enumerate() {
            let Some(id) = site.get("id").and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            if site.get("kind").and_then(Value::as_str) == Some("folder") {
                continue;
            }
            let password = Self::decrypt_secret(site, "enc", "plain");
            let key_passphrase = Self::decrypt_secret(site, "keyEnc", "keyPlain");
            if password.is_empty() && key_passphrase.is_empty() {
                continue;
            }
            pending.push(PendingMigration {
                site_idx,
                id,
                password,
                key_passphrase,
            });
        }
        if !pending.is_empty() {
            let mut updates = Vec::with_capacity(pending.len() * 2);
            for item in &pending {
                if !item.password.is_empty() {
                    updates.push(SecretUpdate::Set {
                        site_id: &item.id,
                        field: "password",
                        value: item.password.as_bytes(),
                    });
                }
                if !item.key_passphrase.is_empty() {
                    updates.push(SecretUpdate::Set {
                        site_id: &item.id,
                        field: "keyPassphrase",
                        value: item.key_passphrase.as_bytes(),
                    });
                }
            }
            vault.apply_secret_updates(&updates).await?;
            for item in &pending {
                let site = &mut sites[item.site_idx];
                if !item.password.is_empty() {
                    site.insert("hasPassword".into(), Value::Bool(true));
                    site.remove("enc");
                    site.remove("plain");
                }
                if !item.key_passphrase.is_empty() {
                    site.insert("hasKeyPassphrase".into(), Value::Bool(true));
                    site.remove("keyEnc");
                    site.remove("keyPlain");
                }
                migrated += 1;
            }
        }
        if migrated > 0 {
            self.write_json(&path, &sites)
                .await
                .context("committing Stronghold migration")?;
        }
        let site_legacy_remains = sites.iter().any(|site| {
            Self::has_saved_secret(site, "enc", "plain")
                || Self::has_saved_secret(site, "keyEnc", "keyPlain")
        });
        let fully_migrated = !proxy_legacy_remains && !site_legacy_remains;
        if fully_migrated {
            self.write_json(
                &self.vault_migration_file(),
                &json!({ "version": 1, "status": "complete" }),
            )
            .await?;
        }
        // The DPAPI copies now live only in backups; nothing needs them.
        drop(_guard);
        if fully_migrated {
            self.scrub_secret_backups().await;
        }
        Ok(migrated)
    }

    /// Resets the vault and clears stored vault flags under `vault_updates`
    /// so a concurrent site or proxy save cannot race with the reset.
    pub async fn reset_vault(&self, vault: &Vault) -> Result<()> {
        let _transaction = self.vault_updates.lock().await;
        vault.reset().await?;
        self.clear_vault_secret_flags().await?;
        Ok(())
    }

    /// Copies every Stronghold secret to DPAPI and commits sites.json once.
    /// The caller removes Stronghold only after this succeeds, so a failed
    /// migration always leaves the original vault intact.
    pub async fn migrate_secrets_from_vault(&self, vault: &Vault) -> Result<usize> {
        if !vault.is_configured() || !vault.is_unlocked().await {
            return Err(crate::ipc::vault_locked());
        }
        self.migrate_proxy_password_from_vault(vault).await?;
        let path = self.sites_file();
        let lock = self.lock_for(&path).await;
        let _guard = lock.lock().await;
        let mut sites: Vec<JsonMap> = self.read_json_for_write(&path, Vec::new()).await?;
        let mut migrated = 0usize;
        for site in &mut sites {
            if site.get("kind").and_then(Value::as_str) == Some("folder") {
                continue;
            }
            let Some(id) = site.get("id").and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            let mut changed = false;
            for (vault_field, disk_field, flag) in [
                ("password", "enc", "hasPassword"),
                ("keyPassphrase", "keyEnc", "hasKeyPassphrase"),
            ] {
                match vault.get_secret(&id, vault_field).await? {
                    Some(mut secret) => {
                        let protected = Self::protect_secret(&secret)?;
                        secret.zeroize();
                        site.insert(
                            disk_field.into(),
                            Value::String(
                                base64::engine::general_purpose::STANDARD.encode(protected),
                            ),
                        );
                        site.remove(flag);
                        changed = true;
                    }
                    _ => {
                        site.remove(flag);
                    }
                }
            }
            if changed {
                migrated += 1;
            }
        }
        self.write_json(&path, &sites).await?;
        Ok(migrated)
    }

    pub async fn clear_vault_secret_flags(&self) -> Result<()> {
        self.clear_proxy_password_flag().await?;
        let path = self.sites_file();
        let lock = self.lock_for(&path).await;
        let _guard = lock.lock().await;
        let mut sites: Vec<JsonMap> = self.read_json_for_write(&path, Vec::new()).await?;
        let mut changed = false;
        for site in &mut sites {
            changed |= site.remove("hasPassword").is_some();
            changed |= site.remove("hasKeyPassphrase").is_some();
        }
        if changed {
            self.write_json(&path, &sites).await?;
        }
        // The backup goes too: left alone, it would be read back as the marker.
        let marker = self.vault_migration_file();
        for file in [marker.with_extension("last-good.bak"), marker] {
            match tokio::fs::remove_file(file).await {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error).context("removing vault migration marker"),
            }
        }
        Ok(())
    }
    /// Moves every secret out of the unlocked vault into DPAPI and removes
    /// the vault, serialized with the other vault updates. Until the vault
    /// is gone a failure puts sites and settings back as they were, so
    /// protection is never left half-disabled with secrets copied out.
    pub async fn downgrade_to_system_protection(&self, vault: &Vault) -> Result<()> {
        let store = self.clone();
        let vault = vault.clone();
        tokio::spawn(async move {
            let _transaction = store.vault_updates.lock().await;
            if !vault.is_configured() || !vault.is_unlocked().await {
                return Err(crate::ipc::vault_locked());
            }
            let settings = store.get_settings().await;
            let sites = store.snapshot_sites_for_import().await?;
            let copied = match store.migrate_secrets_from_vault(&vault).await {
                Ok(_) => vault.remove_unlocked().await,
                Err(error) => Err(error),
            };
            if let Err(error) = copied {
                if !vault.is_configured() {
                    // Part of the vault is already gone; the copies just made
                    // are now the only ones, so finish the switch instead.
                    vault
                        .reset()
                        .await
                        .with_context(|| format!("removing the vault failed: {error:#}"))?;
                    return store.clear_vault_secret_flags().await;
                }
                let restored = store.replace_settings_for_import(&settings).await;
                let restored = restored.and(store.replace_sites_for_import(&sites).await);
                return match restored {
                    Ok(()) => Err(error),
                    Err(restore) => Err(error.context(format!(
                        "restoring the previous sites and settings also failed: {restore:#}"
                    ))),
                };
            }
            store.clear_vault_secret_flags().await?;
            store.scrub_secret_backups().await;
            Ok(())
        })
        .await
        .context("vault downgrade task failed")?
    }

    pub async fn delete_site_with_vault(&self, id: String, vault: &Vault) -> Result<()> {
        self.ensure_storage_split().await?;
        let sites: Vec<JsonMap> = self
            .read_json_for_write(&self.sites_file(), Vec::new())
            .await?;
        let in_sites = sites
            .iter()
            .any(|s| s.get("id").and_then(Value::as_str) == Some(&id));
        if !in_sites {
            let local: Vec<JsonMap> = self
                .read_json_for_write(&self.local_paths_file(), Vec::new())
                .await?;
            if local
                .iter()
                .any(|s| s.get("id").and_then(Value::as_str) == Some(&id))
            {
                return self.delete_site(&id).await;
            }
            return Ok(());
        }
        let store = self.clone();
        let vault = vault.clone();
        tokio::spawn(async move {
            let _transaction = store.vault_updates.lock().await;
            if !vault.is_configured() {
                return store.delete_site(&id).await;
            }
            let sites_path = store.sites_file();
            let sites: Vec<JsonMap> = store.read_json_for_write(&sites_path, Vec::new()).await?;
            let Some(target) = sites
                .iter()
                .find(|site| site.get("id").and_then(Value::as_str) == Some(&id))
            else {
                return Ok(());
            };
            if target.get("kind").and_then(Value::as_str) == Some("folder") {
                anyhow::bail!(CommandError::new(
                    ErrorCode::InvalidInput,
                    "Cannot delete a folder with delete_site",
                ));
            }
            if !vault.is_unlocked().await
                && !has_saved_password(target)
                && !has_saved_key_passphrase(target)
            {
                return store.delete_site(&id).await;
            }
            store.ensure_writable(&sites_path).await?;
            let old_password = vault.get_secret(&id, "password").await?;
            let old_key = vault.get_secret(&id, "keyPassphrase").await?;
            vault
                .apply_secret_updates(&[
                    SecretUpdate::Delete {
                        site_id: &id,
                        field: "password",
                    },
                    SecretUpdate::Delete {
                        site_id: &id,
                        field: "keyPassphrase",
                    },
                ])
                .await?;
            if let Err(error) = store.delete_site(&id).await {
                restore_secrets(&vault, &id, old_password.as_deref(), old_key.as_deref())
                    .await
                    .with_context(|| {
                        format!("Site deletion failed ({error:#}); vault rollback also failed")
                    })?;
                return Err(error);
            }
            Ok(())
        })
        .await
        .context("site deletion task failed")?
    }
}

async fn restore_secrets(
    vault: &Vault,
    id: &str,
    password: Option<&Vec<u8>>,
    key: Option<&Vec<u8>>,
) -> Result<()> {
    let updates =
        [("password", password), ("keyPassphrase", key)].map(|(field, value)| match value {
            Some(value) => SecretUpdate::Set {
                site_id: id,
                field,
                value,
            },
            None => SecretUpdate::Delete { site_id: id, field },
        });
    vault.apply_secret_updates(&updates).await
}
