use super::JsonMap;

pub(crate) const COLOR_SCHEMES: &[&str] = &[
    "peach",
    "graphite",
    "ocean",
    "forest",
    "emerald",
    "dracula",
    "catppuccin",
    "nord",
    "storm",
    "solarized",
    "black",
    "gray",
    "sand",
    "rose",
    "leaves",
    "midnight",
    "plum",
    "amber",
    "linen",
    "ruby",
];

pub(crate) fn validate_settings(patch: &JsonMap, allow_secrets: bool) -> Result<(), String> {
    let schema: JsonMap =
        serde_json::from_str(include_str!("../../../src/shared/settingsDefaults.json"))
            .expect("settings import schema must be valid");
    for (key, value) in patch {
        if allow_secrets && matches!(key.as_str(), "proxyPassword" | "removeProxyPassword") {
            if (key == "proxyPassword" && value.as_str().is_some_and(|s| s.len() <= 4096))
                || (key == "removeProxyPassword" && value.is_boolean())
            {
                continue;
            }
            return Err(format!("settings.{key}: invalid secret field"));
        }
        if super::proxy_secret_fields().any(|field| field == key) {
            return Err(format!("settings.{key}: secret fields cannot be imported"));
        }
        let Some(expected) = schema.get(key) else {
            return Err(format!("settings.{key}: unknown field"));
        };
        let same_type = if key == "extendedLoggingUntil" {
            value.is_null() || value.as_i64().is_some_and(|n| n >= 0)
        } else {
            matches!(
                (expected, value),
                (serde_json::Value::String(_), serde_json::Value::String(_))
                    | (serde_json::Value::Bool(_), serde_json::Value::Bool(_))
                    | (serde_json::Value::Number(_), serde_json::Value::Number(_))
                    | (serde_json::Value::Object(_), serde_json::Value::Object(_))
                    | (serde_json::Value::Array(_), serde_json::Value::Array(_))
                    | (
                        serde_json::Value::Null,
                        serde_json::Value::Null | serde_json::Value::Object(_)
                    )
            )
        };
        if !same_type {
            return Err(format!("settings.{key}: invalid type"));
        }
        if value.as_str().is_some_and(|text| text.len() > 4096) {
            return Err(format!("settings.{key}: text exceeds 4096 bytes"));
        }
    }
    if patch.get("recentSiteIds").is_some_and(|value| {
        !value.as_array().is_some_and(|ids| {
            ids.iter().all(|id| {
                id.as_str()
                    .is_some_and(|s| !s.is_empty() && s.len() <= 4096)
            })
        })
    }) {
        return Err("settings.recentSiteIds: invalid site identifiers".into());
    }
    if patch.get("supportPromptDays").is_some_and(|value| {
        !value.as_array().is_some_and(|days| {
            days.len() <= 7
                && days
                    .iter()
                    .all(|day| day.as_str().is_some_and(is_iso_calendar_day))
        })
    }) {
        return Err("settings.supportPromptDays: invalid calendar days".into());
    }
    let bounded = [
        ("interfaceScale", 50, 300),
        ("fileListScale", 80, 160),
        ("terminalFontSize", 9, 24),
        ("concurrency", 0, 128),
        ("connectTimeout", 0, 86_400_000),
        ("proxyPort", 1, 65_535),
        (crate::security::security_policy::AUTO_LOCK, 0, 10_080),
        ("transferSpeedLimitKBps", 0, 1_000_000_000),
        ("transferQueueHeight", 0, 100_000),
        ("logPanelHeight", 0, 100_000),
    ];
    for (key, min, max) in bounded {
        if let Some(value) = patch.get(key)
            && !value.as_i64().is_some_and(|n| (min..=max).contains(&n))
        {
            return Err(format!("settings.{key}: value is out of range"));
        }
    }
    for key in ["splitRatio", "transferLogSplitRatio", "terminalSplitRatio"] {
        if patch
            .get(key)
            .is_some_and(|value| !value.as_f64().is_some_and(|n| (0.0..=1.0).contains(&n)))
        {
            return Err(format!("settings.{key}: invalid ratio"));
        }
    }
    fn columns(value: &serde_json::Value) -> bool {
        value.as_array().is_some_and(|values| {
            values.len() <= 32
                && values
                    .iter()
                    .all(|v| v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 128))
        })
    }
    fn widths(value: &serde_json::Value) -> bool {
        value.as_object().is_some_and(|values| {
            values.len() <= 64
                && values.iter().all(|(key, value)| {
                    key.len() <= 128
                        && value
                            .as_f64()
                            .is_some_and(|n| (0.0..=100_000.0).contains(&n))
                })
        })
    }
    for (key, validator) in [
        ("localColumns", columns as fn(&serde_json::Value) -> bool),
        ("remoteColumns", columns),
        ("localColumnWidths", widths),
        ("remoteColumnWidths", widths),
    ] {
        if let Some(value) = patch.get(key)
            && !value.as_object().is_some_and(|panes| {
                panes
                    .iter()
                    .all(|(pane, value)| matches!(pane.as_str(), "a" | "b") && validator(value))
            })
        {
            return Err(format!("settings.{key}: invalid pane layout"));
        }
    }
    if patch
        .get("transferHiddenColumns")
        .is_some_and(|v| !columns(v))
        || patch
            .get("transferColumnOrder")
            .is_some_and(|v| !columns(v))
        || patch
            .get("transferColumnWidths")
            .is_some_and(|v| !widths(v))
    {
        return Err("settings: invalid transfer columns".into());
    }
    for (key, allowed) in [
        ("theme", &["dark", "light", "system"][..]),
        ("colorScheme", COLOR_SCHEMES),
        (
            "overwriteAction",
            &[
                "ask",
                "skip",
                "overwrite",
                "overwriteIfNewer",
                "overwriteIfNewerOrDifferentSize",
            ][..],
        ),
        ("openWithUploadAction", &["ask", "upload"][..]),
        ("proxyType", &["socks4", "socks5", "http"][..]),
        ("paneOrientation", &["horizontal", "vertical"][..]),
    ] {
        if patch
            .get(key)
            .is_some_and(|value| !value.as_str().is_some_and(|s| allowed.contains(&s)))
        {
            return Err(format!("settings.{key}: unsupported value"));
        }
    }
    if patch
        .get("transferOverallProgressDetails")
        .is_some_and(|value| {
            !value.as_array().is_some_and(|items| {
                items.len() <= 4
                    && items.iter().all(|item| {
                        item.as_str()
                            .is_some_and(|s| matches!(s, "count" | "bytes" | "speed" | "remaining"))
                    })
            })
        })
    {
        return Err("settings.transferOverallProgressDetails: unsupported value".into());
    }
    for key in ["openWithAssociations", "keyboardShortcuts"] {
        if let Some(value) = patch.get(key).and_then(serde_json::Value::as_object)
            && (value.len() > 1024
                || value.iter().any(|(key, value)| {
                    key.len() > 256 || value.as_str().is_none_or(|s| s.len() > 4096)
                }))
        {
            return Err(format!("settings.{key}: invalid string map"));
        }
    }
    if let Some(bounds) = patch
        .get("windowBounds")
        .and_then(serde_json::Value::as_object)
        && (bounds.len() != 4
            || bounds.iter().any(|(key, value)| {
                !matches!(key.as_str(), "x" | "y" | "width" | "height")
                    || !value.as_f64().is_some_and(|n| {
                        n.is_finite()
                            && n.abs() <= 100_000.0
                            && (!matches!(key.as_str(), "width" | "height") || n > 0.0)
                    })
            }))
    {
        return Err("settings.windowBounds: invalid bounds".into());
    }
    if patch
        .get("proxyEnabled")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
        && (!allow_secrets || patch.contains_key("proxyHost"))
    {
        let host = patch
            .get("proxyHost")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        if host.trim().is_empty() {
            return Err("settings.proxyHost: required when proxy is enabled".into());
        }
        if crate::protocol::transport::normalize_proxy_host(host).is_err() {
            return Err("settings.proxyHost: must be a host name or an IP address".into());
        }
        if patch
            .get("proxyType")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|kind| !matches!(kind, "socks4" | "socks5" | "http"))
        {
            return Err("settings.proxyType: unsupported proxy type".into());
        }
    }
    Ok(())
}

fn is_iso_calendar_day(day: &str) -> bool {
    let bytes = day.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes[0..4].iter().all(u8::is_ascii_digit)
        || !bytes[5..7].iter().all(u8::is_ascii_digit)
        || !bytes[8..10].iter().all(u8::is_ascii_digit)
    {
        return false;
    }
    let Ok(year) = day[0..4].parse::<i16>() else {
        return false;
    };
    let Ok(month) = day[5..7].parse::<i8>() else {
        return false;
    };
    let Ok(dom) = day[8..10].parse::<i8>() else {
        return false;
    };
    jiff::civil::Date::new(year, month, dom).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn proxy_host_must_be_a_host_or_an_address() {
        let patch = |host: &str| {
            serde_json::json!({"proxyEnabled": true, "proxyHost": host})
                .as_object()
                .unwrap()
                .clone()
        };
        for good in ["proxy.local", "10.0.0.1", "::1", "[::1]"] {
            assert!(validate_settings(&patch(good), false).is_ok(), "{good}");
        }
        for bad in ["user@proxy", "proxy:8080", "http://proxy"] {
            assert!(validate_settings(&patch(bad), false).is_err(), "{bad}");
        }
    }

    #[test]
    fn recent_sites_can_be_saved_and_imported() {
        for allow_secrets in [false, true] {
            for value in [
                serde_json::json!([]),
                serde_json::json!(["site-a", "site-b"]),
            ] {
                let patch = serde_json::json!({"recentSiteIds": value});
                assert!(validate_settings(patch.as_object().unwrap(), allow_secrets).is_ok());
            }
            for value in [
                serde_json::json!([42]),
                serde_json::json!([""]),
                serde_json::json!("site-a"),
            ] {
                let patch = serde_json::json!({"recentSiteIds": value});
                assert!(validate_settings(patch.as_object().unwrap(), allow_secrets).is_err());
            }
        }
    }
    #[test]
    fn ipc_and_import_share_integer_ranges_and_zero_semantics() {
        for allow_secrets in [false, true] {
            for scheme in [
                "peach",
                "graphite",
                "ocean",
                "forest",
                "emerald",
                "dracula",
                "catppuccin",
                "nord",
                "storm",
                "solarized",
                "black",
                "gray",
                "sand",
                "rose",
                "leaves",
                "midnight",
                "plum",
                "amber",
                "linen",
                "ruby",
            ] {
                let patch = serde_json::json!({"colorScheme": scheme});
                assert!(validate_settings(patch.as_object().unwrap(), allow_secrets).is_ok());
            }
            for valid_overall in [
                serde_json::json!({"showTransferOverallProgress": false}),
                serde_json::json!({"showTransferOverallProgress": true, "transferOverallProgressDetails": []}),
                serde_json::json!({"transferOverallProgressDetails": ["count", "bytes", "speed", "remaining"]}),
                serde_json::json!({"compactTransferRows": true}),
                serde_json::json!({"compactTransferRows": false}),
                serde_json::json!({"openWithUploadAction": "ask"}),
                serde_json::json!({"openWithUploadAction": "upload"}),
            ] {
                assert!(
                    validate_settings(valid_overall.as_object().unwrap(), allow_secrets).is_ok(),
                    "{valid_overall}"
                );
            }
            let zeros = serde_json::json!({"concurrency":0,"connectTimeout":0});
            assert!(validate_settings(zeros.as_object().unwrap(), allow_secrets).is_ok());
            let largest =
                serde_json::json!({"concurrency":128,"fileListScale":160,"terminalFontSize":24});
            assert!(validate_settings(largest.as_object().unwrap(), allow_secrets).is_ok());
            let smallest = serde_json::json!({"fileListScale":80,"terminalFontSize":9});
            assert!(validate_settings(smallest.as_object().unwrap(), allow_secrets).is_ok());
            for invalid in [
                serde_json::json!({"concurrency":0.5}),
                serde_json::json!({"connectTimeout":-1}),
                serde_json::json!({"concurrency":129}),
                serde_json::json!({"unknown":true}),
                serde_json::json!({"theme":"invalid"}),
                serde_json::json!({"openWithUploadAction":"later"}),
                serde_json::json!({"openWithUploadAction":true}),
                serde_json::json!({"showTransferOverallProgress":"yes"}),
                serde_json::json!({"compactTransferRows":"yes"}),
                serde_json::json!({"transferOverallProgressDetails":["invalid"]}),
                serde_json::json!({"transferOverallProgressDetails":["count","bytes","speed","remaining","extra"]}),
                serde_json::json!({"colorScheme":"invalid"}),
                serde_json::json!({"colorScheme":"ember"}),
                serde_json::json!({"colorScheme":"clay"}),
                serde_json::json!({"colorScheme":"cocoa"}),
                serde_json::json!({"colorScheme":"burgundy"}),
                serde_json::json!({"proxyPort":"21"}),
                serde_json::json!({"fileListScale":79}),
                serde_json::json!({"fileListScale":161}),
                serde_json::json!({"terminalFontSize":8}),
                serde_json::json!({"terminalFontSize":25}),
            ] {
                assert!(
                    validate_settings(invalid.as_object().unwrap(), allow_secrets).is_err(),
                    "{invalid}"
                );
            }
        }
    }

    #[tokio::test]
    async fn stored_removed_color_scheme_falls_back_to_peach_on_read_and_save() {
        let root =
            std::env::temp_dir().join(format!("ftpeach-removed-scheme-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let store = super::super::Store::new_at(root.clone());
        for legacy in ["clay", "cocoa", "burgundy"] {
            std::fs::write(
                root.join("settings.json"),
                serde_json::json!({"colorScheme": legacy}).to_string(),
            )
            .unwrap();
            assert_eq!(
                store.get_settings().await.get("colorScheme"),
                Some(&serde_json::json!("peach")),
                "{legacy}"
            );
            let saved = store
                .set_settings(
                    serde_json::json!({"showHiddenFiles": true})
                        .as_object()
                        .unwrap()
                        .clone(),
                )
                .await
                .unwrap();
            assert_eq!(saved.get("colorScheme"), Some(&serde_json::json!("peach")));
            assert_eq!(saved.get("showHiddenFiles"), Some(&serde_json::json!(true)));
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn stored_unknown_keys_are_dropped_while_persisted_fields_remain() {
        let root =
            std::env::temp_dir().join(format!("ftpeach-unknown-key-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let store = super::super::Store::new_at(root.clone());
        std::fs::write(
            root.join("settings.json"),
            serde_json::json!({
                "transferOverallProgress": true,
                "language": "ru",
                "hasProxyPassword": true,
                "proxyPasswordEnc": "opaque-enc",
                "proxyPasswordSet": true
            })
            .to_string(),
        )
        .unwrap();

        let loaded = store.get_settings().await;
        assert!(!loaded.contains_key("transferOverallProgress"));
        assert!(!loaded.contains_key("proxyPasswordSet"));
        assert_eq!(loaded.get("language"), Some(&serde_json::json!("ru")));
        assert_eq!(
            loaded.get("hasProxyPassword"),
            Some(&serde_json::json!(true))
        );
        assert_eq!(
            loaded.get("proxyPasswordEnc"),
            Some(&serde_json::json!("opaque-enc"))
        );

        let saved = store
            .set_settings(
                serde_json::json!({"showHiddenFiles": true})
                    .as_object()
                    .unwrap()
                    .clone(),
            )
            .await
            .unwrap();
        assert!(!saved.contains_key("transferOverallProgress"));
        assert_eq!(saved.get("showHiddenFiles"), Some(&serde_json::json!(true)));
        assert_eq!(saved.get("language"), Some(&serde_json::json!("ru")));
        assert_eq!(
            saved.get("hasProxyPassword"),
            Some(&serde_json::json!(true))
        );
        assert_eq!(
            saved.get("proxyPasswordEnc"),
            Some(&serde_json::json!("opaque-enc"))
        );

        let on_disk: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(root.join("settings.json")).unwrap())
                .unwrap();
        assert!(on_disk["data"].get("transferOverallProgress").is_none());

        let rejected = store
            .set_settings(
                serde_json::json!({"transferOverallProgress": true})
                    .as_object()
                    .unwrap()
                    .clone(),
            )
            .await;
        assert!(rejected.is_err());

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn extended_logging_until_accepts_null_or_non_negative_epoch_ms() {
        for allow_secrets in [false, true] {
            for valid in [
                serde_json::json!({"extendedLoggingUntil": null}),
                serde_json::json!({"extendedLoggingUntil": 0}),
                serde_json::json!({"extendedLoggingUntil": 1_800_000_000_000_i64}),
            ] {
                assert!(
                    validate_settings(valid.as_object().unwrap(), allow_secrets).is_ok(),
                    "{valid}"
                );
            }
            for invalid in [
                serde_json::json!({"extendedLoggingUntil": -1}),
                serde_json::json!({"extendedLoggingUntil": 1.5}),
                serde_json::json!({"extendedLoggingUntil": "123"}),
                serde_json::json!({"extendedLoggingUntil": {}}),
            ] {
                assert!(
                    validate_settings(invalid.as_object().unwrap(), allow_secrets).is_err(),
                    "{invalid}"
                );
            }
        }
    }

    #[test]
    fn support_prompt_fields_accept_up_to_seven_calendar_days_and_dismissed_flag() {
        for allow_secrets in [false, true] {
            for valid in [
                serde_json::json!({"supportPromptDays": [], "supportPromptDismissed": false}),
                serde_json::json!({"supportPromptDays": ["2026-10-01", "2028-02-29"]}),
                serde_json::json!({
                    "supportPromptDays": [
                        "2026-10-01",
                        "2026-10-02",
                        "2026-10-03",
                        "2026-10-04",
                        "2026-10-05",
                        "2026-10-06",
                        "2026-10-07"
                    ],
                    "supportPromptDismissed": true
                }),
            ] {
                assert!(
                    validate_settings(valid.as_object().unwrap(), allow_secrets).is_ok(),
                    "{valid}"
                );
            }
            for invalid in [
                serde_json::json!({"supportPromptDays": "2026-10-01"}),
                serde_json::json!({"supportPromptDays": ["2026-02-29"]}),
                serde_json::json!({"supportPromptDays": ["2026-13-01"]}),
                serde_json::json!({"supportPromptDays": ["2026-1-01"]}),
                serde_json::json!({"supportPromptDays": ["2026-10-01T00:00:00Z"]}),
                serde_json::json!({"supportPromptDays": [123]}),
                serde_json::json!({
                    "supportPromptDays": [
                        "2026-10-01",
                        "2026-10-02",
                        "2026-10-03",
                        "2026-10-04",
                        "2026-10-05",
                        "2026-10-06",
                        "2026-10-07",
                        "2026-10-08"
                    ]
                }),
                serde_json::json!({"supportPromptDismissed": "yes"}),
            ] {
                assert!(
                    validate_settings(invalid.as_object().unwrap(), allow_secrets).is_err(),
                    "{invalid}"
                );
            }
        }
    }

    #[test]
    fn overwrite_action_accepts_smart_policies_and_rejects_unknown_values() {
        for valid in [
            "ask",
            "overwrite",
            "overwriteIfNewer",
            "overwriteIfNewerOrDifferentSize",
            "skip",
        ] {
            let patch = serde_json::json!({ "overwriteAction": valid });
            assert!(
                validate_settings(patch.as_object().unwrap(), false).is_ok(),
                "{valid}"
            );
        }
        for invalid in ["resume", "overwriteIfDifferentSize", "always", ""] {
            let patch = serde_json::json!({ "overwriteAction": invalid });
            assert!(
                validate_settings(patch.as_object().unwrap(), false).is_err(),
                "{invalid}"
            );
        }
    }
}
