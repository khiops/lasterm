//! The COM class File Explorer creates for the entry, its class factory and
//! the two exports the package's surrogate calls.

use std::ffi::c_void;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::rc::Rc;
use std::sync::Mutex;

use windows::Win32::Foundation::{
    CLASS_E_CLASSNOTAVAILABLE, CLASS_E_NOAGGREGATION, E_FAIL, E_NOTIMPL, E_POINTER, HMODULE,
    S_FALSE, S_OK,
};
use windows::Win32::Globalization::GetUserDefaultUILanguage;
use windows::Win32::Storage::FileSystem::GetDriveTypeW;
use windows::Win32::System::Com::{
    CoTaskMemFree, IBindCtx, IClassFactory, IClassFactory_Impl, IServiceProvider,
};
use windows::Win32::System::LibraryLoader::{
    GetModuleFileNameW, GetModuleHandleExW, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
    GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
};
use windows::Win32::System::Ole::{IObjectWithSite, IObjectWithSite_Impl};
use windows::Win32::System::SystemServices::SFGAO_FLAGS;
use windows::Win32::UI::Shell::{
    IEnumExplorerCommand, IEnumExplorerCommand_Impl, IExplorerCommand, IExplorerCommand_Impl,
    IFolderView, IShellItem, IShellItemArray, SHStrDupW, ECF_DEFAULT, ECF_HASSUBCOMMANDS,
    ECS_ENABLED, ECS_HIDDEN, SIGDN_FILESYSPATH,
};
use windows_core::{implement, Interface, Ref, BOOL, GUID, HRESULT, HSTRING, PWSTR};

use crate::menu::{show_unavailable_location, ExplorerProfile, MenuState};
use crate::rule::{
    drive_root, offers_location, title_for_language, SFGAO_FILESYSTEM, SFGAO_FOLDER, SFGAO_STREAM,
};
use crate::DESKTOP_EXE;

/// The class's CLSID; `CLSID_TEXT` is what the manifest writes.
const CLSID: GUID = GUID::from_u128(0x990fe47e_094a_4386_8446_81c6b0d971ca);
const DRIVE_CLSID: GUID = GUID::from_u128(0xe808944c_b607_4c80_a831_8bd31fa9d91b);

/// `DETACHED_PROCESS`: the desktop takes no console from the surrogate.
const DETACHED_PROCESS: u32 = 0x0000_0008;

/// The directory this DLL was loaded from: the package's root, where the
/// desktop sits.
fn module_directory() -> Option<PathBuf> {
    let mut module = HMODULE::default();
    // SAFETY: the address is a function of this module, and the flags ask for
    // no reference count change, so nothing needs freeing.
    unsafe {
        GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            windows_core::PCWSTR(module_directory as *const u16),
            &mut module,
        )
        .ok()?;
    }
    let mut buffer = vec![0u16; 32_768];
    // SAFETY: the buffer is ours and its length is passed.
    let length = unsafe { GetModuleFileNameW(Some(module), &mut buffer) } as usize;
    if length == 0 || length >= buffer.len() {
        return None;
    }
    let path = PathBuf::from(String::from_utf16(&buffer[..length]).ok()?);
    path.parent().map(PathBuf::from)
}

/// A shell-allocated copy of `text`, as Explorer frees it.
fn shell_string(text: &str) -> windows_core::Result<PWSTR> {
    // SAFETY: SHStrDupW copies the string into memory the caller frees.
    unsafe { SHStrDupW(&HSTRING::from(text)) }
}

/// The command for `path`: the package's desktop, with the folder as one
/// argument, started in the package's directory, its stdio closed.
fn desktop_command(
    directory: &std::path::Path,
    path: &str,
    drive: bool,
    profile: Option<&ExplorerProfile>,
) -> Command {
    let mut command = Command::new(directory.join(DESKTOP_EXE));
    command
        .arg(match (drive, profile.is_some()) {
            (true, _) => "--open-drive",
            (false, true) => "--open-folder-profile",
            (false, false) => "--open-folder",
        })
        .arg(path)
        .current_dir(directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(DETACHED_PROCESS);
    if let Some(profile) = profile {
        command.arg(&profile.id);
    }
    command
}

#[implement(IExplorerCommand, IObjectWithSite)]
struct OpenInLasterm {
    drive: bool,
    // Explorer calls this class in its registered single-threaded apartment.
    site: Rc<Mutex<Option<windows_core::IUnknown>>>,
    profile: Option<ExplorerProfile>,
    snapshot: Mutex<Option<Vec<ExplorerProfile>>>,
    background: Mutex<Option<String>>,
}

impl OpenInLasterm {
    fn profiles(&self) -> windows_core::Result<Vec<ExplorerProfile>> {
        if self.profile.is_some() {
            return Ok(Vec::new());
        }
        let mut snapshot = self
            .snapshot
            .lock()
            .map_err(|_| windows_core::Error::from(E_FAIL))?;
        Ok(snapshot.get_or_insert_with(read_profiles).clone())
    }

    /// The item the entry acts on: the first of a non-null, non-empty
    /// selection; else the folder the view shows (a background click); else
    /// none. A selection whose count cannot be read is none: the view's folder
    /// may not be what the user chose.
    fn location(&self, items: Option<&IShellItemArray>) -> Option<(IShellItem, bool)> {
        if let Some(items) = items {
            // SAFETY: plain COM calls on a live array.
            match unsafe { items.GetCount() } {
                Ok(0) => {}
                Ok(_) => return unsafe { items.GetItemAt(0) }.ok().map(|item| (item, false)),
                Err(_) => return None,
            }
        }
        if self.drive {
            return None;
        }
        let site = self.site.lock().ok()?.clone()?;
        let provider: IServiceProvider = site.cast().ok()?;
        // SID_SFolderView is IID_IFolderView (shlguid.h).
        // SAFETY: plain COM calls on live interfaces.
        let view: IFolderView = unsafe { provider.QueryService(&IFolderView::IID) }.ok()?;
        unsafe { view.GetFolder::<IShellItem>() }
            .ok()
            .map(|item| (item, true))
    }

    /// The folder's path when the entry is offered for `item`.
    fn offered_path(&self, item: &IShellItem) -> Option<String> {
        // SAFETY: plain COM calls on a live item; the name is freed below.
        let name = unsafe { item.GetDisplayName(SIGDN_FILESYSPATH) }.ok()?;
        let wide = unsafe { name.as_wide() }.to_vec();
        unsafe { CoTaskMemFree(Some(name.0 as *const c_void)) };
        let path = String::from_utf16(&wide).ok()?;
        if self.drive {
            return offers_drive(&path, |root| {
                // SAFETY: the HSTRING is live and null-terminated.
                unsafe { GetDriveTypeW(&HSTRING::from(root)) }
            })
            .then_some(path);
        }
        let mask = SFGAO_FLAGS(SFGAO_FILESYSTEM | SFGAO_FOLDER | SFGAO_STREAM);
        // SAFETY: plain COM call on a live folder or background item.
        let attributes = unsafe { item.GetAttributes(mask) }.ok()?;
        offers_location(&wide, attributes.0).then_some(path)
    }

    fn path_for_menu(&self, items: Option<&IShellItemArray>) -> Option<(String, bool)> {
        if self.profile.is_some() {
            if let Some(background) = self.background.lock().ok()?.clone() {
                return Some((background, true));
            }
        }
        let (item, background) = self.location(items)?;
        self.offered_path(&item).map(|path| (path, background))
    }
}

fn read_profiles() -> Vec<ExplorerProfile> {
    MenuState::installed().map_or_else(Vec::new, |state| state.profiles())
}

fn offers_drive(path: &str, drive_type: impl FnOnce(&str) -> u32) -> bool {
    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_FIXED: u32 = 3;
    drive_root(path) && matches!(drive_type(path), DRIVE_FIXED | DRIVE_REMOVABLE)
}

impl IExplorerCommand_Impl for OpenInLasterm_Impl {
    fn GetTitle(&self, _items: Ref<IShellItemArray>) -> windows_core::Result<PWSTR> {
        if let Some(profile) = &self.profile {
            return shell_string(&profile.name.replace('&', "&&"));
        }
        // SAFETY: plain call.
        shell_string(title_for_language(unsafe { GetUserDefaultUILanguage() }))
    }

    fn GetIcon(&self, _items: Ref<IShellItemArray>) -> windows_core::Result<PWSTR> {
        let directory = module_directory().ok_or_else(|| windows_core::Error::from(E_FAIL))?;
        shell_string(&format!("{},0", directory.join(DESKTOP_EXE).display()))
    }

    fn GetToolTip(&self, _items: Ref<IShellItemArray>) -> windows_core::Result<PWSTR> {
        Err(E_NOTIMPL.into())
    }

    fn GetCanonicalName(&self) -> windows_core::Result<GUID> {
        if self.profile.is_some() {
            return Err(E_NOTIMPL.into());
        }
        Ok(if self.drive { DRIVE_CLSID } else { CLSID })
    }

    fn GetState(
        &self,
        items: Ref<IShellItemArray>,
        _ok_to_be_slow: BOOL,
    ) -> windows_core::Result<u32> {
        let visible = MenuState::installed().is_none_or(|menu| menu.visible());
        let path = visible
            .then(|| self.path_for_menu(items.as_ref()))
            .flatten();
        if self.profile.is_none() {
            *self
                .background
                .lock()
                .map_err(|_| windows_core::Error::from(E_FAIL))? = path
                .as_ref()
                .and_then(|(path, background)| background.then(|| path.clone()));
        }
        let offered = path.is_some();
        Ok(if offered {
            ECS_ENABLED.0 as u32
        } else {
            ECS_HIDDEN.0 as u32
        })
    }

    fn Invoke(
        &self,
        items: Ref<IShellItemArray>,
        _context: Ref<IBindCtx>,
    ) -> windows_core::Result<()> {
        let Some((path, _)) = self.path_for_menu(items.as_ref()) else {
            if self.drive {
                show_unavailable_location();
            }
            return Ok(());
        };
        if !self.profiles()?.is_empty() {
            return Ok(());
        }
        let directory = module_directory().ok_or_else(|| windows_core::Error::from(E_FAIL))?;
        match desktop_command(&directory, &path, self.drive, self.profile.as_ref()).spawn() {
            // Not waited for: the desktop runs for as long as its user keeps it.
            Ok(_child) => Ok(()),
            Err(error) => Err(match error.raw_os_error() {
                Some(code) => HRESULT::from_win32(code as u32).into(),
                None => E_FAIL.into(),
            }),
        }
    }

    fn GetFlags(&self) -> windows_core::Result<u32> {
        if self.profile.is_some() {
            return Ok(ECF_DEFAULT.0 as u32);
        }
        let profiles = read_profiles();
        let flags = if profiles.is_empty() {
            ECF_DEFAULT
        } else {
            ECF_HASSUBCOMMANDS
        };
        *self
            .snapshot
            .lock()
            .map_err(|_| windows_core::Error::from(E_FAIL))? = Some(profiles);
        Ok(flags.0 as u32)
    }

    fn EnumSubCommands(&self) -> windows_core::Result<IEnumExplorerCommand> {
        let profiles = self.profiles()?;
        if profiles.is_empty() {
            return Err(E_NOTIMPL.into());
        }
        let background = self
            .background
            .lock()
            .map_err(|_| windows_core::Error::from(E_FAIL))?
            .clone();
        let commands = profiles
            .into_iter()
            .map(|profile| {
                OpenInLasterm {
                    drive: self.drive,
                    site: self.site.clone(),
                    profile: Some(profile),
                    snapshot: Mutex::new(None),
                    background: Mutex::new(background.clone()),
                }
                .into()
            })
            .collect();
        Ok(CommandList {
            commands,
            position: Mutex::new(0),
        }
        .into())
    }
}

impl IObjectWithSite_Impl for OpenInLasterm_Impl {
    fn SetSite(&self, site: Ref<windows_core::IUnknown>) -> windows_core::Result<()> {
        *self
            .site
            .lock()
            .map_err(|_| windows_core::Error::from(E_FAIL))? = site.cloned();
        *self
            .snapshot
            .lock()
            .map_err(|_| windows_core::Error::from(E_FAIL))? = None;
        if self.profile.is_none() {
            *self
                .background
                .lock()
                .map_err(|_| windows_core::Error::from(E_FAIL))? = None;
        }
        Ok(())
    }

    fn GetSite(&self, riid: *const GUID, site: *mut *mut c_void) -> windows_core::Result<()> {
        if site.is_null() {
            return Err(E_POINTER.into());
        }
        // SAFETY: checked non-null above.
        unsafe { *site = std::ptr::null_mut() };
        let current = self
            .site
            .lock()
            .map_err(|_| windows_core::Error::from(E_FAIL))?
            .clone();
        match current {
            // SAFETY: riid and site come from the caller, as QueryInterface's.
            Some(current) => unsafe { current.query(riid, site) }.ok(),
            None => Err(E_FAIL.into()),
        }
    }
}

#[implement(IEnumExplorerCommand)]
struct CommandList {
    commands: Rc<[IExplorerCommand]>,
    position: Mutex<usize>,
}

impl IEnumExplorerCommand_Impl for CommandList_Impl {
    fn Next(
        &self,
        count: u32,
        result: *mut Option<IExplorerCommand>,
        fetched: *mut u32,
    ) -> HRESULT {
        if count != 0 && result.is_null() {
            return E_POINTER;
        }
        let Ok(mut position) = self.position.lock() else {
            return E_FAIL;
        };
        let available = (count as usize).min(self.commands.len() - *position);
        for offset in 0..available {
            // SAFETY: COM supplies writable storage for count pointers. Write does not read it.
            unsafe {
                result
                    .add(offset)
                    .write(Some(self.commands[*position + offset].clone()))
            };
        }
        *position += available;
        if !fetched.is_null() {
            // SAFETY: COM supplies either null or writable storage for one count.
            unsafe { fetched.write(available as u32) };
        }
        if available == count as usize {
            S_OK
        } else {
            S_FALSE
        }
    }

    fn Skip(&self, count: u32) -> windows_core::Result<()> {
        let mut position = self
            .position
            .lock()
            .map_err(|_| windows_core::Error::from(E_FAIL))?;
        let skipped = (count as usize).min(self.commands.len() - *position);
        *position += skipped;
        if skipped == count as usize {
            Ok(())
        } else {
            Err(S_FALSE.into())
        }
    }

    fn Reset(&self) -> windows_core::Result<()> {
        *self
            .position
            .lock()
            .map_err(|_| windows_core::Error::from(E_FAIL))? = 0;
        Ok(())
    }

    fn Clone(&self) -> windows_core::Result<IEnumExplorerCommand> {
        let position = *self
            .position
            .lock()
            .map_err(|_| windows_core::Error::from(E_FAIL))?;
        Ok(CommandList {
            commands: self.commands.clone(),
            position: Mutex::new(position),
        }
        .into())
    }
}

#[implement(IClassFactory)]
struct Factory {
    drive: bool,
}

impl IClassFactory_Impl for Factory_Impl {
    fn CreateInstance(
        &self,
        outer: Ref<windows_core::IUnknown>,
        riid: *const GUID,
        object: *mut *mut c_void,
    ) -> windows_core::Result<()> {
        if object.is_null() {
            return Err(E_POINTER.into());
        }
        // SAFETY: checked non-null above.
        unsafe { *object = std::ptr::null_mut() };
        if outer.is_some() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        let command: IExplorerCommand = OpenInLasterm {
            drive: self.drive,
            site: Rc::new(Mutex::new(None)),
            profile: None,
            snapshot: Mutex::new(None),
            background: Mutex::new(None),
        }
        .into();
        // SAFETY: riid and object come from the caller, as QueryInterface's.
        unsafe { command.query(riid, object) }.ok()
    }

    fn LockServer(&self, _lock: BOOL) -> windows_core::Result<()> {
        Ok(())
    }
}

/// The surrogate asks this for the class factory of a CLSID.
///
/// # Safety
///
/// COM's contract: `rclsid` and `riid` point to GUIDs, `ppv` to writable
/// storage for an interface pointer.
#[no_mangle]
pub unsafe extern "system" fn DllGetClassObject(
    rclsid: *const GUID,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> HRESULT {
    if ppv.is_null() || rclsid.is_null() || riid.is_null() {
        return E_POINTER;
    }
    // SAFETY: checked non-null above; COM's contract for the rest.
    unsafe {
        *ppv = std::ptr::null_mut();
        if *rclsid != CLSID && *rclsid != DRIVE_CLSID {
            return CLASS_E_CLASSNOTAVAILABLE;
        }
        let factory: IClassFactory = Factory {
            drive: *rclsid == DRIVE_CLSID,
        }
        .into();
        factory.query(riid, ppv)
    }
}

/// Never: the surrogate keeps this small library for its own lifetime.
#[no_mangle]
pub extern "system" fn DllCanUnloadNow() -> HRESULT {
    S_FALSE
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CLSID_TEXT, DRIVE_CLSID_TEXT};

    #[test]
    fn the_clsid_constant_matches_its_text() {
        assert_eq!(format!("{CLSID:?}").to_lowercase(), CLSID_TEXT);
        assert_eq!(format!("{DRIVE_CLSID:?}").to_lowercase(), DRIVE_CLSID_TEXT);
    }

    #[test]
    fn only_fixed_and_removable_drive_roots_are_offered() {
        assert!(offers_drive("C:\\", |_| 3));
        assert!(offers_drive("E:\\", |_| 2));
        assert!(!offers_drive("N:\\", |_| 4));
        assert!(!offers_drive("D:\\", |_| 5));
        assert!(!offers_drive("C:\\folder", |_| panic!(
            "classifying a non-root"
        )));
    }
}
