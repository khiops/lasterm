use crate::{has_webview_origin, PACKAGED_WEBVIEW_ORIGIN};
use std::sync::{Arc, Mutex};
use tauri::{Runtime, Url, WebviewWindow};
use webview2_com::{
    take_pwstr,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2PermissionRequestedEventArgs3, ICoreWebView2Profile4,
        ICoreWebView2_13, COREWEBVIEW2_PERMISSION_KIND,
        COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ, COREWEBVIEW2_PERMISSION_STATE,
        COREWEBVIEW2_PERMISSION_STATE_ALLOW, COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
        COREWEBVIEW2_PERMISSION_STATE_DENY,
    },
    PermissionRequestedEventHandler, SetPermissionStateCompletedHandler,
};
use windows::core::{Interface, BOOL, HSTRING, PWSTR};

#[derive(Default)]
struct Startup {
    pending_url: Option<Url>,
    clipboard_ready: Option<bool>,
}

/// WebView2 can skip the permission event when the profile already has a
/// decision. Hold the first app navigation until the policy is installed or
/// the fallback blocks script clipboard reads.
#[derive(Clone, Default)]
pub(crate) struct ClipboardStartup(Arc<Mutex<Startup>>);

impl ClipboardStartup {
    pub(crate) fn allow_navigation(&self, url: &Url) -> bool {
        let mut state = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if state.clipboard_ready.is_some() {
            return true;
        }
        if has_webview_origin(url, PACKAGED_WEBVIEW_ORIGIN) {
            state.pending_url.get_or_insert_with(|| url.clone());
        }
        false
    }

    pub(crate) fn block_script_reads(&self) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clipboard_ready
            != Some(true)
    }

    pub(crate) fn initialize<R: Runtime>(&self, window: &WebviewWindow<R>) {
        let startup = self.clone();
        let main = window.clone();
        if let Err(error) = window.with_webview(move |webview| {
            let completion_startup = startup.clone();
            let completion_window = main.clone();
            // Tauri invokes this on the WebView2 thread. The completion
            // callback also runs there, so setup never blocks the thread.
            let result = unsafe {
                webview.controller().CoreWebView2().and_then(|core| {
                    reset_profile_clipboard(&core, move |result| {
                        if let Err(error) = &result {
                            eprintln!("[lasterm] WARN: cannot set clipboard policy: {error}");
                        }
                        completion_startup.finish(&completion_window, result.is_ok());
                    })
                })
            };
            if let Err(error) = result {
                eprintln!("[lasterm] WARN: cannot set clipboard policy: {error}");
                startup.finish(&main, false);
            }
        }) {
            eprintln!("[lasterm] WARN: cannot reach the clipboard webview: {error}");
            self.finish(window, false);
        }
    }

    fn finish<R: Runtime>(&self, window: &WebviewWindow<R>, ready: bool) {
        if let Some(url) = self.release_navigation(ready) {
            if let Err(error) = window.navigate(url) {
                eprintln!("[lasterm] WARN: cannot resume main webview navigation: {error}");
            }
        }
    }

    fn release_navigation(&self, ready: bool) -> Option<Url> {
        let mut state = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if state.clipboard_ready.is_some() {
            return None;
        }
        state.clipboard_ready = Some(ready);
        state.pending_url.take()
    }
}

unsafe fn reset_profile_clipboard(
    core: &ICoreWebView2,
    ready: impl FnOnce(windows::core::Result<()>) + 'static,
) -> windows::core::Result<()> {
    let profile = core
        .cast::<ICoreWebView2_13>()?
        .Profile()?
        .cast::<ICoreWebView2Profile4>()?;
    let webview = core.clone();
    let completed = SetPermissionStateCompletedHandler::create(Box::new(move |result| {
        ready(result.and_then(|_| unsafe { install_clipboard_policy(&webview) }));
        Ok(())
    }));
    let origin = HSTRING::from(format!(
        "{}://{}",
        PACKAGED_WEBVIEW_ORIGIN.scheme, PACKAGED_WEBVIEW_ORIGIN.host
    ));
    profile.SetPermissionState(
        COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ,
        &origin,
        COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
        &completed,
    )
}

unsafe fn install_clipboard_policy(core: &ICoreWebView2) -> windows::core::Result<()> {
    let mut token = 0;
    let handler = PermissionRequestedEventHandler::create(Box::new(|_, args| {
        let Some(args) = args else { return Ok(()) };
        let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
        args.PermissionKind(&mut kind)?;
        if kind != COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ {
            return Ok(());
        }

        let mut uri = PWSTR::null();
        args.Uri(&mut uri)?;
        let origin = Url::parse(&take_pwstr(uri)).ok();
        let mut gesture = BOOL(0);
        args.IsUserInitiated(&mut gesture)?;
        if let Some(state) = clipboard_decision(origin.as_ref(), gesture.as_bool()) {
            args.cast::<ICoreWebView2PermissionRequestedEventArgs3>()?
                .SetSavesInProfile(false)?;
            args.SetState(state)?;
        }
        Ok(())
    }));
    core.add_PermissionRequested(&handler, &mut token)
}

fn clipboard_decision(
    origin: Option<&Url>,
    gesture: bool,
) -> Option<COREWEBVIEW2_PERMISSION_STATE> {
    origin
        .filter(|url| has_webview_origin(url, PACKAGED_WEBVIEW_ORIGIN))
        .map(|_| {
            if gesture {
                COREWEBVIEW2_PERMISSION_STATE_ALLOW
            } else {
                COREWEBVIEW2_PERMISSION_STATE_DENY
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clipboard_decision_requires_the_exact_packaged_origin_and_a_gesture() {
        let app = Url::parse("http://tauri.localhost/terminal").unwrap();
        assert_eq!(
            clipboard_decision(Some(&app), true),
            Some(COREWEBVIEW2_PERMISSION_STATE_ALLOW)
        );
        assert_eq!(
            clipboard_decision(Some(&app), false),
            Some(COREWEBVIEW2_PERMISSION_STATE_DENY)
        );
        for uri in [
            "http://tauri.localhost.example.org",
            "https://tauri.localhost",
            "http://tauri.localhost:81",
            "http://localhost:5173",
            "invalid requester",
        ] {
            assert_eq!(
                clipboard_decision(Url::parse(uri).ok().as_ref(), true),
                None,
                "{uri}"
            );
        }
        assert_eq!(clipboard_decision(None, true), None);
    }

    #[test]
    fn startup_resumes_the_packaged_page_with_the_correct_resource_policy() {
        let app = Url::parse("http://tauri.localhost/").unwrap();
        let startup = ClipboardStartup::default();
        assert!(!startup.allow_navigation(&app));
        assert!(startup.block_script_reads());
        assert_eq!(startup.release_navigation(false), Some(app.clone()));
        assert!(startup.allow_navigation(&app));
        assert!(startup.block_script_reads());

        let startup = ClipboardStartup::default();
        assert_eq!(startup.release_navigation(true), None);
        assert!(startup.allow_navigation(&app));
        assert!(!startup.block_script_reads());
    }
}
