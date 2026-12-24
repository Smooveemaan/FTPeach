//! What the renderer tells the tray icon to show, and what the icon reports
//! back. The renderer owns the transfer queue and the settings, so it hands over finished, localized strings; the backend only
//! draws them and says which item was clicked.

use serde::{Deserialize, Serialize};

/// Longest label the renderer may send, in characters. A menu item or a
/// status line has no use for more, and the tooltip is cut far shorter.
pub const MAX_TEXT_CHARS: usize = 256;
pub const MAX_SPEED_PRESETS: usize = 8;
/// The same three the empty pane lists.
pub const MAX_RECENT_SITES: usize = 3;
pub const MAX_SITE_ID_CHARS: usize = 128;

/// Overall transfer state reported by the renderer for the taskbar indicator.
/// Priority: error > paused > transferring > idle.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AppState {
    #[default]
    Idle,
    Transferring,
    Paused,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrayLabels {
    pub show: String,
    pub quit: String,
    pub cancel_quit: String,
    pub pause_all: String,
    pub resume_all: String,
    pub speed_limit: String,
    pub prevent_sleep: String,
    pub notify: String,
    pub recent_connections: String,
    pub hide_menu_bar_icon: String,
    pub install_update: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrayTransfers {
    /// Transfers still running, queued or winding down.
    pub active: u32,
    /// Transfers currently paused in the queue.
    #[serde(default)]
    pub paused: u32,
    pub can_pause_all: bool,
    pub can_resume_all: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpeedPreset {
    /// 0 is no limit.
    pub kbps: u64,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecentSite {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrayModel {
    pub labels: TrayLabels,
    /// The finished status line, empty while nothing is transferring.
    pub status: String,
    pub app_state: AppState,
    /// Overall transfer progress in 0..=100, or `None` when idle or unknown.
    pub progress_percent: Option<u8>,
    /// Downloaded update version ready to install, or `None` when none is staged.
    pub update_version: Option<String>,
    pub transfers: TrayTransfers,
    /// The current limit; one of the presets always matches it, since the
    /// renderer adds a preset for a value set in Settings.
    #[serde(rename = "speedLimitKBps")]
    pub speed_limit_kbps: u64,
    pub speed_presets: Vec<SpeedPreset>,
    pub prevent_sleep: bool,
    pub notify_on_complete: bool,
    /// Most recent first, at most [`MAX_RECENT_SITES`].
    pub recent_sites: Vec<RecentSite>,
    /// Quitting waits for the running transfers to finish.
    pub quit_pending: bool,
    /// The window is asking whether to quit while transfers run.
    pub quit_prompt_open: bool,
}

impl Default for TrayModel {
    /// What the icon shows before the renderer has sent anything: no presets
    /// and no sites, so no setting or connection nobody could act on.
    fn default() -> Self {
        Self {
            labels: TrayLabels {
                show: "Show FTPeach".into(),
                quit: "Quit".into(),
                cancel_quit: "Cancel quit".into(),
                pause_all: "Pause all transfers".into(),
                resume_all: "Resume all transfers".into(),
                speed_limit: "Speed limit".into(),
                prevent_sleep: "Keep the computer awake".into(),
                notify: "Notify when transfers finish".into(),
                recent_connections: "Recent connections".into(),
                hide_menu_bar_icon: "Hide menu bar icon".into(),
                install_update: String::new(),
            },
            status: String::new(),
            app_state: AppState::Idle,
            progress_percent: None,
            update_version: None,
            transfers: TrayTransfers::default(),
            speed_limit_kbps: 0,
            speed_presets: Vec::new(),
            prevent_sleep: false,
            notify_on_complete: false,
            recent_sites: Vec::new(),
            quit_pending: false,
            quit_prompt_open: false,
        }
    }
}

impl TrayModel {
    pub fn validate(&self) -> Result<(), String> {
        let labels = &self.labels;
        [
            ("labels.show", &labels.show),
            ("labels.quit", &labels.quit),
            ("labels.cancelQuit", &labels.cancel_quit),
            ("labels.pauseAll", &labels.pause_all),
            ("labels.resumeAll", &labels.resume_all),
            ("labels.speedLimit", &labels.speed_limit),
            ("labels.preventSleep", &labels.prevent_sleep),
            ("labels.notify", &labels.notify),
            ("labels.recentConnections", &labels.recent_connections),
            ("labels.hideMenuBarIcon", &labels.hide_menu_bar_icon),
            ("labels.installUpdate", &labels.install_update),
            ("status", &self.status),
        ]
        .into_iter()
        .try_for_each(|(field, text)| check_text(field, text))?;

        if let Some(percent) = self.progress_percent
            && percent > 100
        {
            return Err("progressPercent must be 0 to 100".into());
        }
        if let Some(version) = &self.update_version {
            if version.trim().is_empty() {
                return Err("updateVersion must not be empty".into());
            }
            check_text("updateVersion", version)?;
        }

        if self.speed_presets.len() > MAX_SPEED_PRESETS {
            return Err(format!(
                "speedPresets has more than {MAX_SPEED_PRESETS} entries"
            ));
        }
        for preset in &self.speed_presets {
            check_text("speedPresets.label", &preset.label)?;
        }

        if self.recent_sites.len() > MAX_RECENT_SITES {
            return Err(format!(
                "recentSites has more than {MAX_RECENT_SITES} entries"
            ));
        }
        for site in &self.recent_sites {
            if site.id.is_empty() || site.id.chars().count() > MAX_SITE_ID_CHARS {
                return Err(format!(
                    "recentSites.id must be 1 to {MAX_SITE_ID_CHARS} characters"
                ));
            }
            check_text("recentSites.label", &site.label)?;
        }
        Ok(())
    }
}

fn check_text(field: &str, text: &str) -> Result<(), String> {
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err(format!(
            "{field} is longer than {MAX_TEXT_CHARS} characters"
        ));
    }
    Ok(())
}

/// A tray menu click the renderer carries out, sent as `tray:action`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TrayAction {
    PauseAll,
    ResumeAll,
    SetSpeedLimit {
        kbps: u64,
    },
    SetPreventSleep {
        enabled: bool,
    },
    SetNotifyOnComplete {
        enabled: bool,
    },
    /// Connect to a saved site, by the ID the model gave for it.
    Connect {
        site_id: String,
    },
    /// A quit was asked for while transfers run; the window decides.
    QuitRequested {
        unsynced_edits: usize,
    },
    /// Install a downloaded update; the window confirms first if transfers or edits are in flight.
    InstallUpdate {
        unsynced_edits: usize,
    },
    CancelQuit,
    HideMenuBarIcon,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn model_json() -> serde_json::Value {
        json!({
            "labels": {
                "show": "Show FTPeach",
                "quit": "Quit",
                "cancelQuit": "Cancel quit",
                "pauseAll": "Pause all transfers",
                "resumeAll": "Resume all transfers",
                "speedLimit": "Speed limit",
                "preventSleep": "Keep the computer awake",
                "notify": "Notify when transfers finish",
                "recentConnections": "Recent connections",
                "hideMenuBarIcon": "Hide menu bar icon",
                "installUpdate": "Install update 0.8.0",
            },
            "status": "Transferring 3 · 42%",
            "appState": "transferring",
            "progressPercent": 42,
            "updateVersion": "0.8.0",
            "transfers": { "active": 3, "paused": 1, "canPauseAll": true, "canResumeAll": false },
            "speedLimitKBps": 512,
            "speedPresets": [
                { "kbps": 0, "label": "No limit" },
                { "kbps": 512, "label": "512 KB/s" },
            ],
            "preventSleep": true,
            "notifyOnComplete": false,
            "recentSites": [{ "id": "site-1", "label": "Production" }],
            "quitPending": false,
            "quitPromptOpen": false,
        })
    }

    #[test]
    fn a_complete_model_deserializes() {
        let model: TrayModel = serde_json::from_value(model_json()).unwrap();
        assert_eq!(model.app_state, AppState::Transferring);
        assert_eq!(model.progress_percent, Some(42));
        assert_eq!(model.update_version.as_deref(), Some("0.8.0"));
        assert_eq!(model.labels.install_update, "Install update 0.8.0");
        assert_eq!(model.transfers.active, 3);
        assert_eq!(model.transfers.paused, 1);
        assert!(model.transfers.can_pause_all);
        assert_eq!(model.speed_limit_kbps, 512);
        assert_eq!(model.speed_presets[1].label, "512 KB/s");
        assert_eq!(model.recent_sites[0].id, "site-1");
        assert_eq!(model.validate(), Ok(()));
    }

    #[test]
    fn unknown_fields_are_rejected_at_every_level() {
        let mut top = model_json();
        top["extra"] = json!(true);
        assert!(serde_json::from_value::<TrayModel>(top).is_err());

        let mut labels = model_json();
        labels["labels"]["extra"] = json!("x");
        assert!(serde_json::from_value::<TrayModel>(labels).is_err());

        let mut transfers = model_json();
        transfers["transfers"]["extra"] = json!(1);
        assert!(serde_json::from_value::<TrayModel>(transfers).is_err());

        let mut preset = model_json();
        preset["speedPresets"][0]["extra"] = json!(1);
        assert!(serde_json::from_value::<TrayModel>(preset).is_err());

        let mut site = model_json();
        site["recentSites"][0]["extra"] = json!(1);
        assert!(serde_json::from_value::<TrayModel>(site).is_err());
    }

    #[test]
    fn missing_fields_and_out_of_range_numbers_are_rejected() {
        let mut missing = model_json();
        missing.as_object_mut().unwrap().remove("status");
        assert!(serde_json::from_value::<TrayModel>(missing).is_err());

        let mut negative = model_json();
        negative["transfers"]["active"] = json!(-1);
        assert!(serde_json::from_value::<TrayModel>(negative).is_err());

        let mut fractional = model_json();
        fractional["speedLimitKBps"] = json!(1.5);
        assert!(serde_json::from_value::<TrayModel>(fractional).is_err());

        let mut over_percent = model_json();
        over_percent["progressPercent"] = json!(101);
        let parsed: TrayModel = serde_json::from_value(over_percent).unwrap();
        assert!(parsed.validate().unwrap_err().contains("progressPercent"));

        let mut empty_version = model_json();
        empty_version["updateVersion"] = json!("");
        let parsed: TrayModel = serde_json::from_value(empty_version).unwrap();
        assert!(parsed.validate().unwrap_err().contains("updateVersion"));

        let mut blank_version = model_json();
        blank_version["updateVersion"] = json!("   ");
        let parsed: TrayModel = serde_json::from_value(blank_version).unwrap();
        assert!(parsed.validate().unwrap_err().contains("updateVersion"));
    }

    #[test]
    fn overlong_text_fails_validation() {
        let mut model: TrayModel = serde_json::from_value(model_json()).unwrap();
        model.status = "x".repeat(MAX_TEXT_CHARS);
        assert_eq!(model.validate(), Ok(()));
        model.status.push('x');
        assert!(model.validate().unwrap_err().contains("status"));

        let mut model: TrayModel = serde_json::from_value(model_json()).unwrap();
        model.labels.install_update = "x".repeat(MAX_TEXT_CHARS + 1);
        assert!(
            model
                .validate()
                .unwrap_err()
                .contains("labels.installUpdate")
        );

        let mut model: TrayModel = serde_json::from_value(model_json()).unwrap();
        model.update_version = Some("x".repeat(MAX_TEXT_CHARS + 1));
        assert!(model.validate().unwrap_err().contains("updateVersion"));

        let mut model: TrayModel = serde_json::from_value(model_json()).unwrap();
        model.recent_sites[0].label = "x".repeat(MAX_TEXT_CHARS + 1);
        assert!(model.validate().unwrap_err().contains("recentSites.label"));
    }

    #[test]
    fn lists_and_site_ids_are_bounded() {
        let site = RecentSite {
            id: "site".into(),
            label: "Site".into(),
        };
        let mut model: TrayModel = serde_json::from_value(model_json()).unwrap();
        model.recent_sites = vec![site.clone(); MAX_RECENT_SITES];
        assert_eq!(model.validate(), Ok(()));
        model.recent_sites.push(site.clone());
        assert!(model.validate().unwrap_err().contains("recentSites"));

        model.recent_sites = vec![RecentSite {
            id: String::new(),
            ..site.clone()
        }];
        assert!(model.validate().is_err());
        model.recent_sites = vec![RecentSite {
            id: "x".repeat(MAX_SITE_ID_CHARS + 1),
            ..site
        }];
        assert!(model.validate().is_err());

        let mut model: TrayModel = serde_json::from_value(model_json()).unwrap();
        model.speed_presets = vec![model.speed_presets[0].clone(); MAX_SPEED_PRESETS + 1];
        assert!(model.validate().unwrap_err().contains("speedPresets"));
    }

    #[test]
    fn actions_serialize_with_camel_case_kinds_and_fields() {
        assert_eq!(
            serde_json::to_value(TrayAction::PauseAll).unwrap(),
            json!({ "kind": "pauseAll" })
        );
        assert_eq!(
            serde_json::to_value(TrayAction::QuitRequested { unsynced_edits: 2 }).unwrap(),
            json!({ "kind": "quitRequested", "unsyncedEdits": 2 })
        );
        assert_eq!(
            serde_json::to_value(TrayAction::InstallUpdate { unsynced_edits: 1 }).unwrap(),
            json!({ "kind": "installUpdate", "unsyncedEdits": 1 })
        );
        assert_eq!(
            serde_json::to_value(TrayAction::SetSpeedLimit { kbps: 512 }).unwrap(),
            json!({ "kind": "setSpeedLimit", "kbps": 512 })
        );
        assert_eq!(
            serde_json::to_value(TrayAction::SetNotifyOnComplete { enabled: true }).unwrap(),
            json!({ "kind": "setNotifyOnComplete", "enabled": true })
        );
        assert_eq!(
            serde_json::to_value(TrayAction::Connect {
                site_id: "site-1".into()
            })
            .unwrap(),
            json!({ "kind": "connect", "siteId": "site-1" })
        );
        assert_eq!(
            serde_json::to_value(TrayAction::HideMenuBarIcon).unwrap(),
            json!({ "kind": "hideMenuBarIcon" })
        );
    }
}
