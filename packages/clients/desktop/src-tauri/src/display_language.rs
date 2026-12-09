use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

const SYSTEM: &str = "system";
const ENGLISH: &str = "en-US";
const PREFERENCE_SIZE_LIMIT: u64 = 512;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Language {
    locale: String,
    format_locale: String,
}

fn languages() -> &'static [Language] {
    static LANGUAGES: OnceLock<Vec<Language>> = OnceLock::new();
    LANGUAGES.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../../shared/src/display-languages.json"
        ))
        .expect("the bundled display languages are valid")
    })
}

fn preference(value: &str) -> Option<&'static str> {
    if value == SYSTEM {
        return Some(SYSTEM);
    }
    languages()
        .iter()
        .find(|language| language.locale == value)
        .map(|language| language.locale.as_str())
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActiveLanguage {
    locale: &'static str,
    format_locale: String,
}

fn select_language(selection: &'static str, system_languages: &[String]) -> ActiveLanguage {
    if selection == SYSTEM {
        for tag in system_languages {
            if let Some(locale) = system_catalogue(tag) {
                return ActiveLanguage {
                    locale,
                    format_locale: tag.clone(),
                };
            }
        }
    }
    let locale = if selection == SYSTEM {
        ENGLISH
    } else {
        selection
    };
    let language = languages()
        .iter()
        .find(|language| language.locale == locale)
        .expect("selected display locale is in the inventory");
    ActiveLanguage {
        locale,
        format_locale: language.format_locale.clone(),
    }
}

fn system_catalogue(tag: &str) -> Option<&'static str> {
    let canonical = tag.to_ascii_lowercase();
    let mut parts = canonical.split('-');
    match parts.next()? {
        "en" => Some(ENGLISH),
        "fr" => Some("fr"),
        "es" => Some("es"),
        "de" => Some("de"),
        "pt" => Some("pt-BR"),
        "ja" => Some("ja"),
        "zh" => match parts.next() {
            None | Some("hans" | "cn" | "sg") => Some("zh-Hans"),
            _ => None,
        },
        _ => None,
    }
}

#[cfg(windows)]
fn windows_languages() -> Vec<String> {
    use windows::core::PWSTR;
    use windows::Win32::Globalization::{GetUserPreferredUILanguages, MUI_LANGUAGE_NAME};

    let mut count = 0;
    let mut size = 0;
    // The first call supplies the buffer length. The second receives a buffer
    // of exactly that many u16s and borrows it only for the duration of the call.
    unsafe {
        if GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, None, &mut size).is_err()
            || size == 0
        {
            return Vec::new();
        }
        let mut buffer = vec![0; size as usize];
        if GetUserPreferredUILanguages(
            MUI_LANGUAGE_NAME,
            &mut count,
            Some(PWSTR(buffer.as_mut_ptr())),
            &mut size,
        )
        .is_err()
        {
            return Vec::new();
        }
        buffer
            .split(|unit| *unit == 0)
            .take(count as usize)
            .filter_map(|value| String::from_utf16(value).ok())
            .collect()
    }
}

#[cfg(not(windows))]
fn windows_languages() -> Vec<String> {
    Vec::new()
}

#[derive(Serialize, Deserialize)]
struct StoredPreference<T> {
    language: T,
}

fn read_preference(path: &Path) -> &'static str {
    #[expect(
        clippy::disallowed_methods,
        reason = "reads only the desktop display-language preference, not a protected file"
    )]
    let Ok(file) = std::fs::File::open(path) else {
        return SYSTEM;
    };
    let mut bytes = Vec::new();
    if file
        .take(PREFERENCE_SIZE_LIMIT + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() as u64 > PREFERENCE_SIZE_LIMIT
    {
        return SYSTEM;
    }
    serde_json::from_slice::<StoredPreference<&str>>(&bytes)
        .ok()
        .and_then(|stored| preference(stored.language))
        .unwrap_or(SYSTEM)
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot {
    document: u64,
    revision: u64,
    preference: &'static str,
    #[serde(flatten)]
    active: ActiveLanguage,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Selection {
    document: u64,
    revision: u64,
    preference: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Outcome {
    Saved,
    Refused { message: String },
    Superseded,
}

#[derive(Debug, Serialize)]
pub(super) struct SaveReply {
    state: Snapshot,
    #[serde(flatten)]
    outcome: Outcome,
}

struct State {
    snapshot: Snapshot,
    last_decision: Option<(Selection, Outcome)>,
}

pub(super) struct DisplayLanguage {
    path: Option<PathBuf>,
    state: Mutex<State>,
}

impl DisplayLanguage {
    pub(super) fn load(path: Option<PathBuf>) -> Self {
        let stored = path.as_deref().map_or(SYSTEM, read_preference);
        Self {
            path,
            state: Mutex::new(State {
                snapshot: Snapshot {
                    document: 0,
                    revision: 0,
                    preference: stored,
                    active: select_language(stored, &windows_languages()),
                },
                last_decision: None,
            }),
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .expect("desktop display language lock poisoned")
    }

    pub(super) fn document_started(&self) {
        self.lock().snapshot.document += 1;
    }

    fn snapshot(&self) -> Snapshot {
        self.lock().snapshot.clone()
    }

    pub(super) fn locale(&self) -> &'static str {
        self.lock().snapshot.active.locale
    }

    fn save_with(
        &self,
        selection: Selection,
        save: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<SaveReply, String> {
        let requested = preference(&selection.preference)
            .ok_or_else(|| "Unsupported display language".to_string())?;
        // Admission, persistence and publication share the document-start
        // lock. A new document cannot observe a partly applied write.
        let mut state = self.lock();
        let outcome = match state.last_decision.as_ref() {
            Some((prior, outcome)) if prior == &selection => outcome.clone(),
            _ if selection.document != state.snapshot.document
                || selection.revision != state.snapshot.revision =>
            {
                Outcome::Superseded
            }
            _ => {
                let outcome = match save(requested) {
                    Ok(()) => {
                        state.snapshot.preference = requested;
                        state.snapshot.active = select_language(requested, &windows_languages());
                        Outcome::Saved
                    }
                    Err(message) => Outcome::Refused { message },
                };
                // A refusal consumes the revision as well. A retry of that
                // operation must not attempt the write after an error clears.
                state.snapshot.revision += 1;
                state.last_decision = Some((selection, outcome.clone()));
                outcome
            }
        };
        Ok(SaveReply {
            state: state.snapshot.clone(),
            outcome,
        })
    }

    fn reconcile(&self, selection: Selection) -> SaveReply {
        let mut state = self.lock();
        let outcome = match state.last_decision.as_ref() {
            Some((prior, outcome)) if prior == &selection => outcome.clone(),
            _ if selection.document == state.snapshot.document
                && selection.revision == state.snapshot.revision =>
            {
                // A transport failure may precede the first delivery. Retire
                // its revision before reporting refusal, so a delayed retry
                // cannot commit after reconciliation.
                let outcome = Outcome::Refused {
                    message: "The display language selection did not reach Lasterm".to_owned(),
                };
                state.snapshot.revision += 1;
                state.last_decision = Some((selection, outcome.clone()));
                outcome
            }
            _ => Outcome::Superseded,
        };
        SaveReply {
            state: state.snapshot.clone(),
            outcome,
        }
    }
}

#[tauri::command]
pub(super) fn get_display_language(language: tauri::State<'_, DisplayLanguage>) -> Snapshot {
    language.snapshot()
}

#[tauri::command]
pub(super) fn reconcile_display_language(
    language: tauri::State<'_, DisplayLanguage>,
    selection: Selection,
) -> SaveReply {
    language.reconcile(selection)
}

#[tauri::command]
pub(super) fn save_display_language<R: tauri::Runtime>(
    language: tauri::State<'_, DisplayLanguage>,
    app: tauri::AppHandle<R>,
    selection: Selection,
) -> Result<SaveReply, String> {
    let reply = language.save_with(selection, |requested| {
        let path = language
            .path
            .as_deref()
            .ok_or_else(|| "The desktop display language preference is unavailable".to_string())?;
        let contents = serde_json::to_vec(&StoredPreference {
            language: requested,
        })
        .map_err(|error| error.to_string())?;
        super::write_preference_file_with_replace(
            path,
            &contents,
            "display language",
            |from, to| {
                #[expect(
                    clippy::disallowed_methods,
                    reason = "replaces only the desktop display-language preference"
                )]
                std::fs::rename(from, to)
            },
        )
    })?;
    if matches!(reply.outcome, Outcome::Saved) {
        super::store_updates::sync_locale(&app);
        super::sync_uploads_tray(&app);
    }
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn select(snapshot: &Snapshot, preference: &str) -> Selection {
        Selection {
            document: snapshot.document,
            revision: snapshot.revision,
            preference: preference.to_owned(),
        }
    }

    #[test]
    fn a_replay_reuses_the_original_decision_and_a_superseded_replay_returns_current_state() {
        let language = DisplayLanguage::load(None);
        language.document_started();
        let german = select(&language.snapshot(), "de");
        let writes = Cell::new(0);
        let persist = |_: &str| {
            writes.set(writes.get() + 1);
            Ok(())
        };

        let saved = language.save_with(german.clone(), persist).unwrap();
        let replay = language.save_with(german.clone(), persist).unwrap();
        assert_eq!(saved.outcome, Outcome::Saved);
        assert_eq!(replay.outcome, Outcome::Saved);
        assert_eq!(replay.state.preference, "de");
        assert_eq!(writes.get(), 1);

        let french = select(&replay.state, "fr");
        language.save_with(french, persist).unwrap();
        let superseded = language.save_with(german, persist).unwrap();
        assert_eq!(superseded.outcome, Outcome::Superseded);
        assert_eq!(superseded.state.preference, "fr");
        assert_eq!(superseded.state.revision, 2);
        assert_eq!(writes.get(), 2);
    }

    #[test]
    fn a_refusal_is_replayed_without_trying_disk_then_a_new_selection_can_succeed() {
        let language = DisplayLanguage::load(None);
        language.document_started();
        let french = select(&language.snapshot(), "fr");
        let refused = language
            .save_with(french.clone(), |_| {
                Err("cannot replace preference".to_owned())
            })
            .unwrap();
        let writes = Cell::new(0);
        let persist = |_: &str| {
            writes.set(writes.get() + 1);
            Ok(())
        };
        let replay = language.save_with(french, persist).unwrap();
        assert_eq!(replay.outcome, refused.outcome);
        assert_eq!(replay.state.preference, SYSTEM);
        assert_eq!(writes.get(), 0);

        let retry = language
            .save_with(select(&replay.state, "fr"), persist)
            .unwrap();
        assert_eq!(retry.outcome, Outcome::Saved);
        assert_eq!(retry.state.preference, "fr");
        assert_eq!(writes.get(), 1);
    }

    #[test]
    fn reconciliation_retires_an_unadmitted_selection_and_reports_an_admitted_save() {
        let language = DisplayLanguage::load(None);
        language.document_started();
        let selected = select(&language.snapshot(), "de");
        let retired = language.reconcile(selected.clone());
        assert!(matches!(retired.outcome, Outcome::Refused { .. }));
        assert_eq!(retired.state.revision, 1);
        assert_eq!(retired.state.preference, SYSTEM);
        let replay = language
            .save_with(selected, |_| panic!("retired selection wrote"))
            .unwrap();
        assert_eq!(retired.outcome, replay.outcome);

        let selected = select(&replay.state, "fr");
        language.save_with(selected.clone(), |_| Ok(())).unwrap();
        let confirmed = language.reconcile(selected);
        assert_eq!(confirmed.outcome, Outcome::Saved);
        assert_eq!(confirmed.state.preference, "fr");
        assert_eq!(confirmed.state.revision, 2);
    }

    #[test]
    fn an_admitted_write_is_visible_to_a_document_that_starts_before_its_response() {
        let language = DisplayLanguage::load(None);
        language.document_started();
        let old = select(&language.snapshot(), "de");
        let (writing, start_write) = std::sync::mpsc::channel();
        let (finish_write, can_finish) = std::sync::mpsc::channel();
        let (reloading, start_reload) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let language = &language;
            let write = scope.spawn(move || {
                language.save_with(old, |_| {
                    writing.send(()).unwrap();
                    can_finish.recv().unwrap();
                    Ok(())
                })
            });
            start_write.recv().unwrap();

            let reload = scope.spawn(move || {
                reloading.send(()).unwrap();
                language.document_started();
                language.snapshot()
            });
            start_reload.recv().unwrap();
            let write_is_pending = language.state.try_lock().is_err();
            finish_write.send(()).unwrap();
            assert!(write_is_pending);

            let snapshot = reload.join().unwrap();
            assert_eq!(snapshot.document, 2);
            assert_eq!(snapshot.preference, "de");
            assert_eq!(snapshot.revision, 1);
            assert_eq!(write.join().unwrap().unwrap().outcome, Outcome::Saved);
        });
    }

    #[test]
    fn ordered_system_languages_match_script_and_retain_regional_formatting() {
        for (candidates, locale, format_locale) in [
            (&["it-IT", "es-MX"][..], "es", "es-MX"),
            (&["zh-TW", "ja-JP"][..], "ja", "ja-JP"),
            (&["zh-Hans-TW"][..], "zh-Hans", "zh-Hans-TW"),
            (&["zh-Hant-CN", "zh-MY"][..], "en-US", "en-US"),
            (&["pt-PT"][..], "pt-BR", "pt-PT"),
        ] {
            let candidates: Vec<_> = candidates.iter().map(|tag| (*tag).to_owned()).collect();
            assert_eq!(
                select_language(SYSTEM, &candidates),
                ActiveLanguage {
                    locale,
                    format_locale: format_locale.to_owned(),
                }
            );
        }
    }
}
