//! The installed package's per-user Explorer preference and display snapshot.

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use windows::core::{HSTRING, PWSTR};
use windows::Win32::Foundation::ERROR_SUCCESS;
use windows::Win32::Globalization::GetUserDefaultUILanguage;
use windows::Win32::Storage::Packaging::Appx::GetCurrentPackageFamilyName;
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath, KF_FLAG_DEFAULT};
use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONWARNING, MB_OK};

const MAX_PROFILES: usize = 12;
const MAX_BYTES: u64 = 16_384;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ExplorerProfile {
    pub id: String,
    pub name: String,
}

fn valid_profiles(profiles: &[ExplorerProfile]) -> bool {
    let mut ids = HashSet::new();
    profiles.len() <= MAX_PROFILES
        && profiles.iter().all(|profile| {
            crate::rule::valid_profile_id(&profile.id)
                && ids.insert(profile.id.to_ascii_uppercase())
                && !profile.name.trim().is_empty()
                && profile.name.encode_utf16().count() <= 100
                && !profile.name.chars().any(char::is_control)
        })
}

pub struct MenuState(PathBuf);

impl MenuState {
    pub fn installed() -> Option<Self> {
        let mut family = [0u16; 128];
        let mut len = family.len() as u32;
        // SAFETY: the length describes the writable array, including its terminator.
        if unsafe { GetCurrentPackageFamilyName(&mut len, Some(PWSTR(family.as_mut_ptr()))) }
            != ERROR_SUCCESS
        {
            return None;
        }
        let family = String::from_utf16(family.get(..(len as usize).checked_sub(1)?)?).ok()?;
        // SAFETY: the identifier is a known folder and the returned string is owned
        // by the caller. A null token requests the folder for the current user.
        let local =
            unsafe { SHGetKnownFolderPath(&FOLDERID_LocalAppData, KF_FLAG_DEFAULT, None) }.ok()?;
        let path = PathBuf::from(OsString::from_wide(unsafe { local.as_wide() }));
        unsafe { CoTaskMemFree(Some(local.0.cast())) };
        Some(Self(path.join("Packages").join(family).join("LocalState")))
    }

    pub fn visible(&self) -> bool {
        read_bounded(&self.0.join("explorer-menu-visible"))
            .as_deref()
            .ok()
            != Some(b"0")
    }

    pub fn set_visible(&self, visible: bool) -> io::Result<()> {
        stage(
            &self.0,
            "explorer-menu-visible",
            if visible { b"1" } else { b"0" },
        )?
        .commit()
    }

    pub fn profiles(&self) -> Vec<ExplorerProfile> {
        read_bounded(&self.0.join("explorer-menu-profiles.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Vec<ExplorerProfile>>(&bytes).ok())
            .filter(|profiles| valid_profiles(profiles))
            .unwrap_or_default()
    }

    pub fn prepare_profiles(&self, json: &str) -> io::Result<Publication> {
        if json.len() as u64 > MAX_BYTES {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let profiles: Vec<ExplorerProfile> = serde_json::from_str(json)?;
        if !valid_profiles(&profiles) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid Explorer profile list",
            ));
        }
        stage(&self.0, "explorer-menu-profiles.json", json.as_bytes())
    }
}

fn read_bounded(path: &Path) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

/// A checked file waiting for publication. The owner can discard an older
/// result without affecting the currently published menu.
pub struct Publication {
    staging: PathBuf,
    destination: PathBuf,
}

impl Publication {
    pub fn commit(self) -> io::Result<()> {
        fs::rename(&self.staging, &self.destination)
    }
}

impl Drop for Publication {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.staging);
    }
}

fn stage(directory: &Path, name: &str, body: &[u8]) -> io::Result<Publication> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    fs::create_dir_all(directory)?;
    let serial = NEXT.fetch_add(1, Ordering::Relaxed);
    let staging = directory.join(format!(".{name}.{}.{serial}.tmp", std::process::id()));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&staging)?;
    let publication = Publication {
        staging,
        destination: directory.join(name),
    };
    let result = file.write_all(body).and_then(|()| file.sync_all());
    drop(file);
    result.map(|()| publication)
}

pub fn show_unavailable_location() {
    // SAFETY: reads a value owned by Windows.
    let language = unsafe { GetUserDefaultUILanguage() };
    let text = match crate::rule::title_for_language(language) {
        "Ouvrir dans lasterm" => "Cet emplacement n’est pas disponible. Vérifiez le lecteur, puis réessayez.",
        "Abrir en lasterm" => "Esta ubicación no está disponible. Comprueba la unidad e inténtalo de nuevo.",
        "In lasterm öffnen" => "Dieser Speicherort ist nicht verfügbar. Prüfen Sie das Laufwerk und versuchen Sie es erneut.",
        "Abrir no lasterm" => "Este local não está disponível. Verifique a unidade e tente novamente.",
        "lasterm で開く" => "この場所を開けません。ドライブを確認してからやり直してください。",
        "在 lasterm 中打开" => "此位置不可用。请检查驱动器后重试。",
        _ => "This location is unavailable. Check the drive and try again.",
    };
    // SAFETY: both UTF-16 strings live for the call; no owner window is needed.
    unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(text),
            &HSTRING::from("Lasterm"),
            MB_OK | MB_ICONWARNING,
        )
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_saved_menu_survives_abandoned_and_invalid_publications() {
        let directory = Scratch(
            std::env::temp_dir().join(format!("lasterm-explorer-menu-test-{}", std::process::id())),
        );
        let menu = MenuState(directory.0.clone());
        assert!(menu.visible());
        assert!(menu.profiles().is_empty());
        menu.set_visible(false).unwrap();
        let old = r#"[{"id":"01ARZ3NDEKTSV4RRFFQ69G5FPA","name":"First"}]"#;
        menu.prepare_profiles(old).unwrap().commit().unwrap();

        let pending = menu.prepare_profiles("[]").unwrap();
        drop(pending);
        assert!(menu
            .prepare_profiles(r#"[{"id":"bad","name":"Second"}]"#)
            .is_err());
        assert!(menu
            .prepare_profiles(
                r#"[{"id":"01ARZ3NDEKTSV4RRFFQ69G5FPA","name":"First","shell":"cmd.exe"}]"#
            )
            .is_err());
        assert!(menu.prepare_profiles(r#"[{"id":"01ARZ3NDEKTSV4RRFFQ69G5FPA","name":"First"},{"id":"01ARZ3NDEKTSV4RRFFQ69G5FPA","name":"Second"}]"#).is_err());
        let reopened = MenuState(directory.0.clone());
        assert!(!reopened.visible());
        assert_eq!(
            reopened.profiles(),
            [ExplorerProfile {
                id: "01ARZ3NDEKTSV4RRFFQ69G5FPA".into(),
                name: "First".into(),
            }]
        );
        reopened.prepare_profiles("[]").unwrap().commit().unwrap();
        assert!(reopened.profiles().is_empty());
        reopened.set_visible(true).unwrap();
        assert!(reopened.visible());
    }
}
